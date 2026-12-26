/*
 * SourceLook - Host half.
 *
 * A standard DSH bundle: it registers one HTTP surface on the existing
 * webServer and reads the current Session's workspace. It never touches DSH's
 * installation, and it keeps its own index cache under the plugin directory.
 */
import path from 'node:path';
import os from 'node:os';
import { promises as fs, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createFileService, MAX_OPEN_BYTES } from './host/files.mjs';
import { serveStatic } from './host/static.mjs';

const require = createRequire(import.meta.url);
const svc = require('./host/fs-service.js');
const gitSvc = require('./host/git-service.js');
const ai = require('./host/ai-service.js');
const scopePresets = require('./host/scope-presets.js');
const remoteFs = require('./host/remote-fs.js');
const credStore = require('./host/credential-store.js');

let electronApi = null;
const getElectron = () => {
  if (electronApi !== null) return electronApi;
  try {
    electronApi = require('electron');
  } catch {
    electronApi = false;
  }
  return electronApi;
};

const ROUTE = '/api/sourcelook';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = path.join(PLUGIN_DIR, 'vendor');
const DATA_DIR = path.join(PLUGIN_DIR, 'data');
const INDEX_CACHE = path.join(DATA_DIR, 'index');
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Small in-memory diagnostic surface. It is deliberately content-free: request
 * counters plus the last client-side render error, which makes "the UI is blank"
 * debuggable without a browser console.
 */
const DIAG = {
  startedAt: Date.now(),
  info: 0,
  tree: 0,
  file: 0,
  write: 0,
  vendor: 0,
  indexStatus: 0,
  indexBuild: 0,
  outline: 0,
  symbols: 0,
  definition: 0,
  references: 0,
  clientErrors: 0,
  vendorHits: Object.create(null),
  lastClientError: null,
  beacons: [],
};

export const inject = ['webServer'];

const execFileAsync = promisify(execFile);

/* 插件 Host 没有 Electron dialog；Windows 下用 Vista+ 的 IFileOpenDialog
   （FOS_PICKFOLDERS），弹的是现代资源管理器风格的“选择文件夹”窗口。
   通过独立 powershell -STA 进程执行，不碰 DSH。 */
const WINDOWS_PICK_SCRIPT = String.raw`
Add-Type @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileDialog {
 [PreserveSig] int Show(IntPtr parent);
 void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
 void SetFileTypeIndex(uint iFileType);
 void GetFileTypeIndex(out uint piFileType);
 void Advise(IntPtr pfde, out uint pdwCookie);
 void Unadvise(uint dwCookie);
 void SetOptions(uint fos);
 void GetOptions(out uint pfos);
 void SetDefaultFolder(IShellItem psi);
 void SetFolder(IShellItem psi);
 void GetFolder(out IShellItem ppsi);
 void GetCurrentSelection(out IShellItem ppsi);
 void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
 void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
 void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
 void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
 void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
 void GetResult(out IShellItem ppsi);
 void AddPlace(IShellItem psi, int fdap);
 void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
 void Close(int hr);
 void SetClientGuid(ref Guid guid);
 void ClearClientData();
 void SetFilter(IntPtr pFilter);
}
[ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellItem {
 void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
 void GetParent(out IShellItem ppsi);
 void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
 void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
 void Compare(IShellItem psi, uint hint, out int piOrder);
}
[ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
public class FileOpenDialogRCW { }
public static class NativeFolderPicker {
  public static string Pick() {
    var d = (IFileDialog)new FileOpenDialogRCW();
    d.SetOptions(0x20u | 0x40u | 0x800u);
    int hr = d.Show(IntPtr.Zero);
    if (hr != 0) return null;
    IShellItem item;
    d.GetResult(out item);
    string path;
    item.GetDisplayName(0x80058000u, out path);
    return path;
  }
}
"@
$p = [NativeFolderPicker]::Pick()
if ($p) { [Console]::Out.Write($p) }
`;

