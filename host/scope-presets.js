'use strict';
/*
 * 索引范围「快捷排除」：项目识别 + 一键排除按钮。
 *
 * 设计取舍（用户 2026-12-09 定）：
 *   - 增强只做「一键排除」，没有「只保留」。要「只留 x86」就列出其余架构。
 *   - 增强按「项目类型」共享，不绑目录：两份 DPDK 识别为同一 profile 就共用。
 *   - 内置增强随插件；用户自定义 / AI 生成的存**用户级全局目录**，所有项目共享。
 *   - 识别靠内容（files / dirs / contains），只扫根目录与几个小文件，绝不全树。
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

/* 全局（用户级）存储：与具体项目无关。 */
const GLOBAL_DIR = path.join(os.homedir(), '.sourcelook');
const PRESET_FILE = path.join(GLOBAL_DIR, 'scope-presets.json');
const KEEP_FILE = path.join(GLOBAL_DIR, 'scope-keeps.json');

const DETECT_MIN_RATIO = 0.6;
const DETECT_MIN_SCORE = 2;
const MAX_PRESET_PATHS = 300;

/* 内置 profile：识别特征 + 一键排除按钮（纯数据，可随手加）。 */
const BUILTIN = [
  {
    id: 'linux',
    label: 'Linux 内核',
    detect: {
      files: ['Kconfig', 'init/main.c', 'MAINTAINERS'],
      dirs: ['arch', 'drivers', 'include/linux', 'kernel'],
      contains: [{ path: 'Makefile', pattern: '^VERSION\\s*=' }],
    },
    buttons: [
      { id: 'linux-dots', group: '默认', label: '非源码目录', exclude: ['.*'] },
      { id: 'linux-drivers', group: '子系统', label: '驱动', exclude: ['drivers'] },
      { id: 'linux-sound', group: '子系统', label: '声音', exclude: ['sound'] },
      { id: 'linux-virt', group: '子系统', label: '虚拟化', exclude: ['virt'] },
      { id: 'linux-arch', group: '架构与平台', label: '架构（保留 x86）', exclude: [] },
      { id: 'linux-firmware', group: '架构与平台', label: '固件', exclude: ['firmware'] },
      { id: 'linux-docs', group: '文档与工具', label: '文档/示例', exclude: ['Documentation', 'samples', 'selftests'] },
      { id: 'linux-tools', group: '文档与工具', label: '工具/脚本', exclude: ['tools', 'scripts'] },
      { id: 'linux-crypto', group: '其它', label: '加密/证书/安全', exclude: ['crypto', 'certs', 'LICENSES', 'security'] },
      { id: 'linux-rust', group: '其它', label: 'Rust', exclude: ['rust'] },
    ],
  },
  {
    id: 'dpdk',
    label: 'DPDK',
    detect: {
      files: ['meson.build', 'VERSION', 'MAINTAINERS'],
      dirs: ['lib', 'drivers', 'config'],
      contains: [],
    },
    buttons: [
      { id: 'dpdk-dots', group: '默认', label: '非源码目录', exclude: ['.*'] },
      { id: 'dpdk-docs', group: '文档与工具', label: '文档/示例/测试', exclude: ['doc', 'examples', 'app', 'usertools', 'test'] },
    ],
  },
];

const remoteFs = require('./remote-fs');

/** 本地/远程统一的浅扫描 IO 适配器。 */
function ioAdapter(io) {
  if (!io) {
    return {
      readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
      stat: (p) => fsp.stat(p),
      readText: (p) => fsp.readFile(p, 'utf8'),
      join: (base, sub) => path.join(base, sub),
    };
  }
  return {
    readdir: (p) => io.readdir(p),
    stat: (p) => io.stat(p),
    readText: (p) => io.readText(p),
    join: (base, sub) => remoteFs.join(base, sub),
  };
}

const isDir = (e) => typeof e.isDirectory === 'function' ? e.isDirectory() : !!e.isDirectory;

async function statOrNull(io, abs) {
  try { return await io.stat(abs); } catch { return null; }
}

async function fileContains(io, abs, pattern) {
  try {
    const stat = await io.stat(abs);
    if (!stat.isFile() || stat.size > 512 * 1024) return false;
    const text = await io.readText(abs);
    return new RegExp(pattern, 'm').test(text);
  } catch {
    return false;
  }
}

