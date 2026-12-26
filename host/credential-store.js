'use strict';
/*
 * Windows DPAPI credential store for remote SSH/SFTP passwords.
 *
 * No extra master password is needed: DPAPI derives its key from the current
 * Windows account + machine, so the user's normal login already unlocks it.
 * Ciphertext lives in %USERPROFILE%/.sourcelook/credentials.json, keyed by
 * user@host:port. Plaintext passwords never touch disk, settings.json, the
 * project tree or the index.
 *
 * ProtectedData is a Windows-only API; on other platforms every operation
 * degrades gracefully (get -> null, set -> false) so the remote dialog still
 * works by asking for the password each time.
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const DIR = path.join(os.homedir(), '.sourcelook');
const FILE = path.join(DIR, 'credentials.json');

const PS_PROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))',
  '$obj = $raw | ConvertFrom-Json',
  '$bytes = [Text.Encoding]::UTF8.GetBytes([string]$obj.secret)',
  '$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Convert]::ToBase64String($enc)',
].join('\n');

const PS_UNPROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))',
  '$obj = $raw | ConvertFrom-Json',
  '$bytes = [Convert]::FromBase64String([string]$obj.cipher)',
  '$dec = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Convert]::ToBase64String($dec)',
].join('\n');

function supported() {
  return process.platform === 'win32';
}

function keyOf(user, host, port) {
  return `${String(user || 'root')}@${String(host || '').toLowerCase()}:${Number(port) || 22}`;
}

async function runPs(script, payload) {
  /* 用仅含 base64 的短命临时文件传参：密码不进进程命令行，也避开
     PowerShell -EncodedCommand 下 [Console]::In 挂起的问题。 */
  await fsp.mkdir(DIR, { recursive: true });
  const inputFile = path.join(DIR, 'ps-' + process.pid + '-' + Date.now() + '.in');
  await fsp.writeFile(inputFile, Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'), 'utf8');
  const actual = script.replace('[Console]::In.ReadToEnd().Trim()',
    `[IO.File]::ReadAllText('${inputFile.replace(/\\/g, '/')}').Trim()`);
  const encoded = Buffer.from(actual, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-STA', '-EncodedCommand', encoded
    ], {
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    return String(stdout || '').trim();
  } finally {
    try { await fsp.unlink(inputFile); } catch { /* already gone */ }
  }
}

async function readStore() {
  try {
    const data = JSON.parse(await fsp.readFile(FILE, 'utf8'));
    return data && typeof data === 'object' && data.entries && typeof data.entries === 'object'
      ? { version: 1, entries: data.entries }
      : { version: 1, entries: {} };
  } catch {
    return { version: 1, entries: {} };
  }
}

async function writeStore(store) {
  await fsp.mkdir(DIR, { recursive: true });
  const tmp = FILE + '.tmp-' + process.pid;
  await fsp.writeFile(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8');
  try { await fsp.chmod(tmp, 0o600); } catch { /* Windows ignores POSIX mode */ }
  await fsp.rename(tmp, FILE);
}

async function getPassword(user, host, port) {
  if (!supported()) return null;
  const key = keyOf(user, host, port);
  const store = await readStore();
  const cipher = store.entries[key];
  if (typeof cipher !== 'string' || cipher === '') return null;
  try {
    const plainB64 = await runPs(PS_UNPROTECT, { cipher });
    return Buffer.from(plainB64, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

async function setPassword(user, host, port, password) {
  if (!supported() || typeof password !== 'string' || password === '') return false;
  const key = keyOf(user, host, port);
  let cipher;
  try {
    cipher = await runPs(PS_PROTECT, { secret: password });
  } catch {
    return false;
  }
  if (!cipher) return false;
  const store = await readStore();
  store.entries[key] = cipher;
  await writeStore(store);
  return true;
}

async function deletePassword(user, host, port) {
  if (!supported()) return false;
  const key = keyOf(user, host, port);
  const store = await readStore();
  if (!(key in store.entries)) return false;
  delete store.entries[key];
  await writeStore(store);
  return true;
}

async function listKeys() {
  const store = await readStore();
  return Object.keys(store.entries).sort();
}

module.exports = {
  supported,
  keyOf,
  getPassword,
  setPassword,
  deletePassword,
  listKeys,
};
