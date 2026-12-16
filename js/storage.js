// Library storage: a copy in this browser (localStorage) plus, if configured,
// a JSON file in a GitHub repository that every device reads and writes.
//
// Library format (library.json):
//   { "format": 1, "papers": { "<arxiv id>": { id, title, authors, ..., status, notes, updated } } }
// A deleted paper stays as { id, deleted: true, updated } so the deletion syncs too.

import { DEFAULT_RELAY, DEFAULT_OWNER, DEFAULT_REPO } from './config.js?v=20261216143239';

const LS_LIB = 'arl.library';
const LS_CFG = 'arl.settings';

export const emptyLibrary = () => ({ format: 1, papers: {} });

export function loadLocal() {
  try { return JSON.parse(localStorage.getItem(LS_LIB)) || emptyLibrary(); }
  catch { return emptyLibrary(); }
}
export const saveLocal = lib => localStorage.setItem(LS_LIB, JSON.stringify(lib));

export function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(LS_CFG)) || {}; } catch {}
  return {
    ...s, path: s.path || 'library.json', relay: s.relay || DEFAULT_RELAY,
    owner: s.owner || DEFAULT_OWNER, repo: s.repo || DEFAULT_REPO,
  };
}
export const saveSettings = s => localStorage.setItem(LS_CFG, JSON.stringify(s));

// Combine two libraries paper by paper: the more recently changed copy wins.
export function merge(a, b) {
  const out = { format: 1, papers: { ...a.papers } };
  for (const [id, p] of Object.entries(b.papers || {})) {
    const q = out.papers[id];
    if (!q || (p.updated || 0) > (q.updated || 0)) out.papers[id] = p;
  }
  return out;
}

// Same papers with the same change times?
export function sameLibrary(a, b) {
  const ka = Object.keys(a.papers), kb = Object.keys(b.papers || {});
  return ka.length === kb.length && ka.every(id => b.papers[id]?.updated === a.papers[id].updated);
}

// UTF-8 safe base64
function toB64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const fromB64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0)));

export class GitHubStore {
  constructor({ owner, repo, path, branch, token }) {
    Object.assign(this, { owner, repo, path: path || 'library.json', branch, token });
    this.sha = null;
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
    const r = await fetch(this.fileUrl + ref, { headers: this.headers, cache: 'no-store' });
    if (r.status === 404) {
      // 404 = no library.json yet, or the token can't see the repository at all.
      const repo = await fetch(this.api('').slice(0, -1), { headers: this.headers, cache: 'no-store' });
      if (!repo.ok) throw new Error(`the token has no access to ${this.owner}/${this.repo}`);
      this.sha = null;
      return null;
    }
    if (r.status === 401) throw new Error('GitHub rejected the token: check it in ⚙︎');
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
    const j = await r.json();
    this.sha = j.sha;
    let content = j.content;
    if (!content) { // files over 1 MB: fetch the blob instead
      const b = await fetch(this.api(`git/blobs/${j.sha}`), { headers: this.headers, cache: 'no-store' });
      content = (await b.json()).content;
    }
    return JSON.parse(fromB64(content));
  }

  // Returns true on success, false if the file changed on GitHub since our last pull.
  async push(lib) {
    const body = { message: 'Update reading list', content: toB64(JSON.stringify(lib, null, 1)) };
    if (this.sha) body.sha = this.sha;
    if (this.branch) body.branch = this.branch;
    const r = await fetch(this.fileUrl, { method: 'PUT', headers: this.headers, body: JSON.stringify(body) });
    if (r.status === 409 || r.status === 422) return false;
    if (r.status === 403 || r.status === 404) throw new Error(`the token can't write to ${this.owner}/${this.repo}: check its repository access and Contents "Read and write"`);
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
    this.sha = (await r.json()).content.sha;
    return true;
  }
}