/* 浅扫描根目录：只在根上读几个标志文件。不可读时返回 unknown。 */
async function detectProfile(root, io) {
  const a = ioAdapter(io);
  const unknown = { profileId: '', label: '未识别', confidence: 0, matched: 0, total: 0, root };
  let entries = null;
  try {
    entries = await a.readdir(root);
  } catch {
    return unknown;
  }
  const dirNames = new Set();
  const fileNames = new Set();
  for (const entry of entries) {
    if (isDir(entry)) dirNames.add(entry.name);
    else fileNames.add(entry.name);
  }

  let best = null;
  for (const profile of BUILTIN) {
    const spec = profile.detect || {};
    let score = 0;
    let total = 0;

    for (const rel of spec.files || []) {
      total += 1;
      const first = rel.split('/')[0];
      if (rel.includes('/') || !fileNames.has(first)) {
        if (await statOrNull(a, a.join(root, rel))) score += 1;
      } else {
        score += 1;
      }
    }
    for (const rel of spec.dirs || []) {
      total += 1;
      const first = rel.split('/')[0];
      if (rel.includes('/') || !dirNames.has(first)) {
        const st = await statOrNull(a, a.join(root, rel));
        if (st && st.isDirectory()) score += 1;
      } else {
        score += 1;
      }
    }
    for (const rule of spec.contains || []) {
      total += 1;
      if (rule && rule.path && rule.pattern && await fileContains(a, a.join(root, rule.path), rule.pattern)) {
        score += 1;
      }
    }
    if (total === 0) continue;
    const ratio = score / total;
    if (score >= DETECT_MIN_SCORE && ratio >= DETECT_MIN_RATIO
        && (!best || ratio > best.confidence || (ratio === best.confidence && score > best.matched))) {
      best = {
        profileId: profile.id,
        label: profile.label,
        confidence: Number(ratio.toFixed(2)),
        matched: score,
        total,
        root,
      };
    }
  }
  return best || unknown;
}

async function listNames(root, rel, cap, a) {
  try {
    const entries = await a.readdir(a.join(root, rel));
    return entries
      .filter(isDir)
      .map((e) => e.name)
      .sort((x, y) => x.localeCompare(y))
      .slice(0, cap);
  } catch {
    return [];
  }
}

/* 给 AI 的项目指纹：真实存在的顶层结构，避免它编造路径。 */
async function fingerprint(root, io) {
  const a = ioAdapter(io);
  let top = [];
  try {
    const entries = await a.readdir(root);
    top = entries
      .filter(isDir)
      .map((e) => e.name)
      .sort((x, y) => x.localeCompare(y))
      .slice(0, 160);
  } catch { /* unreadable */ }
  return {
    topDirs: top,
    arch: await listNames(root, 'arch', 120, a),
    drivers: await listNames(root, 'drivers', 200, a),
    netEthernet: await listNames(root, 'drivers/net/ethernet', 120, a),
  };
}

function readData() {
  try {
    const data = JSON.parse(fs.readFileSync(PRESET_FILE, 'utf8'));
    return {
      presets: Array.isArray(data && data.presets) ? data.presets : [],
      hidden: data && typeof data.hidden === 'object' && data.hidden !== null ? data.hidden : {},
    };
  } catch {
    return { presets: [], hidden: {} };
  }
}

