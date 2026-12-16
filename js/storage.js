// Library storage: a copy in this browser (IndexedDB) plus, if configured,
// a JSON file in a GitHub repository that every device reads and writes.
//
// Library format (library.json):
//   { "format": 1, "papers": { "<arxiv id>": { id, title, authors, ..., status, notes, notesUpdated, updated } } }
// `updated` is when the paper last changed; `notesUpdated` when its notes did
// (notes are merged on their own, see merge()). A deleted paper stays as
// { id, deleted: true, updated } so the deletion syncs too.

import { DEFAULT_RELAY, DEFAULT_OWNER, DEFAULT_REPO } from './config.js?v=20261216151904';

const LS_LIB = 'arl.library'; // where versions before IndexedDB kept the list
const LS_CFG = 'arl.settings';

export const emptyLibrary = () => ({ format: 1, papers: {} });

// A change time that is always later than the one it replaces, even if this
// device's clock is behind the other device's.
export const stamp = prev => Math.max(Date.now(), (prev || 0) + 1);

// ---------- copy in this browser: IndexedDB (localStorage holds only ~5 MB) ----------
let dbPromise = null;
function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const r = indexedDB.open('arxiv-reading-list', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => {
      // let another tab upgrade or clear the database; reopen on next use
      r.result.onversionchange = () => { r.result.close(); dbPromise = null; };
      resolve(r.result);
    };
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}
async function kv(mode, op) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('kv', mode);
    const req = op(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export async function loadLocal() {
  let lib = null;
  try { lib = await kv('readonly', s => s.get('library')); }
  catch (e) { console.error('IndexedDB unavailable', e); }
  const old = localStorage.getItem(LS_LIB);
  if (old) { // move an older localStorage copy over, once
    try {
      const o = JSON.parse(old);
      lib = lib ? merge(lib, o) : o;
      await saveLocal(lib);
      localStorage.removeItem(LS_LIB);
    } catch (e) { console.error(e); }
  }
  return lib || emptyLibrary();
}
export const saveLocal = lib => kv('readwrite', s => s.put(lib, 'library'));

export function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(LS_CFG)) || {}; } catch {}
  return {
    ...s, path: s.path || 'library.json', relay: s.relay || DEFAULT_RELAY,
    owner: s.owner || DEFAULT_OWNER, repo: s.repo || DEFAULT_REPO,
  };
}
export const saveSettings = s => localStorage.setItem(LS_CFG, JSON.stringify(s));

// Combine two libraries paper by paper: the more recently changed copy wins,
// except that notes come from whichever copy edited them last (so e.g. an update
// check on one device can't wipe notes written offline on the other).
export function merge(a, b) {
  const out = { format: 1, papers: { ...a.papers } };
  for (const [id, p] of Object.entries(b.papers || {})) {
    const q = out.papers[id];
    if (!q) { out.papers[id] = p; continue; }
    const win = (p.updated || 0) > (q.updated || 0) ? p : q;
    const other = win === p ? q : p;
    if (!win.deleted && !other.deleted && (other.notesUpdated || 0) > (win.notesUpdated || 0)) {
      // same result on every device: max(updated) + 1
      out.papers[id] = { ...win, notes: other.notes, notesUpdated: other.notesUpdated, updated: Math.max(p.updated || 0, q.updated || 0) + 1 };
    } else {
      out.papers[id] = win;
    }
  }
  return out;
}

// Same papers with the same change times?
export function sameLibrary(a, b) {
  const ka = Object.keys(a.papers), kb = Object.keys(b.papers || {});
  return ka.length === kb.length && ka.every(id => b.papers[id] && b.papers[id].updated === a.papers[id].updated);
}

// UTF-8 safe base64
function toB64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const fromB64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0)));

const timeout = () => AbortSignal.timeout(20000); // never wait forever on GitHub

// Turn a failed GitHub answer into a readable error.
function githubError(r, owner, repo, writing) {
  if (r.status === 401) return new Error('GitHub rejected the token: check it in ⚙︎');
  if ((r.status === 403 || r.status === 429) && (r.headers.get('retry-after') || r.headers.get('x-ratelimit-remaining') === '0'))
    return new Error('GitHub asks to slow down; will retry later');
  if (writing && (r.status === 403 || r.status === 404))
    return new Error(`the token can't write to ${owner}/${repo}: check its repository access and Contents "Read and write"`);
  return new Error(`GitHub answered ${r.status}`);
}

export class GitHubStore {
  constructor({ owner, repo, path, branch, token }) {
    Object.assign(this, { owner, repo, path: path || 'library.json', branch, token });
    this.sha = null;
    this.etag = null;   // with `cached`: lets an unchanged file come back as a cheap 304
    this.cached = null;
  }
  get configured() { return !!(this.owner && this.repo && this.token); }

  api(p) { return `https://api.github.com/repos/${this.owner}/${this.repo}/${p}`; }
  get fileUrl() { return this.api('contents/' + this.path.split('/').map(encodeURIComponent).join('/')); }
  get headers() {
    return { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  }

  // Returns the library stored on GitHub, or null if the file doesn't exist yet.
  async pull() {
    const ref = this.branch ? `?ref=${encodeURIComponent(this.branch)}` : '';
    const headers = { ...this.headers };
    if (this.etag && this.cached) headers['If-None-Match'] = this.etag;
    const r = await fetch(this.fileUrl + ref, { headers, cache: 'no-store', signal: timeout() });
    if (r.status === 304) return structuredClone(this.cached);
    if (r.status === 404) {
      // 404 = no library.json yet, or the token can't see the repository at all.
      const repo = await fetch(this.api('').slice(0, -1), { headers: this.headers, cache: 'no-store', signal: timeout() });
      if (!repo.ok) throw new Error(`the token has no access to ${this.owner}/${this.repo}`);
      this.sha = this.cached = this.etag = null;
      return null;
    }
    if (!r.ok) throw githubError(r, this.owner, this.repo, false);
    const j = await r.json();
    let content = j.content;
    if (!content) { // files over 1 MB: fetch the blob instead
      const b = await fetch(this.api(`git/blobs/${j.sha}`), { headers: this.headers, cache: 'no-store', signal: timeout() });
      if (!b.ok) throw githubError(b, this.owner, this.repo, false);
      content = (await b.json()).content;
    }
    const lib = JSON.parse(fromB64(content)); // a broken file throws here, before anything is overwritten
    this.sha = j.sha;
    this.etag = r.headers.get('ETag');
    this.cached = structuredClone(lib);
    return lib;
  }

  // Returns true on success, false if the file changed on GitHub since our last pull.
  async push(lib) {
    const body = { message: 'Update reading list', content: toB64(JSON.stringify(lib, null, 1)) };
    if (this.sha) body.sha = this.sha;
    if (this.branch) body.branch = this.branch;
    const r = await fetch(this.fileUrl, { method: 'PUT', headers: this.headers, body: JSON.stringify(body), signal: timeout() });
    if (r.status === 409 || r.status === 422) return false;
    if (!r.ok) throw githubError(r, this.owner, this.repo, true);
    this.sha = (await r.json()).content.sha;
    this.etag = null; // next pull fetches the file again (its ETag isn't known yet)
    this.cached = null;
    return true;
  }
}
