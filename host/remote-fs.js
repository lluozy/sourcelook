'use strict';
/*
 * remote-fs - a SourceLook project that lives on another machine, reached over
 * SSH/SFTP.
 *
 * WHY SFTP: one connection we control, keep alive, and bound to 12 concurrent
 * in-flight requests so a tree walk is latency-bound rather than one round trip
 * at a time. The root is an opaque `ssh://user@host:port/abs/path` URI string so
 * the renderer, file tree, breadcrumb, editor tabs and recent projects all work
 * without knowing that "root" is not a local directory.
 *
 * PATHS ARE POSIX. `path.posix.normalize` cannot be used on the URI itself (it
 * would collapse the "//" after the scheme), so joins happen on the directory
 * part and the prefix is put back verbatim. `_path()` converts a URI to the
 * remote POSIX path right at the SFTP boundary, and refuses paths belonging to
 * a different host.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require(path.join(__dirname, '..', 'vendor', 'node_modules', 'ssh2'));

const CONCURRENCY = 12;
const READ_CHUNK = 256 * 1024;

function isRemote(root) {
  return typeof root === 'string' && /^ssh:\/\//i.test(root);
}

/** `ssh://user@host:port/abs/path` -> { user, host, port, dir }, or null. */
function parse(root) {
  if (!isRemote(root)) return null;
  let u;
  try { u = new URL(String(root)); } catch { return null; }
  if (!u.hostname) return null;
  let dir = '/';
  try { dir = decodeURIComponent(u.pathname || '/'); } catch { dir = u.pathname || '/'; }
  dir = dir.replace(/\/+$/, '') || '/';
  let user = '';
  try { user = decodeURIComponent(u.username || ''); } catch { user = u.username || ''; }
  return {
    user: user || 'root',
    host: u.hostname,
    port: Number(u.port) || 22,
    dir
  };
}

/** Everything before the directory part: `ssh://user@host:port`. */
function prefixOf(root) {
  const u = parse(root);
  if (!u) return String(root).replace(/\/+$/, '');
  const s = String(root).replace(/\/+$/, '');
  const cut = s.length - u.dir.length;
  return cut > 0 ? s.slice(0, cut) : s;
}

function join(base, sub) {
  const b = String(base).replace(/\/+$/, '');
  const s = String(sub == null ? '' : sub).replace(/^\/+/, '');
  return s ? b + '/' + s : b;
}

/** Resolve `rel` under the URI's directory, collapsing `.` and `..`. */
function resolve(root, rel) {
  const u = parse(root);
  if (!u) return path.resolve(root, rel);
  const parts = (u.dir + '/' + String(rel == null ? '' : rel)).split('/');
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') { if (out.length) out.pop(); continue; }
    out.push(p);
  }
  return prefixOf(root) + '/' + out.join('/');
}

/** Relative path inside the root, or null when the path is outside it. */
function rel(root, abs) {
  const base = String(root).replace(/\/+$/, '');
  const s = String(abs == null ? '' : abs).replace(/\\/g, '/');
  if (s === base) return '';
  if (s.indexOf(base + '/') !== 0) return null;
  return s.slice(base.length + 1);
}

function basename(p) {
  const s = String(p == null ? '' : p).replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1);
}

function dirname(p) {
  const s = String(p == null ? '' : p).replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
}

/** Default identity files, in the order ssh itself would try them. */
function defaultKeys() {
  const home = os.homedir();
  return [
    path.join(home, '.ssh', 'id_ed25519'),
    path.join(home, '.ssh', 'id_rsa'),
    path.join(home, '.ssh', 'id_ecdsa')
  ].filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}

class RemoteFs {
  /** @param {object} opts host, port, user, password?, privateKey?(path|Buffer), passphrase? */
  constructor(opts) {
    this.opts = opts || {};
    this.client = null;
    this.sftp = null;
    this.connecting = null;
    this.inflight = 0;
    this.queue = [];
    this.closed = false;
  }

  _connectOptions() {
    const o = this.opts;
    const auth = {};
    if (o.password) auth.password = String(o.password);
    let key = o.privateKey;
    if (typeof key === 'string') {
      try { key = fs.readFileSync(key); } catch { key = null; }
    }
    if (!key) {
      const f = defaultKeys()[0];
      if (f) { try { key = fs.readFileSync(f); } catch { key = null; } }
    }
    if (key) auth.privateKey = key;
    if (o.passphrase) auth.passphrase = String(o.passphrase);
    if (o.agent || process.env.SSH_AUTH_SOCK) auth.agent = o.agent || process.env.SSH_AUTH_SOCK;

    return {
      host: o.host,
      port: Number(o.port) || 22,
      username: o.user || 'root',
      readyTimeout: Number(o.readyTimeout) || 15000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      ...auth
    };
  }