function writeData(data) {
  fs.mkdirSync(GLOBAL_DIR, { recursive: true });
  const payload = {
    version: 1,
    presets: Array.isArray(data && data.presets) ? data.presets : [],
    hidden: data && typeof data.hidden === 'object' && data.hidden !== null ? data.hidden : {},
  };
  fs.writeFileSync(PRESET_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function readCustom() { return readData().presets; }
function writeCustom(presets) { const data = readData(); data.presets = presets; writeData(data); }

/* 内置按钮可被用户删除（隐藏），也支持一键恢复。按 profile 记录。 */
function hiddenFor(profileId) {
  const list = readData().hidden[profileId || ''];
  return Array.isArray(list) ? list : [];
}

function hideBuiltin(profileId, id) {
  const data = readData();
  const key = profileId || '';
  const set = new Set(Array.isArray(data.hidden[key]) ? data.hidden[key] : []);
  set.add(String(id));
  data.hidden[key] = Array.from(set);
  writeData(data);
  return data.hidden[key];
}

function restoreBuiltins(profileId) {
  const data = readData();
  data.hidden[profileId || ''] = [];
  writeData(data);
  return [];
}

function builtinButtons(profileId) {
  const profile = BUILTIN.find((p) => p.id === profileId);
  if (!profile) return [];
  const hidden = new Set(hiddenFor(profileId));
  return profile.buttons
    .filter((b) => !hidden.has(b.id))
    .map((b) => ({ ...b, builtin: true, profileId }));
}

function sameProfile(presetProfile, detectedId) {
  return (presetProfile || '') === (detectedId || '');
}

async function listForRoot(root, detect) {
  const profileId = detect && detect.profileId ? detect.profileId : '';
  const buttons = builtinButtons(profileId);
  /* Linux「排除架构」默认保留 x86：按真实 arch/ 目录生成排除列表，用户可再手调。 */
  if (profileId === 'linux') {
    const arch = await listNames(root, 'arch', 120);
    const archBtn = buttons.find((b) => b.id === 'linux-arch');
    if (archBtn) {
      if (arch.length > 0) {
        const keep = arch.includes('x86') ? 'x86' : arch[0];
        archBtn.exclude = arch.filter((d) => d !== keep).map((d) => 'arch/' + d);
      } else {
        archBtn.exclude = ['arch'];
      }
    }
  }
  const custom = readCustom()
    .filter((p) => sameProfile(p && p.profileId, profileId))
    .map((p) => ({
      id: p.id,
      label: p.label,
      exclude: Array.isArray(p.exclude) ? p.exclude : [],
      profileId: p.profileId || '',
      builtin: false,
    }));
  return { buttons, custom, hidden: hiddenFor(profileId) };
}

/* 校验一组排除路径：必须存在、规范、去重；远程项目跳过存在性检查。 */
async function validateExclude(root, excludes, options) {
  const skip = !!(options && options.skipCheck);
  const ok = [];
  const errors = [];
  const seen = new Set();
  const list = Array.isArray(excludes) ? excludes : [];
  for (const raw of list) {
    if (ok.length + errors.length >= MAX_PRESET_PATHS) break;
    if (typeof raw !== 'string') continue;
    let rel = raw.replace(/\\/g, '/').trim();
    while (rel.startsWith('./')) rel = rel.slice(2);
    rel = rel.replace(/\/+$/, '');
    if (rel === '' || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) {
      errors.push({ path: String(raw), reason: 'invalid' });
      continue;
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (rel === '.*') { ok.push(rel); continue; }   // 通配：排除所有点开头目录
    if (!skip) {
      const a = ioAdapter(options && options.io);
      const st = await statOrNull(a, a.join(root, rel));
      if (!st) { errors.push({ path: rel, reason: 'not_found' }); continue; }
    }
    ok.push(rel);
  }
  return { ok, errors };
}

function saveCustom(input) {
  const label = String((input && input.label) || '').trim().slice(0, 80);
  if (label === '') throw new Error('给这个快捷项起个名字。');
  const exclude = Array.isArray(input && input.exclude) ? input.exclude.map(String) : [];
  if (exclude.length === 0) throw new Error('没有可排除的路径。');
  const preset = {
    id: 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    label,
    profileId: String((input && input.profileId) || ''),
    detect: (input && input.detect) || null,
    exclude,
    createdAt: Date.now(),
  };
  const presets = readCustom();
  presets.push(preset);
  writeCustom(presets);
  return preset;
}

function deleteCustom(id) {
  const next = readCustom().filter((p) => p && p.id !== id);
  writeCustom(next);
  return { ok: true, removed: readCustom().length !== next.length };
}

/* AI 生成：给模型一份固定模板 + 项目指纹。只允许「排除」，只输出 JSON。 */
function buildAiPrompt(profileLabel, fp, request) {
  const shape = {
    topDirs: fp.topDirs,
    arch: fp.arch,
    drivers: fp.drivers,
    netEthernet: fp.netEthernet,
  };
  return [
    '你在为 SourceLook 生成一个「一键排除」快捷项（enhancement）。',
    '只输出严格 JSON，不要代码块、不要解释。格式：',
    '{"label":"简短中文名","exclude":["项目内相对路径", "..."]}',
    '规则：',
    '- exclude 只能是项目内已存在的相对路径（目录或文件），不能是绝对路径，不能含 ..，不要 glob。',
    '- 只允许「排除」；如果用户说「只保留 x86」，请把其余架构目录逐个列进 exclude。',
    '- 尽量少而准，别把用户想看的目录也排掉。',
    '',
    '项目类型：' + (profileLabel || '未识别'),
    '项目真实结构（只含已存在的目录）：',
    JSON.stringify(shape),
    '',
    '用户要求：' + (request || ''),
  ].join('\n');
}

function parseAiJson(content) {
  let text = String(content || '').trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  const data = JSON.parse(text);
  const label = String(data && data.label ? data.label : '').trim().slice(0, 80);
  const exclude = Array.isArray(data && data.exclude) ? data.exclude.map(String) : [];
  return { label, exclude };
}

/* 保留区：全局、按项目类型（profile）保存。另一个同类型项目打开时自动带上。
   profiles = 单个路径的自定义保留；bundles = 命名的一组保留（名字 + 多个路径）。 */
function readKeepData() {
  try {
    const data = JSON.parse(fs.readFileSync(KEEP_FILE, 'utf8'));
    return {
      profiles: data && typeof data.profiles === 'object' && data.profiles !== null ? data.profiles : {},
      bundles: data && typeof data.bundles === 'object' && data.bundles !== null ? data.bundles : {},
    };
  } catch { /* missing */ }
  return { profiles: {}, bundles: {} };
}

function writeKeepData(data) {
  fs.mkdirSync(GLOBAL_DIR, { recursive: true });
  fs.writeFileSync(KEEP_FILE, JSON.stringify({
    version: 1,
    profiles: data.profiles || {},
    bundles: data.bundles || {},
  }, null, 2) + '\n', 'utf8');
}

function keepsFor(profileId) {
  const list = readKeepData().profiles[profileId || ''];
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x !== '') : [];
}

function saveKeeps(profileId, list) {
  const key = profileId || '';
  const data = readKeepData();
  data.profiles[key] = Array.from(new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x !== '')));
  writeKeepData(data);
  return data.profiles[key];
}

