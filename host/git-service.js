'use strict';
/*
 * Git history lookup for the "who introduced this line" panel.
 *
 * Everything here is on demand: nothing runs until the user opens the Git
 * window, and nothing is cached across projects except stat-validated blames.
 * The plugin does not bundle git; when it is missing the caller gets a hint
 * object instead of an exception.
 */

const { execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const TIMEOUT = 25000;
const MAX_BUFFER = 48 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ZERO_SHA = /^0+$/;

const GIT_CANDIDATES = process.platform === 'win32'
  ? [
    'git',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
  ]
  : ['git', '/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];

let gitPath = null;
let gitChecked = false;

function runBin(bin, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      cwd,
      timeout: TIMEOUT,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout, stderr) => {
      if (error) {
        const message = String(stderr || error.message || 'git failed').trim();
        error.message = message;
        reject(error);
        return;
      }
      resolve(String(stdout));
    });
  });
}

/** Locate a usable git once. Returns '' when none of the candidates run. */
async function gitBinary() {
  if (gitChecked) return gitPath || '';
  gitChecked = true;
  for (const candidate of GIT_CANDIDATES) {
    if (candidate === '' || candidate == null) continue;
    if (candidate !== 'git' && !fs.existsSync(candidate)) continue;
    try {
      await runBin(candidate, ['--version'], process.cwd());
      gitPath = candidate;
      break;
    } catch {
      /* try the next one */
    }
  }
  return gitPath || '';
}

function gitEnvArgs() {
  /* `safe.directory=*` keeps "dubious ownership" from turning a read-only
     lookup into a hard failure on shared checkouts. */
  return ['-c', 'safe.directory=*', '-c', 'core.quotepath=false', '--no-pager'];
}

async function git(cwd, args) {
  const bin = await gitBinary();
  if (bin === '') {
    const error = new Error('git not found');
    error.code = 'ENOGIT';
    throw error;
  }
  return runBin(bin, [...gitEnvArgs(), ...args], cwd);
}

function installHint() {
  const platform = process.platform;
  if (platform === 'win32') {
    return {
      platform,
      title: '没有找到 git',
      text: '查询历史需要本机安装 git。安装后回到这里点「重新检测」即可，不用重启。',
      commands: [
        { label: 'winget（推荐）', command: 'winget install --id Git.Git -e' },
        { label: '安装包', command: 'https://git-scm.com/download/win' },
      ],
      note: '安装时保留默认选项（"Git from the command line and also from 3rd-party software"）。',
    };
  }
  if (platform === 'darwin') {
    return {
      platform,
      title: '没有找到 git',
      text: '查询历史需要本机安装 git。安装后回到这里点「重新检测」即可。',
      commands: [
        { label: 'Xcode 命令行工具', command: 'xcode-select --install' },
        { label: 'Homebrew', command: 'brew install git' },
      ],
      note: '',
    };
  }
  return {
    platform,
    title: '没有找到 git',
    text: '查询历史需要本机安装 git。安装后回到这里点「重新检测」即可。',
    commands: [
      { label: 'Debian / Ubuntu', command: 'sudo apt install git' },
      { label: 'Fedora / RHEL', command: 'sudo dnf install git' },
      { label: 'Arch', command: 'sudo pacman -S git' },
    ],
    note: '',
  };
}

const repoCache = new Map(); // dir -> { root, shallow, at }

async function repoOf(absFile) {
  const dir = path.dirname(absFile);
  if (repoCache.has(dir)) return repoCache.get(dir);
  let info = { root: '', shallow: false };
  try {
    const root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
    if (root !== '') {
      /* 浅克隆：直接看 .git/shallow，省一次 git 进程。 */
      let shallow = false;
      try { shallow = fs.existsSync(path.join(root, '.git', 'shallow')); } catch { shallow = false; }
      info = { root: path.resolve(root), shallow };
    }
  } catch {
    info = { root: '', shallow: false };
  }
  repoCache.set(dir, info);
  if (repoCache.size > 500) repoCache.clear();
  return info;
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function repoRel(repoRoot, absFile) {
  return toPosix(path.relative(repoRoot, absFile));
}

function parseLinePorcelain(out) {
  const lines = String(out).split('\n');
  const head = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?\s*$/.exec(lines[0] || '');
  if (!head) return null;
  const rec = { sha: head[1], origLine: Number(head[2]), finalLine: Number(head[3]) };
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('\t')) {
      rec.lineText = line.slice(1);
      break;
    }
    const space = line.indexOf(' ');
    if (space < 0) continue;
    rec[line.slice(0, space)] = line.slice(space + 1);
  }
  return rec;
}