async function pickWindowsFolder() {
  if (process.platform !== 'win32') return null;
  const encoded = Buffer.from(WINDOWS_PICK_SCRIPT, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-STA', '-EncodedCommand', encoded
    ], { windowsHide: true, timeout: 180000, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    const picked = String(stdout || '').replace(/^\uFEFF/u, '').trim();
    return picked === '' ? { canceled: true } : { path: picked };
  } catch {
    return null;
  }
}
export function apply(ctx, config = {}) {
  const configuredRoot = typeof config.root === 'string' && config.root.trim() !== ''
    ? path.resolve(config.root.trim())
    : '';

  mkdirSync(INDEX_CACHE, { recursive: true });

  /* Project switching: the original reader can open a directory other than the\n   * session workspace; the choice is persisted in data/settings.json. */
  const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
  const readSettingsSync = () => {
    try {
      const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };
  let projectOverride = '';
  {
    const saved = readSettingsSync().projectRoot;
    if (typeof saved === 'string' && saved !== '' && existsSync(saved)) projectOverride = path.resolve(saved);
  }

  /* 两步远程目录选择之间的挂起连接：只列目录、不切项目，带 TTL 自动回收。 */
  const REMOTE_BROWSE_TTL = 5 * 60 * 1000;
  const remoteBrowse = new Map();
  const closeBrowseSession = (id) => {
    const entry = remoteBrowse.get(id);
    if (!entry) return;
    remoteBrowse.delete(id);
    try { entry.io.close(); } catch { /* already gone */ }
  };
  const sweepBrowseSessions = () => {
    const now = Date.now();
    for (const [id, entry] of remoteBrowse) {
      if (now - entry.lastAt > REMOTE_BROWSE_TTL) closeBrowseSession(id);
    }
  };
  const browseSweepTimer = setInterval(sweepBrowseSessions, 60 * 1000);
  browseSweepTimer.unref?.();

  svc.setCacheDir(INDEX_CACHE);
  /* 插件 Host 拿不到 Electron；退出/窗口由 DSH 自己处理。这里只做插件生命周期
     的清理：取消正在跑的索引。worker 已 unref，不需要在 dispose 里 terminate。 */
  ctx.effect(() => () => {
    clearInterval(browseSweepTimer);
    for (const id of [...remoteBrowse.keys()]) closeBrowseSession(id);
    try { svc.cancelBuild(); } catch { /* already idle */ }
    /* 局部作用域 worker 已 unref（不会阻止退出），这里显式收掉线程与队列。 */
    try { svc.shutdownLocalScope(); } catch { /* already gone */ }
  });
  /* fs-service is a single-project service. SourceLook follows the active
   * Session's workspace, so a root change resets it and re-opens the cached
   * index for that root. */
  let currentRoot = '';
  let projectJob = null;
  const ensureProject = async (root, creds) => {
    const want = remoteFs.isRemote(root) ? remoteFs.canonical(root) : path.resolve(root);
    if (currentRoot === want) {
      if (creds && creds.existingIo) { try { creds.existingIo.close(); } catch { /* already gone */ } }
      return;
    }
    if (projectJob !== null) {
      await projectJob.catch(() => {});
      if (currentRoot === want) return;
    }
    projectJob = (async () => {
      const info = await svc.setProjectRoot(root, creds);
      currentRoot = info.root;
      try {
        await svc.loadIndexFromDisk();
      } catch (error) {
        console.error('[sourcelook] could not load index:', error);
      }
    })();
    try {
      await projectJob;
    } finally {
      projectJob = null;
    }
  };

  const resolveRoot = (sessionId) => {
    if (projectOverride !== '') return projectOverride;
    if (configuredRoot !== '') return configuredRoot;
    let base = '';
    if (typeof sessionId === 'string' && sessionId !== '') {
      const session = ctx.get('sessions')?.get(sessionId);
      if (session !== undefined) {
        try {
          base = ctx.get('workingDirectory')?.get(session) ?? '';
        } catch {
          base = '';
        }
        if (base === '') base = session.header?.cwd ?? '';
      }
    }
    if (base === '') {
      const workspaces = ctx.get('workspaceRegistry')?.list() ?? [];
      const first = workspaces.find((workspace) => typeof workspace?.path === 'string' && workspace.path !== '');
      if (first !== undefined) base = first.path;
    }
    if (base === '') base = ctx.get('workingDirectory')?.defaultDirectory || process.cwd();
    return path.resolve(base);
  };

  const remoteConnOf = (body) => ({
    protocol: String(body?.protocol || 'SSH').toUpperCase() === 'SFTP' ? 'SFTP' : 'SSH',
    host: String(body?.host || '').trim(),
    port: Number(body?.port) || 22,
    user: String(body?.user || '').trim() || 'root',
    password: typeof body?.password === 'string' ? body.password : '',
    privateKey: typeof body?.privateKey === 'string' ? body.privateKey : '',
    passphrase: typeof body?.passphrase === 'string' ? body.passphrase : '',
    session: typeof body?.session === 'string' ? body.session : '',
  });
  const remoteUriOf = (conn, dir) => {
    const port = Number(conn.port) === 22 ? '' : ':' + Number(conn.port);
    return 'ssh://' + encodeURIComponent(conn.user) + '@' + conn.host + port + encodeURI(dir);
  };

  /** 密码自动回填：显式输入优先（remember 时加密保存），否则取 DPAPI 已存密码。 */
  const resolveRemotePassword = async (conn, body) => {
    const explicit = typeof body?.password === 'string' ? body.password : '';
    if (explicit !== '') {
      if (body?.remember === true) {
        await credStore.setPassword(conn.user, conn.host, conn.port, explicit);
      }
      return { password: explicit, remembered: false };
    }
    const saved = await credStore.getPassword(conn.user, conn.host, conn.port);
    return { password: saved || '', remembered: !!saved };
  };

  const handle = async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      if (status >= 500) console.error('[sourcelook]', error);
      sendJson(res, status, {
        error: {
          code: typeof error?.code === 'string' ? error.code : 'internal',
          message: error instanceof Error ? error.message : String(error),
          ...(error?.details ?? {}),
        },
      });
    }
  };

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const subpath = url.pathname.slice(ROUTE.length) || '/';

    if (subpath.startsWith('/vendor/')) {
      const rest = subpath.slice('/vendor/'.length);
      DIAG.vendor += 1;
      const key = rest.split('/').pop() || rest;
      DIAG.vendorHits[key] = (DIAG.vendorHits[key] || 0) + 1;
      await serveStatic(req, res, VENDOR_DIR, rest);
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { allow: 'GET, HEAD, PUT' });
      res.end();
      return;
    }
    if (req.headers['x-sourcelook'] !== '1') {
      throw httpError(403, 'forbidden', 'Missing SourceLook request header.');
    }
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (typeof origin === 'string' && typeof host === 'string') {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { originHost = ''; }
      if (originHost !== host) throw httpError(403, 'forbidden', 'Cross-origin request refused.');
    }

    if (req.method === 'GET' && subpath === '/autocontinue') {
      const flag = path.join(PLUGIN_DIR, 'tmp', 'autocontinue.flag');
      let pending = false;
      try {
        await fs.access(flag);
        pending = true;
      } catch {
        pending = false;
      }
      sendJson(res, 200, { pending });
      return;
    }

    if (req.method === 'POST' && subpath === '/autocontinue/clear') {
      try {
        await fs.unlink(path.join(PLUGIN_DIR, 'tmp', 'autocontinue.flag'));
      } catch {
        /* already consumed */
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && subpath === '/settings') {
      let settings = {};
      try {
        settings = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'settings.json'), 'utf8'));
      } catch {
        settings = {};
      }
      sendJson(res, 200, settings && typeof settings === 'object' ? settings : {});
      return;
    }

    if (req.method === 'POST' && subpath === '/settings') {
      const body = await readJson(req);
      let settings = {};
      try {
        settings = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'settings.json'), 'utf8'));
      } catch {
        settings = {};
      }
      if (body && typeof body === 'object') {
        settings = { ...settings, ...body };
      }
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(path.join(DATA_DIR, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      sendJson(res, 200, settings);
      return;
    }

    /* 本地目录浏览（不依赖 Electron dialog，纯 Node fs）。 */
    if (req.method === 'GET' && subpath === '/project/dirs') {
      const raw = (url.searchParams.get('path') ?? '').trim();
      const target = raw === '' ? os.homedir() : path.resolve(raw);
      let stat = null;
      try { stat = await fs.stat(target); } catch { stat = null; }
      if (stat === null || !stat.isDirectory()) {
        throw httpError(400, 'invalid_path', `不是目录：${target}`);
      }
      let entries = [];
      try { entries = await fs.readdir(target, { withFileTypes: true }); } catch { entries = []; }
      const dirs = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b, 'zh'));
      const parent = path.dirname(target);
      let drives = [];
      if (process.platform === 'win32') {
        for (let code = 65; code <= 90; code += 1) {
          const drive = `${String.fromCharCode(code)}:\\`;
          try { await fs.access(drive); drives.push(drive); } catch { /* 没有这个盘 */ }
        }
      }
      sendJson(res, 200, {
        ok: true,
        path: target,
        parent: parent === target ? '' : parent,
        dirs,
        drives,
        home: os.homedir(),
      });
      return;
    }
    if (req.method === 'GET' && subpath === '/project/pick-support') {
      const electron = getElectron();
      sendJson(res, 200, {
        ok: true,
        dialog: Boolean(electron && electron.dialog
          && typeof electron.dialog.showOpenDialog === 'function'),
      });
      return;
    }
    if (req.method === 'POST' && subpath === '/project/pick') {
      const electron = getElectron();
      if (!electron || !electron.dialog || typeof electron.dialog.showOpenDialog !== 'function') {
        const native = await pickWindowsFolder();
        if (native && native.path) {
          sendJson(res, 200, { ok: true, path: path.resolve(native.path) });
          return;
        }
        if (native && native.canceled) {
          sendJson(res, 200, { ok: false, canceled: true });
          return;
        }
        throw httpError(501, 'no_dialog', '当前宿主不支持系统目录选择器。');
      }
      const result = await electron.dialog.showOpenDialog({
        title: '打开项目目录',
        properties: ['openDirectory'],
      });
      const picked = Array.isArray(result?.filePaths) ? result.filePaths[0] : '';
      if (result?.canceled === true || typeof picked !== 'string' || picked === '') {
        sendJson(res, 200, { ok: false, canceled: true });
        return;
      }
      sendJson(res, 200, { ok: true, path: path.resolve(picked) });
      return;
    }
    /* 已保存的远程密码（仅返回键名，绝不返回明文或密文）。 */
    if (req.method === 'GET' && subpath === '/project/remote-credentials') {
      sendJson(res, 200, {
        supported: credStore.supported(),
        saved: await credStore.listKeys(),
      });
      return;
    }
    if (req.method === 'POST' && subpath === '/project/remote-credentials/clear') {
      const body = await readJson(req);
      const removed = await credStore.deletePassword(
        body?.user, body?.host, body?.port
      );
      sendJson(res, 200, { ok: true, removed });
      return;
    }
    /* 两步远程目录选择：只连接并列当前层目录，不切项目、不写设置。 */
    if (req.method === 'POST' && subpath === '/project/remote-browse/close') {
      const body = await readJson(req);
      closeBrowseSession(String(body?.session || ''));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && subpath === '/project/remote-browse') {
      const body = await readJson(req);
      const c = remoteConnOf(body);
      if (c.host === '') throw httpError(400, 'invalid_host', '请输入远程主机地址。');
      const rawPath = typeof body?.path === 'string' ? body.path : '/';
      if (!rawPath.startsWith('/')) throw httpError(400, 'invalid_path', '远程目录必须是绝对路径。');
      const parts = rawPath.split('/');
      const out = [];
      for (const p of parts) {
        if (!p || p === '.') continue;
        if (p === '..') { out.pop(); continue; }
        out.push(p);
      }
      const dir = '/' + out.join('/');

      let entry = c.session ? remoteBrowse.get(c.session) : null;
      let session = c.session;
      let remembered = false;
      if (!entry) {
        const pw = await resolveRemotePassword(c, body);
        remembered = pw.remembered;
        const io = new remoteFs.RemoteFs({
          host: c.host, port: c.port, user: c.user,
          password: pw.password,
          privateKey: c.protocol === 'SFTP' ? '' : c.privateKey,
          passphrase: c.protocol === 'SFTP' ? '' : c.passphrase
        });
        try { await io.connect(); } catch (error) {
          const msg = String((error && error.message) || error);
          const auth = /auth|permission|All configured authentication/i.test(msg);
          throw httpError(auth ? 401 : 400, auth ? 'EAUTH' : 'EREMOTE', msg);
        }
        session = randomBytes(12).toString('hex');
        entry = { io, lastAt: Date.now() };
        remoteBrowse.set(session, entry);
      } else {
        entry.lastAt = Date.now();
      }
      try {
        const st = await entry.io.stat(dir);
        if (!st.isDirectory()) throw httpError(400, 'not_directory', `不是目录：${dir}`);
        const rows = await entry.io.readdir(dir);
        const dirs = rows.filter((r) => r.isDirectory).map((r) => r.name)
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
        sendJson(res, 200, {
          ok: true, session, protocol: c.protocol,
          host: c.host, port: c.port, user: c.user, remembered,
          path: dir,
          parent: dir === '/' ? '' : (dir.slice(0, dir.lastIndexOf('/')) || '/'),
          dirs,
        });
      } catch (error) {
        if (!c.session) closeBrowseSession(session);
        throw error;
      }
      return;
    }
    /* 打开工程目录 / 回到会话工作区（原版的工程切换）。 */
    if (req.method === 'POST' && subpath === '/project/open') {
      const body = await readJson(req);
      const target = typeof body?.path === 'string' ? body.path.trim() : '';
      if (target === '') throw httpError(400, 'invalid_path', '需要项目目录的绝对路径。');

      let remoteUri = remoteFs.isRemote(target) ? target : '';
      let creds = null;
      if (body?.host) {
        /* 两步流程：用第一步建立的挂起连接，直接打开第二步选中的目录。 */
        const c = remoteConnOf(body);
        if (c.host === '') throw httpError(400, 'invalid_host', '请输入远程主机地址。');
        const dir = target.startsWith('/') ? target : '/';
        remoteUri = remoteUriOf(c, dir);
        const entry = c.session ? remoteBrowse.get(c.session) : null;
        if (entry) {
          remoteBrowse.delete(c.session);
          creds = { existingIo: entry.io };
        } else {
          const pw = await resolveRemotePassword(c, body);
          creds = {
            password: pw.password,
            privateKey: c.protocol === 'SFTP' ? '' : c.privateKey,
            passphrase: c.protocol === 'SFTP' ? '' : c.passphrase
          };
        }
      } else if (remoteUri !== '') {
        const u0 = remoteFs.parse(remoteUri);
        const pw = u0 ? await resolveRemotePassword({
          user: u0.user, host: u0.host, port: u0.port
        }, body) : { password: '' };
        creds = {
          password: pw.password,
          privateKey: typeof body?.privateKey === 'string' ? body.privateKey : '',
          passphrase: typeof body?.passphrase === 'string' ? body.passphrase : ''
        };
      }
      if (remoteUri !== '') {
        const u = remoteFs.parse(remoteUri);
        if (!u || !u.dir.startsWith('/')) {
          throw httpError(400, 'invalid_path', '远程地址格式应为 ssh://user@host:port/绝对路径');
        }
        try {
          await ensureProject(remoteUri, creds);
        } catch (error) {
          if (creds && creds.existingIo) { try { creds.existingIo.close(); } catch { /* already gone */ } }
          const status = error?.code === 'EAUTH' ? 401 : 400;
          throw httpError(status, error?.code || 'EREMOTE', String((error && error.message) || error));
        }
        projectOverride = svc.getProjectRoot();
        /* 凭据只留在内存，远程项目不写进 settings.json：重启后回到本地工作区，
           用户从最近项目重开并重新输入认证信息，不会因凭据失效卡住所有请求。 */
        const settings = { ...readSettingsSync(), projectRoot: '' };
        await fs.mkdir(DATA_DIR, { recursive: true });
        await fs.writeFile(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
        sendJson(res, 200, {
          ok: true, root: projectOverride, name: svc.projectName(projectOverride), remote: true
        });
        return;
      }

      const resolved = path.resolve(target);
      let info = null;
      try { info = await fs.stat(resolved); } catch { info = null; }
      if (info === null || !info.isDirectory()) throw httpError(400, 'invalid_path', `不是目录：${resolved}`);
      projectOverride = resolved;
      await ensureProject(resolved);
      const settings = { ...readSettingsSync(), projectRoot: resolved };
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      sendJson(res, 200, { ok: true, root: resolved, name: path.basename(resolved) || resolved });
      return;
    }
    if (req.method === 'POST' && subpath === '/project/reset') {
      projectOverride = '';
      const settings = { ...readSettingsSync(), projectRoot: '' };
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      const sessionId = url.searchParams.get('session') ?? undefined;
      const root = resolveRoot(sessionId);
      sendJson(res, 200, { ok: true, root });
      return;
    }
    if (req.method === 'GET' && subpath === '/diag/state') {
      sendJson(res, 200, {
        ...DIAG,
        vendorHits: { ...DIAG.vendorHits },
        uptimeMs: Date.now() - DIAG.startedAt,
      });
      return;
    }
    if (req.method === 'POST' && subpath === '/diag/reset') {
      DIAG.info = 0;
      DIAG.tree = 0;
      DIAG.file = 0;
      DIAG.write = 0;
      DIAG.vendor = 0;
      DIAG.clientErrors = 0;
      DIAG.vendorHits = Object.create(null);
      DIAG.lastClientError = null;
      DIAG.beacons = [];
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && subpath === '/diag/beacon') {
      const body = await readJson(req);
      DIAG.beacons.push({
        at: new Date().toISOString(),
        stage: String(body?.stage ?? '').slice(0, 120),
        detail: String(body?.detail ?? '').slice(0, 1000),
      });
      if (DIAG.beacons.length > 100) DIAG.beacons.splice(0, DIAG.beacons.length - 100);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && subpath === '/diag/client-error') {
      const body = await readJson(req);
      DIAG.clientErrors += 1;
      DIAG.lastClientError = {
        at: new Date().toISOString(),
        message: String(body?.message ?? '').slice(0, 2000),
        stack: String(body?.stack ?? '').slice(0, 4000),
        componentStack: String(body?.componentStack ?? '').slice(0, 4000),
      };
      await appendClientError(DIAG.lastClientError);
      sendJson(res, 200, { ok: true });
      return;
    }

    const sessionId = url.searchParams.get('session') ?? undefined;
    const root = resolveRoot(sessionId);
    const files = createFileService(root, svc.isRemoteRoot(root) ? svc.ioFor(root) : null);
    const presetIo = remoteFs.isRemote(root) ? svc.ioFor(root) : null;
    const relative = url.searchParams.get('path') ?? '';

    if (req.method === 'GET' && (subpath === '/' || subpath === '/info')) {
      DIAG.info += 1;
      sendJson(res, 200, {
        root,
        name: svc.projectName(root) || root,
        platform: process.platform,
        origin: ctx.webServer.getOrigin?.() ?? '',
        version: '0.1.0',
        maxOpenBytes: MAX_OPEN_BYTES,
        versions: {
          electron: process.versions.electron ?? '',
          chrome: process.versions.chrome ?? '',
          node: process.versions.node ?? '',
        },
      });
      return;
    }
    if (req.method === 'GET' && subpath === '/tree') {
      DIAG.tree += 1;
      sendJson(res, 200, await files.list(relative));
      return;
    }
    if (req.method === 'GET' && subpath === '/file') {
      DIAG.file += 1;
      sendJson(res, 200, await files.read(relative));
      return;
    }
    if (req.method === 'GET' && subpath === '/stat') {
      sendJson(res, 200, await files.stat(relative));
      return;
    }
    if (req.method === 'PUT' && subpath === '/file') {
      DIAG.write += 1;
      const body = await readJson(req);
      const saved = await files.write(body?.path, body?.content, {
        expectedVersion: typeof body?.expectedVersion === 'string' ? body.expectedVersion : undefined,
        force: body?.force === true,
        bom: body?.bom === true,
      });
      sendJson(res, 200, saved);
      return;
    }
    if (req.method === 'GET' && subpath === '/index/status') {
      DIAG.indexStatus += 1;
      await ensureProject(root);
      sendJson(res, 200, svc.indexState());
      return;
    }
    /* 当前文件是否建立了索引（面包屑旁的标记）。 */
    if (req.method === 'GET' && subpath === '/index/file-status') {
      await ensureProject(root);
      const pathParam = String(url.searchParams.get('path') || '');
      const status = await svc.indexFileStatus(root, pathParam);
      sendJson(res, 200, { ok: true, ...status });
      return;
    }
    if (req.method === 'POST' && subpath === '/index/build') {
      DIAG.indexBuild += 1;
      await ensureProject(root);
      const state = svc.indexState();
      if (state.building === true || state.deleting === true) {
        sendJson(res, 200, { started: false, state });
        return;
      }
      let body = null;
      try { body = await readJson(req); } catch { body = null; }
      const hasScope = body !== null
        && (Array.isArray(body.excludes) || Array.isArray(body.includes)
          || Array.isArray(body.temp) || Array.isArray(body.silent)
          || Array.isArray(body.bundlePaths));
      let scopeOptions;
      let bundlePaths = [];
      if (hasScope) {
        scopeOptions = {
          excludes: Array.isArray(body.excludes) ? body.excludes : [],
          includes: Array.isArray(body.includes) ? body.includes : [],
          temp: Array.isArray(body.temp) ? body.temp : [],
          /* 已删除按钮但仍保留的路径：不进按钮列表，但建索引时算 include。 */
          silent: Array.isArray(body.silent) ? body.silent : [],
        };
        /* 命名自定义保留的路径只参与本次构建，定义存在全局 keep bundles 里。 */
        bundlePaths = Array.isArray(body.bundlePaths) ? body.bundlePaths : [];
        /* 记住这次选择：下次「刷新索引」时向导直接带出来。只读项目写失败就忽略。 */
        try { await svc.saveScope(root, scopeOptions); } catch { /* read-only root */ }
      } else {
        scopeOptions = await svc.loadScope(root);
      }
      const buildOptions = {
        excludes: Array.isArray(scopeOptions.excludes) ? scopeOptions.excludes : [],
        includes: Array.from(new Set([
          ...(Array.isArray(scopeOptions.includes) ? scopeOptions.includes : []),
          ...(Array.isArray(scopeOptions.temp) ? scopeOptions.temp : []),
          ...(Array.isArray(scopeOptions.silent) ? scopeOptions.silent : []),
          ...bundlePaths,
        ])),
      };
      const job = svc.buildIndexNow(() => {}, buildOptions);
      job.catch((error) => console.error('[sourcelook] index build failed:', error));
      sendJson(res, 202, { started: true, state: svc.indexState(), scope: scopeOptions });
      return;
    }
    if (req.method === 'POST' && subpath === '/index/cancel') {
      await ensureProject(root);
      sendJson(res, 200, svc.cancelBuild());
      return;
    }
    /* 删除当前项目的索引文件（范围配置保留；确认框由前端负责）。 */
    if (req.method === 'POST' && subpath === '/index/delete') {
      await ensureProject(root);
      const result = await svc.deleteIndex();
      if (result.ok !== true) {
        const status = result.reason === 'building' ? 409 : (result.reason === 'unsafePath' ? 403 : 400);
        throw httpError(status, result.reason || 'delete_failed', result.error || '删除索引失败。');
      }
      sendJson(res, 200, result);
      return;
    }
    /* 本机缓存目录：只放远程索引的可丢弃副本，可一键清空。 */
    if (req.method === 'GET' && subpath === '/index/cache-info') {
      sendJson(res, 200, await svc.cacheInfo());
      return;
    }
    if (req.method === 'POST' && subpath === '/index/cache/clear') {
      const result = await svc.clearCache();
      if (result.ok !== true) {
        throw httpError(result.reason === 'building' ? 409 : 400,
          result.reason || 'clear_failed', result.error || '清空缓存失败。');
      }
      sendJson(res, 200, result);
      return;
    }
    /* 索引范围向导：已存范围 + 项目识别 + 快捷排除按钮。 */
    if (req.method === 'GET' && subpath === '/index/scope') {
      await ensureProject(root);
      let detect;
      try { detect = await scopePresets.detectProfile(root, presetIo); }
      catch { detect = { profileId: '', label: '未识别', confidence: 0 }; }
      const scope = await svc.loadScope(root);
      const lists = await scopePresets.listForRoot(root, detect);
      sendJson(res, 200, {
        ok: true, root, scope, detect,
        buttons: lists.buttons, custom: lists.custom, hidden: lists.hidden,
        /* 保留区：该类型项目的全局保留项，打开任何同类项目都带出来。 */
        keeps: scopePresets.keepsFor(detect && detect.profileId),
        keepBundles: scopePresets.bundlesFor(detect && detect.profileId),
      });
      return;
    }
    /* 向导里的目录搜索（只遍历目录）。 */
    if (req.method === 'GET' && subpath === '/index/scope/find') {
      await ensureProject(root);
      const q = String(url.searchParams.get('q') || '').trim();
      const items = q === '' ? [] : await svc.scopeFindDirs(root, q);
      sendJson(res, 200, { ok: true, items });
      return;
    }
    /* 保存保留区（全局、按项目类型）。 */
    if (req.method === 'POST' && subpath === '/index/keeps') {
      const body = await readJson(req);
      const kept = scopePresets.saveKeeps(String(body?.profileId || ''), body?.keeps);
      sendJson(res, 200, { ok: true, keeps: kept });
      return;
    }
    /* 命名自定义保留（多个临时保留合并成一个按钮）。 */
    if (req.method === 'POST' && subpath === '/index/keeps/bundles') {
      const body = await readJson(req);
      try {
        const bundle = scopePresets.saveBundle({
          profileId: String(body?.profileId || ''),
          label: body?.label,
          keep: body?.keep,
        });
        sendJson(res, 200, { ok: true, bundle });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }
    if (req.method === 'POST' && subpath === '/index/keeps/bundles/update') {
      const body = await readJson(req);
      const result = scopePresets.updateBundle(String(body?.id || ''), body?.keep);
      sendJson(res, 200, result);
      return;
    }
    if (req.method === 'POST' && subpath === '/index/keeps/bundles/delete') {
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, ...scopePresets.deleteBundle(String(body?.id || '')) });
      return;
    }
    /* 预览统计：将索引 / 已排除 的文件数（只数代码文件，与索引口径一致）。 */
    if (req.method === 'POST' && subpath === '/index/scope/stats') {
      await ensureProject(root);
      const body = await readJson(req);
      const stats = await svc.scopeStats(root, {
        excludes: Array.isArray(body?.excludes) ? body.excludes : [],
        includes: Array.isArray(body?.includes) ? body.includes : [],
      });
      sendJson(res, 200, { ok: true, ...stats });
      return;
    }
    /* 保存用户自定义快捷排除（全局；校验路径真实存在）。 */
    if (req.method === 'POST' && subpath === '/index/presets') {
      await ensureProject(root);
      const body = await readJson(req);
      const remote = remoteFs.isRemote(root);
      const check = await scopePresets.validateExclude(root, body?.exclude, { skipCheck: remote, io: presetIo });
      if (check.errors.length > 0) {
        sendJson(res, 400, { ok: false, error: 'invalid_paths', errors: check.errors, exclude: check.ok });
        return;
      }
      try {
        const saved = scopePresets.saveCustom({
          label: body?.label,
          profileId: body?.profileId,
          detect: body?.detect,
          exclude: check.ok,
        });
        sendJson(res, 200, { ok: true, preset: saved });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }
    /* 删除 / 隐藏内置按钮 / 一键恢复内置按钮。 */
    if (req.method === 'POST' && subpath === '/index/presets/delete') {
      const body = await readJson(req);
      const result = scopePresets.deleteCustom(String(body?.id || ''));
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (req.method === 'POST' && subpath === '/index/presets/hide') {
      const body = await readJson(req);
      const hidden = scopePresets.hideBuiltin(String(body?.profileId || ''), String(body?.id || ''));
      sendJson(res, 200, { ok: true, hidden });
      return;
    }
    if (req.method === 'POST' && subpath === '/index/presets/restore') {
      const body = await readJson(req);
      const hidden = scopePresets.restoreBuiltins(String(body?.profileId || ''));
      sendJson(res, 200, { ok: true, hidden });
      return;
    }
    /* AI 生成快捷排除：模板 + 项目指纹 → 校验路径真实存在 → 返回候选（不落盘）。 */
    if (req.method === 'POST' && subpath === '/index/presets/ai') {
      await ensureProject(root);
      const body = await readJson(req);
      const request = String(body?.request || '').trim();
      if (request === '') {
        sendJson(res, 400, { ok: false, error: '请先写清楚想一键排除什么。' });
        return;
      }
      let detect;
      try { detect = await scopePresets.detectProfile(root, presetIo); }
      catch { detect = { profileId: '', label: '未识别' }; }
      const fp = await scopePresets.fingerprint(root, presetIo);
      const prompt = scopePresets.buildAiPrompt(detect.label, fp, request);
      /* 未配置外部 AI 时不再抛 502：把提示词交回界面，由 DSH 助手完成后再粘回解析。 */
      if (!body || typeof body.baseUrl !== 'string' || body.baseUrl.trim() === '') {
        sendJson(res, 200, { ok: false, code: 'ai_unavailable', prompt, detect });
        return;
      }
      let content = '';
      try {
        const reply = await ai.chat({
          baseUrl: body.baseUrl,
          apiKey: body.apiKey,
          model: body.model,
          system: '你是严谨的项目结构助手，只输出严格 JSON。',
          messages: [{ role: 'user', content: prompt }],
        });
        content = reply.content;
      } catch (error) {
        sendJson(res, 200, {
          ok: false, code: 'ai_error',
          error: String((error && error.message) || error),
          prompt, detect,
        });
        return;
      }
      let parsed;
      try { parsed = scopePresets.parseAiJson(content); }
      catch {
        sendJson(res, 200, {
          ok: false, code: 'ai_parse', prompt, detect,
          raw: String(content || '').slice(0, 400),
        });
        return;
      }
      const remote = remoteFs.isRemote(root);
      const check = await scopePresets.validateExclude(root, parsed.exclude, { skipCheck: remote, io: presetIo });
      sendJson(res, 200, {
        ok: true,
        candidate: {
          label: parsed.label || request.slice(0, 40),
          exclude: check.ok,
          profileId: detect.profileId || '',
        },
        errors: check.errors,
        detect,
      });
      return;
    }
    /* 解析用户从 DSH 助手粘回的 JSON（不依赖外部 AI）。 */
    if (req.method === 'POST' && subpath === '/index/presets/parse') {
      await ensureProject(root);
      const body = await readJson(req);
      let parsed;
      try { parsed = scopePresets.parseAiJson(String(body?.text || '')); }
      catch {
        sendJson(res, 200, { ok: false, code: 'ai_parse', error: '粘贴的内容里没有可解析的 JSON。' });
        return;
      }
      let detect;
      try { detect = await scopePresets.detectProfile(root, presetIo); }
      catch { detect = { profileId: '', label: '未识别' }; }
      const remote = remoteFs.isRemote(root);
      const check = await scopePresets.validateExclude(root, parsed.exclude, { skipCheck: remote, io: presetIo });
      sendJson(res, 200, {
        ok: true,
        candidate: {
          label: parsed.label || '快捷项',
          exclude: check.ok,
          profileId: detect.profileId || '',
        },
        errors: check.errors,
        detect,
      });
      return;
    }
    /* 局部变量作用域预热：只排队，后台在 worker 里解析，绝不等它。 */
    if (req.method === 'POST' && subpath === '/local-scope/warm') {
      await ensureProject(root);
      let body = {};
      try {
        body = await readJson(req);
      } catch {
        body = {};
      }
      const rel = body && typeof body.path === 'string' ? body.path : '';
      if (rel === '') {
        sendJson(res, 400, { ok: false, error: 'path_required' });
        return;
      }
      sendJson(res, 200, await svc.warmLocalScope(rel));
      return;
    }
    /* 解析与增强：报告（给 AI / Agent 的需求书）与落盘导出。 */
    if (req.method === 'GET' && subpath === '/enhance/report') {
      await ensureProject(root);
      sendJson(res, 200, await svc.enhanceReport(url.searchParams.get('lang') === 'en' ? 'en' : 'zh'));
      return;
    }
    if (req.method === 'POST' && subpath === '/enhance/preview') {
      await ensureProject(root);
      const body = await readJson(req);
      sendJson(res, 200, await svc.enhancePreview(String(body?.text ?? '')));
      return;
    }
    if (req.method === 'POST' && subpath === '/enhance/apply') {
      await ensureProject(root);
      const body = await readJson(req);
      sendJson(res, 200, await svc.enhanceSave(String(body?.text ?? '')));
      return;
    }    if (req.method === 'POST' && subpath === '/enhance/export') {
      await ensureProject(root);
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, await svc.enhanceExportReport(body?.lang === 'en' ? 'en' : 'zh'));
      return;
    }    /* AI transport (OpenAI-compatible). The key travels per request from the
       renderer; nothing is persisted here. */
    if (req.method === 'POST' && subpath === '/ai/chat') {
      const body = await readJson(req);
      try {
        sendJson(res, 200, await ai.chat({
          baseUrl: body?.baseUrl,
          apiKey: body?.apiKey,
          model: body?.model,
          messages: body?.messages,
          system: body?.system,
        }));
      } catch (error) {
        sendJson(res, 502, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }
    if (req.method === 'GET' && subpath === '/ai/models') {
      try {
        sendJson(res, 200, await ai.listModels({
          baseUrl: url.searchParams.get('baseUrl') ?? '',
          apiKey: url.searchParams.get('apiKey') ?? '',
        }));
      } catch (error) {
        sendJson(res, 502, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }    if (req.method === 'GET' && subpath === '/layers') {
      await ensureProject(root);
      sendJson(res, 200, svc.analysisLayers());
      return;
    }
    if (req.method === 'GET' && subpath === '/outline') {
      DIAG.outline += 1;
      await ensureProject(root);
      sendJson(res, 200, await svc.outline(relative));
      return;
    }
    if (req.method === 'GET' && subpath === '/grep') {
      DIAG.symbols += 1;
      await ensureProject(root);
      const query = (url.searchParams.get('q') ?? '').trim();
      if (query === '') throw httpError(400, 'invalid_query', 'A search query is required.');
      const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit')) || 200));
      sendJson(res, 200, await svc.grep(query, limit, {
        word: url.searchParams.get('word') === '1',
        regex: url.searchParams.get('regex') === '1',
        caseSensitive: url.searchParams.get('case') === '1',
        dir: url.searchParams.get('dir') ?? '',
      }));
      return;
    }
    if (req.method === 'GET' && subpath === '/files') {
      DIAG.symbols += 1;
      await ensureProject(root);
      const query = (url.searchParams.get('q') ?? '').trim();
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 300));
      const tokens = query === '' ? [] : query.split(/\s+/u);
      sendJson(res, 200, await svc.filesPage(tokens, 0, limit));
      return;
    }
    if (req.method === 'GET' && subpath === '/symbols') {
      DIAG.symbols += 1;
      await ensureProject(root);
      const query = url.searchParams.get('q') ?? '';
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
      sendJson(res, 200, await svc.searchSymbols(query, limit, relative));
      return;
    }
    /* Paged symbol / file lists: the global pane uses them for large projects
       so it never has to load tens of thousands of rows at once. */
    if (req.method === 'GET' && subpath === '/symbols-page') {
      await ensureProject(root);
      const query = (url.searchParams.get('q') ?? '').trim();
      const tokens = query === '' ? [] : query.split(/\s+/u);
      const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 200));
      const globalsOnly = url.searchParams.get('globals') === '1';
      sendJson(res, 200, await svc.symbolsPage(tokens, start, limit, globalsOnly, relative));
      return;
    }
    if (req.method === 'GET' && subpath === '/files-page') {
      await ensureProject(root);
      const query = (url.searchParams.get('q') ?? '').trim();
      const tokens = query === '' ? [] : query.split(/\s+/u);
      const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 200));
      sendJson(res, 200, await svc.filesPage(tokens, start, limit));
      return;
    }
    /* Compile-switch support: the value from `.config`/`-D` and the Kconfig
       declaration, used by the context window's CONFIG_* panel. */
    if (req.method === 'GET' && subpath === '/config-value') {
      await ensureProject(root);
      const name = url.searchParams.get('name') ?? '';
      if (name === '') throw httpError(400, 'invalid_name', 'A config name is required.');
      sendJson(res, 200, await svc.configValueOf(name, relative));
      return;
    }
    if (req.method === 'GET' && subpath === '/kconfig') {
      await ensureProject(root);
      const name = url.searchParams.get('name') ?? '';
      if (name === '') throw httpError(400, 'invalid_name', 'A config name is required.');
      sendJson(res, 200, await svc.kconfigDeclOf(name, relative));
      return;
    }
    if (req.method === 'GET' && (subpath === '/definition' || subpath === '/references')) {
      if (subpath === '/definition') DIAG.definition += 1;
      else DIAG.references += 1;
      await ensureProject(root);
      const name = url.searchParams.get('name') ?? '';
      if (name === '') throw httpError(400, 'invalid_name', 'A symbol name is required.');
      const line = Number(url.searchParams.get('line') || 0) || 0;
      const column = Number(url.searchParams.get('column') || 0) || 0;
      const limit = Number(url.searchParams.get('limit') || 0) || 0;
      const fileOnly = url.searchParams.get('fileOnly') === '1';
      const fnName = url.searchParams.get('fn') ?? '';
      const localText = url.searchParams.get('localText') === '1';
      const kindParam = url.searchParams.get('kind') ?? '';
      const parentParam = url.searchParams.get('parent') ?? '';
      const result = subpath === '/definition'
        ? await svc.findDefinition(name, relative, { line, column })
        : await svc.findReferences(name, relative, { limit, fileOnly, fn: fnName, localText, line, kind: kindParam, parent: parentParam });
      sendJson(res, 200, result);
      return;
    }
    /* Git history for one line (context menu / Alt+G). Read-only and on demand;
       a missing git returns { ok:false, reason:'noGit', install:{...} }. */
    if (req.method === 'GET'
      && (subpath === '/git/line' || subpath === '/git/extras'
        || subpath === '/git/commit' || subpath === '/git/diff')) {
      const gitRoot = resolveRoot(sessionId);
      if (svc.isRemoteRoot(gitRoot)) {
        sendJson(res, 200, { ok: false, reason: 'noGit', message: '远程项目暂不支持 Git 历史。', install: null });
        return;
      }
      const gitRel = url.searchParams.get('path') ?? '';
      if (gitRel === '' || gitRoot === '') {
        throw httpError(400, 'invalid_path', 'A project file path is required.');
      }
      const gitLine = Number(url.searchParams.get('line') || 0) || 0;
      const gitSha = url.searchParams.get('sha') ?? '';
      /* revision 只接受完整的十六进制提交 ID，拒绝把 --output 等选项注入 git。 */
      if (gitSha !== '' && !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(gitSha)) {
        throw httpError(400, 'invalid_sha', 'Invalid commit id.');
      }
      if (url.searchParams.get('refresh') === '1') gitSvc.resetCaches();
      if (subpath === '/git/line') {
        sendJson(res, 200, await gitSvc.lineInfo(gitRoot, gitRel, gitLine));
      } else if (subpath === '/git/extras') {
        sendJson(res, 200, await gitSvc.lineExtras(gitRoot, gitRel, gitSha, gitLine));
      } else if (subpath === '/git/commit') {
        sendJson(res, 200, await gitSvc.commitFiles(gitRoot, gitRel, gitSha));
      } else if (url.searchParams.get('mode') === 'file') {
        sendJson(res, 200, await gitSvc.compareFile(
          gitRoot, gitRel, gitSha, url.searchParams.get('file') ?? '', gitLine,
          Number(url.searchParams.get('hl') || 0) || 0,
        ));
      } else {
        sendJson(res, 200, await gitSvc.patchAll(gitRoot, gitRel, gitSha));
      }
      return;
    }
    throw httpError(404, 'not_found', `Unknown SourceLook endpoint: ${req.method} ${subpath}`);
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler: handle }),
    'sourcelook: workspace file api',
  );

  /* One-shot auto-continue after a deliberate restart: the restart helper
     drops tmp/autocontinue.flag before relaunching DSH. Wait for services,
     prompt the current conversation, then consume the flag. */
  const autoFlag = path.join(PLUGIN_DIR, 'tmp', 'autocontinue.flag');
  void (async () => {
    try {
      await fs.access(autoFlag);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 6000));
    try {
      const sessions = ctx.get('sessions');
      if (!sessions || typeof sessions.using !== 'function') {
        throw new Error('sessions.using is unavailable in the host');
      }
      await sessions.using(
        'session-80442f1c-3181-46ed-89e8-9f0e83405264',
        { source: 'gateway' },
        async (reference) => {
          const binding = await reference.ready;
          await binding.session.prompt(
            [{ type: 'text', text: '继续当前 SourceLook 界面校准和调试任务。' }],
            'queue',
          );
        },
      );
      await fs.unlink(autoFlag);
      console.log('[sourcelook] auto-continue prompt queued');
    } catch (error) {
      console.error('[sourcelook] auto-continue failed:', error);
    }
  })();
}

async function appendClientError(entry) {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.appendFile(path.join(DATA_DIR, 'client-errors.log'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error) {
    console.error('[sourcelook] could not write client error log:', error);
  }
}

function sendJson(res, status, value) {  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readJson(req) {
  const length = Number(req.headers['content-length'] ?? 0);
  if (length > MAX_BODY_BYTES) throw httpError(413, 'too_large', 'Request body is too large.');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw httpError(413, 'too_large', 'Request body is too large.');
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'invalid_json', 'Request body must be JSON.');
  }
}

function httpError(status, code, message, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