function bundlesFor(profileId) {
  const list = readKeepData().bundles[profileId || ''];
  if (!Array.isArray(list)) return [];
  return list
    .filter((b) => b && typeof b.id === 'string' && b.id !== '')
    .map((b) => ({
      id: b.id,
      label: String(b.label || ''),
      keep: Array.isArray(b.keep) ? b.keep.filter((x) => typeof x === 'string' && x !== '') : [],
    }));
}

/* 新建「命名自定义保留」：把所有临时保留路径合并成一个按钮。 */
function saveBundle(input) {
  const label = String((input && input.label) || '').trim().slice(0, 80);
  if (label === '') throw new Error('请给这个自定义保留起个名字。');
  const keep = Array.from(new Set((Array.isArray(input && input.keep) ? input.keep : [])
    .map((x) => String(x || '').trim())
    .filter((x) => x !== '')));
  if (keep.length === 0) throw new Error('没有可保留的路径。');
  const key = String((input && input.profileId) || '');
  const data = readKeepData();
  const list = Array.isArray(data.bundles[key]) ? data.bundles[key] : [];
  const bundle = {
    id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    label,
    keep,
    createdAt: Date.now(),
  };
  list.push(bundle);
  data.bundles[key] = list;
  writeKeepData(data);
  return bundle;
}

function updateBundle(id, keep) {
  const data = readKeepData();
  let found = null;
  for (const key of Object.keys(data.bundles)) {
    const list = Array.isArray(data.bundles[key]) ? data.bundles[key] : [];
    const index = list.findIndex((b) => b && b.id === id);
    if (index < 0) continue;
    found = key;
    const nextKeep = Array.from(new Set((Array.isArray(keep) ? keep : [])
      .map((x) => String(x || '').trim())
      .filter((x) => x !== '')));
    if (nextKeep.length === 0) {
      list.splice(index, 1);
    } else {
      list[index] = { ...list[index], keep: nextKeep };
    }
    data.bundles[key] = list;
    writeKeepData(data);
    return nextKeep.length === 0 ? { ok: true, removed: true, bundle: null } : { ok: true, removed: false, bundle: list[index] };
  }
  return { ok: false, removed: false, bundle: null };
}

function deleteBundle(id) {
  const data = readKeepData();
  let removed = false;
  for (const key of Object.keys(data.bundles)) {
    const list = Array.isArray(data.bundles[key]) ? data.bundles[key] : [];
    const next = list.filter((b) => b && b.id !== id);
    if (next.length !== list.length) removed = true;
    data.bundles[key] = next;
  }
  if (removed) writeKeepData(data);
  return { ok: true, removed };
}

module.exports = {
  BUILTIN,
  detectProfile,
  fingerprint,
  builtinButtons,
  listForRoot,
  validateExclude,
  readCustom,
  saveCustom,
  deleteCustom,
  hiddenFor,
  hideBuiltin,
  restoreBuiltins,
  buildAiPrompt,
  parseAiJson,
  keepsFor,
  saveKeeps,
  bundlesFor,
  saveBundle,
  updateBundle,
  deleteBundle,
  GLOBAL_DIR,
  PRESET_FILE,
  KEEP_FILE,
};