async function blameLine(repoRoot, relPath, line) {
  const out = await git(repoRoot, [
    'blame', '--line-porcelain', '-M', '-C', '-C', '-L', `${line},${line}`, '--', relPath,
  ]);
  return parseLinePorcelain(out);
}

function parentsOf(repoRoot, sha) {
  return git(repoRoot, ['rev-list', '--parents', '-n', '1', sha]).then((out) => {
    const parts = out.trim().split(/\s+/);
    return parts.slice(1);
  }).catch(() => []);
}

async function fileAt(repoRoot, sha, relPath) {
  try {
    return await git(repoRoot, ['show', `${sha}:${relPath}`]);
  } catch {
    return '';
  }
}

/** Find the line in `text` that equals `wanted`, closest to `near` (1-based). */
function nearestLine(text, wanted, near) {
  const lines = String(text).split('\n');
  const target = String(wanted).trim();
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== target) continue;
    const distance = Math.abs((i + 1) - near);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i + 1;
    }
  }
  return best;
}

/**
 * If blame lands on a merge commit, walk back into the parent that already had
 * this line, so the panel shows the original author instead of the merge.
 */
async function resolveMerge(repoRoot, relPath, rec, firstParents) {
  let current = rec;
  let hops = 0;
  const via = [];
  while (current && !ZERO_SHA.test(current.sha) && hops < 5) {
    const parents = (current === rec && Array.isArray(firstParents) && firstParents.length > 0)
      ? firstParents
      : await parentsOf(repoRoot, current.sha);
    if (parents.length < 2) break;
    const wanted = current.lineText || '';
    let next = null;
    for (const parent of parents) {
      const text = await fileAt(repoRoot, parent, relPath);
      const line = nearestLine(text, wanted, current.origLine);
      if (line <= 0) continue;
      try {
        const candidate = await blameLine(repoRoot, relPath, line);
        if (candidate && candidate.sha && !ZERO_SHA.test(candidate.sha)
          && (candidate.lineText || '').trim() === wanted.trim()) {
          next = candidate;
          break;
        }
      } catch { /* try next parent */ }
    }
    if (next === null) break;
    via.push(current.sha);
    current = next;
    hops += 1;
  }
  if (via.length > 0) {
    current.viaMerges = via;
  }
  return current;
}

const commitCache = new Map(); // sha -> details
const blameFileCache = new Map(); // repo|rel|mtime|size|head -> Map(line -> sha)
const fileDiffCache = new Map(); // repo|sha|file -> { path, hunks, binary, truncated }
const lineInfoCache = new Map(); // repo|rel|line|mtime|size -> { at, value }（30s）

async function headSha(repoRoot) {
  try {
    return (await git(repoRoot, ['rev-parse', 'HEAD'])).trim();
  } catch {
    return '';
  }
}

async function commitDetail(repoRoot, sha) {
  if (commitCache.has(sha)) return commitCache.get(sha);
  const out = await git(repoRoot, [
    'show', '-s', '--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s%x00%b%x00%P', sha,
  ]);
  const parts = out.split('\x00');
  const detail = {
    sha: parts[0] || sha,
    short: parts[1] || sha.slice(0, 7),
    author: parts[2] || '',
    authorEmail: parts[3] || '',
    authorAt: Number(parts[4] || 0),
    committer: parts[5] || '',
    committerEmail: parts[6] || '',
    committedAt: Number(parts[7] || 0),
    subject: parts[8] || '',
    body: (parts[9] || '').trim(),
    parents: String(parts[10] || '').trim().split(/s+/).filter(Boolean),
  };
  commitCache.set(sha, detail);
  if (commitCache.size > 200) commitCache.clear();
  return detail;
}