  async connect() {
    if (this.sftp) return this;
    if (!this.connecting) {
      this.connecting = this._connectOnce().finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  async _connectOnce() {
    const cfg = this._connectOptions();
    const client = new Client();
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        client.removeAllListeners();
        try { client.end(); } catch { /* already gone */ }
        reject(err);
      };
      client.once('ready', () => { if (!settled) { settled = true; resolve(); } });
      client.once('error', fail);
      try { client.connect(cfg); } catch (err) { fail(err); }
    });

    const sftp = await new Promise((resolve, reject) => {
      client.sftp((err, s) => (err ? reject(err) : resolve(s)));
    });
    /* A channel error must not become an unhandled 'error' event: it only
       marks the connection dead so the next call reconnects instead of hanging. */
    sftp.on('error', () => { this._reset(); });
    sftp.on('close', () => { this._reset(); });

    this.client = client;
    this.sftp = sftp;
    return this;
  }

  _reset() {
    const c = this.client;
    this.client = null;
    this.sftp = null;
    if (c) { try { c.end(); } catch { /* already gone */ } }
  }

  async close() {
    this.closed = true;
    this._reset();
  }

  _dead(err) {
    const m = String((err && (err.message || err.code)) || err || '');
    return /not connected|no response from server|connection lost|channel open failure|ECONNRESET|EPIPE|ETIMEDOUT|timed out/i.test(m);
  }

  async _acquire() {
    if (this.inflight < CONCURRENCY) { this.inflight++; return; }
    await new Promise((resolve) => this.queue.push(resolve));
    this.inflight++;
  }

  _release() {
    this.inflight--;
    const next = this.queue.shift();
    if (next) next();
  }

  /** Run one SFTP operation, bounded and retried once on a dead connection. */
  async _op(fn, retries) {
    let left = retries === undefined ? 1 : retries;
    for (;;) {
      if (!this.sftp) {
        this.closed = false;
        await this.connect();
      }
      await this._acquire();
      let err = null;
      let res;
      try { res = await fn(this.sftp); } catch (e) { err = e; } finally { this._release(); }
      if (!err) return res;
      if (left > 0 && this._dead(err)) { left--; this._reset(); continue; }
      throw err;
    }
  }

  /* 路径方法也挂在实例上，便于调用方（files.mjs）只拿 io 就能工作。 */
  join(base, sub) { return join(base, sub); }
  rel(root, abs) { return rel(root, abs); }
  dirname(p) { return dirname(p); }

  /** URI -> POSIX path. Refuse paths belonging to another host. */
  _path(p) {
    const s = String(p == null ? '' : p);
    if (!/^ssh:\/\//i.test(s)) return s;
    const u = parse(s);
    if (!u) return s;
    const want = String(this.opts.host || '');
    if (u.host !== want || Number(u.port) !== (Number(this.opts.port) || 22)) {
      throw new Error('remote-fs: 路径属于另一台主机: ' + s);
    }
    return u.dir;
  }

  async stat(p) {
    p = this._path(p);
    const attrs = await this._op((sftp) => new Promise((resolve, reject) => {
      sftp.stat(p, (err, st) => (err ? reject(err) : resolve(st)));
    }));
    return {
      size: attrs.size || 0,
      mtimeMs: (attrs.mtime || 0) * 1000,
      mode: attrs.mode || 0,
      isFile: () => attrs.isFile(),
      isDirectory: () => attrs.isDirectory()
    };
  }

  async readdir(dir) {
    const real = this._path(dir);
    const list = await this._op((sftp) => new Promise((resolve, reject) => {
      sftp.readdir(real, (err, rows) => (err ? reject(err) : resolve(rows)));
    }));
    return list.map((e) => ({
      name: e.filename,
      isDirectory: e.attrs.isDirectory(),
      isFile: e.attrs.isFile(),
      size: e.attrs.size || 0,
      mtimeMs: (e.attrs.mtime || 0) * 1000
    }));
  }

  async readFile(p) {
    p = this._path(p);
    return this._op((sftp) => new Promise((resolve, reject) => {
      sftp.readFile(p, (err, buf) => (err ? reject(err) : resolve(buf)));
    }));
  }

  async readText(p) {
    const buf = await this.readFile(p);
    return buf.toString('utf8');
  }

  async writeFile(p, data) {
    p = this._path(p);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    return this._op((sftp) => new Promise((resolve, reject) => {
      sftp.writeFile(p, buf, (err) => (err ? reject(err) : resolve(true)));
    }));
  }

  async mkdir(p) {
    p = this._path(p);
    return this._op((sftp) => new Promise((resolve) => {
      sftp.mkdir(p, () => resolve(false));
    }));
  }

  async mkdirp(dir) {
    const real = this._path(dir);
    const parts = String(real).split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      await this.mkdir(cur);
    }
    return dir;
  }

  /** Rename allowed to replace an existing target (posix-rename@openssh.com). */
  async rename(from, to) {
    from = this._path(from);
    to = this._path(to);
    return this._op((sftp) => new Promise((resolve, reject) => {
      const done = (err) => (err ? reject(err) : resolve(true));
      const exts = (sftp && sftp._extensions) || {};
      if (typeof sftp.ext_openssh_rename === 'function'
          && exts['posix-rename@openssh.com']) {
        return sftp.ext_openssh_rename(from, to, done);
      }
      return sftp.unlink(to, () => sftp.rename(from, to, done));
    }));
  }

  async unlink(p) {
    p = this._path(p);
    return this._op((sftp) => new Promise((resolve, reject) => {
      sftp.unlink(p, (err) => {
        if (err && /no such file/i.test(String(err.message || err))) return resolve(false);
        return err ? reject(err) : resolve(true);
      });
    }));
  }

  async exists(p) {
    try { await this.stat(p); return true; } catch { return false; }
  }

  /** Read a byte range (used to pull only the `.BTF` section out of vmlinux). */
  async readRange(p, offset, length) {
    if (!(length > 0)) return Buffer.alloc(0);
    p = this._path(p);
    return this._op(async (sftp) => {
      const handle = await new Promise((resolve, reject) => {
        sftp.open(p, 'r', (err, h) => (err ? reject(err) : resolve(h)));
      });
      try {
        const out = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const want = Math.min(length - got, READ_CHUNK);
          const n = await new Promise((resolve, reject) => {
            sftp.read(handle, out, got, want, offset + got,
              (err, bytes) => (err ? reject(err) : resolve(bytes)));
          });
          if (!n) break;
          got += n;
        }
        return got === length ? out : out.subarray(0, got);
      } finally {
        await new Promise((resolve) => sftp.close(handle, () => resolve()));
      }
    });
  }

  /* Transfers hold a slot for their whole duration: two 200 MB copies at once
     would queue the tree walk behind them for no gain. */
  async download(remotePath, localPath) {
    remotePath = this._path(remotePath);
    return this._op((sftp) => new Promise((resolve, reject) => {
      sftp.fastGet(remotePath, localPath, { concurrency: 8, chunkSize: 64 * 1024 },
        (err) => (err ? reject(err) : resolve(true)));
    }), 0);
  }

  async upload(localPath, remotePath) {
    remotePath = this._path(remotePath);
    return this._op((sftp) => new Promise((resolve, reject) => {
      sftp.fastPut(localPath, remotePath, { concurrency: 8, chunkSize: 64 * 1024 },
        (err) => (err ? reject(err) : resolve(true)));
    }), 0);
  }
}

/** One spelling per project: default port and trailing slash dropped. */
function canonical(root) {
  const u = parse(root);
  if (!u) return root;
  const port = u.port === 22 ? '' : ':' + u.port;
  return 'ssh://' + u.user + '@' + u.host + port + u.dir;
}

/** Do two roots name the same remote project? */
function sameRoot(a, b) {
  if (a === b) return true;
  if (!isRemote(a) || !isRemote(b)) return false;
  const x = parse(a);
  const y = parse(b);
  return !!(x && y && x.user === y.user && x.host === y.host
    && x.port === y.port && x.dir === y.dir);
}

module.exports = {
  RemoteFs,
  isRemote,
  parse,
  canonical,
  sameRoot,
  prefixOf,
  join,
  resolve,
  rel,
  basename,
  dirname,
  CONCURRENCY
};