async function fullBlameMap(repoRoot, relPath, absFile) {
  let stat = null;
  try { stat = fs.statSync(absFile); } catch { return null; }
  const head = await headSha(repoRoot);
  const key = `${repoRoot}\u0000${relPath}\u0000${stat.mtimeMs}\u0000${stat.size}\u0000${head}`;
  if (blameFileCache.has(key)) return blameFileCache.get(key);
  let out = '';
  try {
    out = await git(repoRoot, ['blame', '--line-porcelain', '-s', '--', relPath]);
  } catch {
    return null;
  }
  const map = new Map();
  let lineNo = 0;
  for (const line of out.split('\n')) {
    const head2 = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?\s*$/.exec(line);
    if (head2) {
      lineNo = Number(head2[3]);
      map.set(lineNo, head2[1]);
    }
  }
  blameFileCache.set(key, map);
  if (blameFileCache.size > 30) blameFileCache.clear();
  return map;
}

async function followups(repoRoot, relPath, line, limit) {
  try {
    const out = await git(repoRoot, [
      'log', '-L', `${line},${line}:${relPath}`,
      '--format=%x01%H|%an|%at|%s', '-n', String(limit || 8),
    ]);
    const rows = [];
    for (const raw of out.split('\n')) {
      if (!raw.startsWith('\x01')) continue;
      const [sha, author, at, subject] = raw.slice(1).split('|');
      if (!sha) continue;
      rows.push({ sha, short: sha.slice(0, 7), author, at: Number(at || 0), subject: subject || '' });
    }
    return rows;
  } catch {
    return [];
  }
}

function parseUnifiedDiff(out) {
  const hunks = [];
  let current = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of String(out).split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      current = { oldStart: oldNo, newStart: newNo, rows: [] };
      hunks.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const tag = line[0];
    const text = line.slice(1);
    if (tag === ' ') {
      current.rows.push({ type: 'same', oldNo, newNo, old: text, new: text });
      oldNo += 1;
      newNo += 1;
    } else if (tag === '-') {
      current.rows.push({ type: 'del', oldNo, newNo: 0, old: text, new: '' });
      oldNo += 1;
    } else if (tag === '+') {
      current.rows.push({ type: 'add', oldNo: 0, newNo, old: '', new: text });
      newNo += 1;
    }
  }
  return hunks;
}

async function numstat(repoRoot, from, to, relPath) {
  try {
    const out = await git(repoRoot, ['diff', '--numstat', from, to || '--', '--', relPath]);
    const [added, deleted] = out.trim().split('\t');
    return {
      added: added === '-' ? -1 : Number(added || 0),
      deleted: deleted === '-' ? -1 : Number(deleted || 0),
    };
  } catch {
    return { added: 0, deleted: 0 };
  }
}

/**
 * One-call summary: availability, repo state, blame, commit, surviving lines.
 * Returns { ok:false, reason } instead of throwing for the expected misses.
 */
async function lineInfo(projectRoot, rel, line) {
  const absFile = path.join(projectRoot, rel);
  const bin = await gitBinary();
  if (bin === '') return { ok: false, reason: 'noGit', install: installHint() };

  const repo = await repoOf(absFile);
  if (repo.root === '') return { ok: false, reason: 'noRepo' };

  let stat = null;
  try { stat = fs.statSync(absFile); } catch { return { ok: false, reason: 'missing' }; }
  try {
    const lineCount = fs.readFileSync(absFile, 'utf8').split('\n').length;
    if (Number(line) < 1 || Number(line) > lineCount) return { ok: false, reason: 'lineOutOfRange' };
  } catch { /* blame will report it */ }

  const relPath = repoRel(repo.root, absFile);
  const cacheKey = `${repo.root}|${relPath}|${Number(line) || 1}|${stat.mtimeMs}|${stat.size}`;
  const cachedLine = lineInfoCache.get(cacheKey);
  if (cachedLine && Date.now() - cachedLine.at < 30000) return cachedLine.value;

  let rec = null;
  try {
    rec = await blameLine(repo.root, relPath, line);
  } catch {
    return { ok: false, reason: 'notTracked' };
  }
  if (!rec) return { ok: false, reason: 'notTracked' };

  const uncommitted = ZERO_SHA.test(rec.sha);
  let resolved = rec;
  let detail = null;
  if (!uncommitted) {
    /* 先拿提交详情（含父提交），只有真的是 merge 才去回溯；普通提交省掉一次
       `rev-list --parents`。 */
    detail = await commitDetail(repo.root, rec.sha).catch(() => null);
    if (detail && Array.isArray(detail.parents) && detail.parents.length > 1) {
      try { resolved = await resolveMerge(repo.root, relPath, rec, detail.parents); } catch { resolved = rec; }
      if (resolved.sha !== rec.sha) detail = await commitDetail(repo.root, resolved.sha).catch(() => null);
    }
  }

  let introduced = 0;
  if (!uncommitted) {
    const from = detail?.parents?.[0] || (await parentsOf(repo.root, resolved.sha))[0] || EMPTY_TREE;
    const stat2 = await numstat(repo.root, from, resolved.sha, relPath).catch(() => ({ added: 0 }));
    introduced = stat2.added;
  }

  const result = {
    ok: true,
    repo: { root: repo.root, shallow: repo.shallow },
    file: { rel: relPath, abs: absFile, line: Number(line) },
    blame: {
      sha: resolved.sha,
      short: resolved.sha.slice(0, 7),
      origLine: Number(resolved.origLine || line),
      finalLine: Number(resolved.finalLine || line),
      origFile: resolved.filename || relPath,
      lineText: resolved.lineText || '',
      uncommitted,
      viaMerges: resolved.viaMerges || [],
    },
    commit: detail,
    stats: { introduced },
    later: [],
    shallow: repo.shallow,
  };
  lineInfoCache.set(cacheKey, { at: Date.now(), value: result });
  if (lineInfoCache.size > 100) lineInfoCache.clear();
  return result;
}

/** 慢查询（全文件 blame 统计 + `git log -L` 后续变更）单独走这里，面板先出来再补。 */
async function lineExtras(projectRoot, rel, sha, line) {
  const absFile = path.join(projectRoot, rel);
  const bin = await gitBinary();
  if (bin === '') return { ok: false, reason: 'noGit' };
  const repo = await repoOf(absFile);
  if (repo.root === '') return { ok: false, reason: 'noRepo' };
  const relPath = repoRel(repo.root, absFile);
  const resolved = await resolveCommit(repo.root, relPath, sha, line);
  if (resolved.sha === '') return { ok: false, reason: resolved.reason };

  let surviving = 0;
  const map = await fullBlameMap(repo.root, relPath, absFile);
  if (map) {
    for (const commit of map.values()) if (commit === resolved.sha) surviving += 1;
  }
  let later = await followups(repo.root, relPath, Number(line) || 1, 6).catch(() => []);
  later = later.filter((row) => row.sha !== resolved.sha);
  return { ok: true, surviving, later };
}

const MAX_PATCH_ROWS = 4000;

function splitDiffFiles(out) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  let rows = 0;
  let truncated = false;
  const push = (row) => {
    if (hunk === null || rows >= MAX_PATCH_ROWS) {
      if (rows >= MAX_PATCH_ROWS) truncated = true;
      return;
    }
    hunk.rows.push(row);
    rows += 1;
  };
  for (const line of String(out).split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      file = {
        path: m ? m[2] : '',
        oldPath: m ? m[1] : '',
        status: 'modified',
        hunks: [],
        binary: false,
      };
      files.push(file);
      hunk = null;
      continue;
    }
    if (file === null) continue;
    if (line.startsWith('new file mode')) { file.status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { file.status = 'deleted'; continue; }
    if (line.startsWith('rename from ')) { file.oldPath = line.slice(12); continue; }
    if (line.startsWith('rename to ')) { file.path = line.slice(10); continue; }
    if (line.startsWith('Binary files ')) { file.binary = true; continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw === '/dev/null') {
        if (line.startsWith('--- ')) file.status = file.status === 'modified' ? 'added' : file.status;
        continue;
      }
      const cleaned = raw.replace(/^[ab]\//, '');
      if (line.startsWith('+++ ')) file.path = cleaned;
      else file.oldPath = cleaned;
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      hunk = { oldStart: oldNo, newStart: newNo, rows: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) continue;
    if (line.startsWith('\\')) continue;
    const tag = line[0];
    const text = line.slice(1);
    if (tag === ' ') {
      push({ type: 'same', oldNo, newNo, old: text, new: text });
      oldNo += 1;
      newNo += 1;
    } else if (tag === '-') {
      push({ type: 'del', oldNo, newNo: 0, old: text, new: '' });
      oldNo += 1;
    } else if (tag === '+') {
      push({ type: 'add', oldNo: 0, newNo, old: '', new: text });
      newNo += 1;
    }
  }
  return { files, truncated };
}

async function resolveCommit(repo, relPath, sha, line) {
  let value = String(sha || '').trim();
  if (value === '') {
    const rec = await blameLine(repo, relPath, Number(line) || 1).catch(() => null);
    if (!rec) return { sha: '', reason: 'notTracked' };
    value = rec.sha;
  }
  if (ZERO_SHA.test(value)) return { sha: '', reason: 'uncommitted' };
  return { sha: value, reason: '' };
}

/** Files touched by a commit (first-parent diff), for the compare picker. */
async function commitFiles(projectRoot, rel, sha) {
  const absFile = path.join(projectRoot, rel);
  const bin = await gitBinary();
  if (bin === '') return { ok: false, reason: 'noGit', install: installHint() };
  const repo = await repoOf(absFile);
  if (repo.root === '') return { ok: false, reason: 'noRepo' };
  const relPath = repoRel(repo.root, absFile);
  const resolved = await resolveCommit(repo.root, relPath, sha, 0);
  if (resolved.sha === '') return { ok: false, reason: resolved.reason };
  const parent = (await parentsOf(repo.root, resolved.sha))[0] || EMPTY_TREE;
  let out = '';
  try {
    out = await git(repo.root, ['diff', '--name-status', '-M', parent, resolved.sha]);
  } catch (error) {
    return { ok: false, reason: 'error', message: String(error?.message || error) };
  }
  const files = [];
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const parts = line.split('\t');
    const code = (parts[0] || '').charAt(0);
    const pathPart = parts.length >= 3 ? parts[2] : (parts[1] || '');
    if (pathPart === '') continue;
    const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified';
    files.push({ path: pathPart, status, oldPath: code === 'R' ? (parts[1] || '') : '' });
  }
  return { ok: true, sha: resolved.sha, files };
}

/** Whole commit diff (all files, unified) for the patch view. */
/* 所有提交统一走「文件清单 + 按文件懒加载」：patch 内容永远只按文件取，
   不再一次性生成整份 diff。初始提交/批量重构也因此不会产生巨大 patch。 */
async function patchAll(projectRoot, rel, sha) {
  const absFile = path.join(projectRoot, rel);
  const bin = await gitBinary();
  if (bin === '') return { ok: false, reason: 'noGit', install: installHint() };
  const repo = await repoOf(absFile);
  if (repo.root === '') return { ok: false, reason: 'noRepo' };
  const relPath = repoRel(repo.root, absFile);
  const resolved = await resolveCommit(repo.root, relPath, sha, 0);
  if (resolved.sha === '') return { ok: false, reason: resolved.reason };
  const parents = await parentsOf(repo.root, resolved.sha).catch(() => []);
  const parent = parents[0] || EMPTY_TREE;
  const detail = await commitDetail(repo.root, resolved.sha).catch(() => null);

  const files = [];
  let insertions = 0;
  let deletions = 0;
  try {
    const [ns, names] = await Promise.all([
      git(repo.root, ['diff', '--numstat', '-M', parent, resolved.sha]),
      git(repo.root, ['diff', '--name-status', '-M', parent, resolved.sha]).catch(() => ''),
    ]);
    const statusByPath = new Map();
    for (const line of names.split('\n')) {
      if (line.trim() === '') continue;
      const parts = line.split('\t');
      const code = (parts[0] || '').charAt(0);
      const pathPart = parts.length >= 3 ? parts[2] : (parts[1] || '');
      if (pathPart === '') continue;
      statusByPath.set(pathPart, code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified');
    }
    for (const row of ns.split('\n')) {
      const parts = row.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : (Number(parts[0]) || 0);
      const deleted = parts[1] === '-' ? 0 : (Number(parts[1]) || 0);
      let pathPart = parts[2];
      if (pathPart.includes(' => ')) {
        /* rename 的 numstat 写成 `old => new` 或 `{a => b}/c`；只取新路径。 */
        pathPart = pathPart.replace(/\{[^}]*=>\s*([^}]*)\}/, '$1').replace(/^[^ ]* => /, '');
      }
      insertions += added;
      deletions += deleted;
      files.push({
        path: pathPart,
        status: statusByPath.get(pathPart) || 'modified',
        added,
        deleted,
      });
    }
  } catch { /* 文件清单拿不到就按空处理 */ }

  return {
    ok: true,
    sha: resolved.sha,
    commit: detail,
    parents,
    stats: { files: files.length, insertions, deletions },
    files,
    initial: parents.length === 0,
  };
}

/** One file, parent vs commit, side-by-side rows for the compare view. */
async function compareFile(projectRoot, rel, sha, file, line, hl) {
  const absFile = path.join(projectRoot, rel);
  const bin = await gitBinary();
  if (bin === '') return { ok: false, reason: 'noGit', install: installHint() };
  const repo = await repoOf(absFile);
  if (repo.root === '') return { ok: false, reason: 'noRepo' };
  const relPath = repoRel(repo.root, absFile);
  const resolved = await resolveCommit(repo.root, relPath, sha, line);
  if (resolved.sha === '') return { ok: false, reason: resolved.reason };
  const target = String(file || '').trim();
  if (target === '') return { ok: false, reason: 'nofile' };
  const key = `${repo.root}|${resolved.sha}|${target}`;
  let cached = fileDiffCache.get(key);
  if (!cached) {
    const parent = (await parentsOf(repo.root, resolved.sha))[0] || EMPTY_TREE;
    let raw = '';
    try {
      raw = await git(repo.root, ['diff', '--no-color', '--unified=3', parent, resolved.sha, '--', target]);
    } catch (error) {
      return { ok: false, reason: 'error', message: String(error?.message || error) };
    }
    const parsed = splitDiffFiles(raw);
    const hit = parsed.files[0] || { path: target, hunks: [], binary: false, status: 'modified' };
    cached = {
      path: hit.path || target,
      hunks: hit.hunks,
      raw: raw.length > 2 * 1024 * 1024 ? raw.slice(0, 2 * 1024 * 1024) : raw,
      binary: hit.binary === true,
      truncated: parsed.truncated,
    };
    fileDiffCache.set(key, cached);
    if (fileDiffCache.size > 80) fileDiffCache.clear();
  }
  let highlight = Number(hl) || 0;
  if (highlight <= 0 && target === relPath) {
    const rec = await blameLine(repo.root, relPath, Number(line) || 1).catch(() => null);
    highlight = rec && !ZERO_SHA.test(rec.sha) ? Number(rec.origLine) || 0 : 0;
  }
  return {
    ok: true,
    sha: resolved.sha,
    file: cached.path,
    hunks: cached.hunks,
    raw: cached.raw,
    binary: cached.binary,
    truncated: cached.truncated,
    highlight,
  };
}

function resetCaches() {
  repoCache.clear();
  commitCache.clear();
  blameFileCache.clear();
  fileDiffCache.clear();
  lineInfoCache.clear();
  gitChecked = false;
  gitPath = null;
}

module.exports = {
  lineInfo, lineExtras, commitFiles, patchAll, compareFile, installHint, resetCaches, gitBinary,
};
