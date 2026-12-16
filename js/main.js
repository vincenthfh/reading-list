import { parseArxivIds, absUrl, pdfUrl } from './parse.js?v=20261216143239';
import { fromInspire, fromSemanticScholar, arxivEntries, inspireExtras, checkPaper } from './sources.js?v=20261216143239';
import { loadLocal, saveLocal, loadSettings, saveSettings, merge, sameLibrary, GitHubStore } from './storage.js?v=20261216143239';

// The three lists. To add a list, add it here and a <section> in index.html.
const STATUSES = ['toread', 'reading', 'done'];
const LABEL = { toread: 'To read', reading: 'Reading', done: 'Done', archived: 'Archive' };

const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let lib = loadLocal();
let settings = loadSettings();
let gh = new GitHubStore(settings);
let onlyAlerts = false;
let showArchive = false;   // archive view instead of the board    // "N updated" filter button
let selected = null;        // id of the paper open in the side panel
const loading = new Set();  // ids being fetched right now

const papers = () => Object.values(lib.papers).filter(p => !p.deleted);

// ---------- small DOM helpers ----------
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function btn(text, onClick, title) {
  const b = el('button', '', text);
  if (title) b.title = title;
  b.onclick = e => { e.stopPropagation(); onClick(); };
  return b;
}
// One short message at the bottom of the screen, optionally with a button (e.g. Undo).
let toastTimer = null;
function message(text, isError = false, action = null) {
  const t = $('#toast');
  t.classList.toggle('error', isError);
  t.querySelector('span').textContent = text;
  typeset(t.querySelector('span'));
  const b = t.querySelector('button');
  b.hidden = !action;
  if (action) { b.textContent = action.label; b.onclick = () => { t.hidden = true; action.run(); }; }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 10000 : action ? 6000 : 4000);
}
function setStatus(text, isError = false) {
  const s = $('#sync-status');
  s.textContent = text;
  s.classList.toggle('error', isError);
}
// Render $...$ maths with KaTeX (if it loaded; otherwise the raw text stays).
function typeset(node) {
  window.renderMathInElement?.(node, {
    delimiters: [
      { left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false },
      { left: '\\(', right: '\\)', display: false }, { left: '\\[', right: '\\]', display: true },
    ],
    throwOnError: false,
  });
}

// ---------- changing the library ----------
function persist({ rerender = true } = {}) {
  saveLocal(lib);
  scheduleSync();
  if (rerender) { render(); renderDetail(); }
}
function update(id, fields) {
  lib.papers[id] = { ...lib.papers[id], ...fields, updated: Date.now() };
  persist();
}
const move = (id, status) => update(id, { status, moved: Date.now() });

// Archive = off the board but kept (with notes); restore puts it back where it was.
function archive(id) {
  const p = lib.papers[id];
  if (p.status === 'archived') return;
  update(id, { status: 'archived', prevStatus: p.status, moved: Date.now() });
  if (selected === id) closeDetail();
  message(`Archived: ${p.title}`, false, { label: 'Undo', run: () => restore(id) });
}
const restore = id => move(id, lib.papers[id].prevStatus || 'done');

function deletePaper(id) {
  const p = lib.papers[id];
  if (!confirm(`Delete “${p.title}” and its notes for good?\n(Use Archive to keep it off the board instead.)`)) return;
  lib.papers[id] = { id, deleted: true, updated: Date.now() };
  if (selected === id) closeDetail();
  persist();
}

// `titles` collects what one paste added, so the message can sum it up.
function addPaper(id, meta, titles) {
  const now = Date.now();
  lib.papers[id] = { id, ...meta, status: 'toread', notes: '', alerts: [], added: now, moved: now, updated: now };
  loading.delete(id);
  titles.push(meta.title);
  message(titles.length === 1 ? `Added: ${titles[0]}` : `Added ${titles.length} papers to To read`);
  persist();
}

async function addFromText(text) {
  const ids = parseArxivIds(text);
  if (!ids.length) { message('No arXiv link or ID found in that text.', true); return; }
  const todo = [];
  for (const t of ids) {
    const old = lib.papers[t.id];
    if (old && !old.deleted) message(`Already saved (${LABEL[old.status]}): ${old.title}`);
    else if (!loading.has(t.id)) todo.push(t);
  }
  if (!todo.length) return;
  todo.forEach(t => loading.add(t.id));
  render();

  // One arXiv request for all pasted papers; it can take a while, so meanwhile
  // INSPIRE's data (usually there in a second) puts the papers on the board.
  const arxiv = arxivEntries(todo.map(t => t.id), settings.relay).catch(e => {
    message(`arXiv didn't answer (${e.name === 'TimeoutError' ? 'too slow' : e.message}); using INSPIRE's data for now.`, true);
    return new Map();
  });
  const added = new Set(), titles = [];
  await Promise.all(todo.map(async ({ id, version }) => {
    const ins = await fromInspire(id).catch(() => null);
    if (ins && loading.has(id)) { addPaper(id, { ...ins, version }, titles); added.add(id); }
  }));

  const ax = await arxiv;
  for (const { id, version } of todo) {
    const a = ax.get(id), cur = lib.papers[id];
    if (a && added.has(id) && cur && !cur.deleted) {
      // Keep the user's status/notes and INSPIRE's journal etc.; take arXiv's text and version.
      lib.papers[id] = { ...cur, ...a, ...inspireExtras(cur), updated: Date.now() };
      persist();
    } else if (a && !added.has(id)) {
      addPaper(id, a, titles);
    } else if (!added.has(id)) {
      try { addPaper(id, { ...(await fromSemanticScholar(id)), version }, titles); }
      catch { message(`Could not find ${id} on arXiv, INSPIRE or Semantic Scholar.`, true); }
    }
    loading.delete(id);
  }
  render();
}

// Re-check papers for news; returns how many have new alerts.
async function checkPapers(list) {
  let entries = new Map();
  if (settings.relay) $('#check-updates').textContent = 'Asking arXiv (can take a minute)…';
  try { entries = await arxivEntries(list.map(p => p.id), settings.relay); }
  catch (e) { message(`arXiv relay: ${e.message}`, true); }
  let found = 0, n = 0;
  for (const p of list) {
    $('#check-updates').textContent = `Checking ${++n}/${list.length}…`;
    try {
      const { fields, changes } = await checkPaper(p, entries);
      const cur = lib.papers[p.id];
      if (!cur || cur.deleted) continue;
      const alerts = [...(cur.alerts || [])];
      for (const c of changes) if (!alerts.includes(c)) alerts.push(c);
      const next = { ...cur, ...fields, alerts };
      if (alerts.length > (cur.alerts || []).length) found++;
      if (JSON.stringify(next) !== JSON.stringify(cur)) lib.papers[p.id] = { ...next, updated: Date.now() };
    } catch (e) {
      message(`Could not check ${p.id}: ${e.message}`, true);
    }
    if (list.length > 1) await sleep(350); // stay well under INSPIRE's rate limit
  }
  $('#check-updates').textContent = 'Check for updates';
  persist();
  return found;
}

// ---------- board ----------
function authorLine(p) {
  const shown = p.authors.slice(0, 3).join(', ');
  return p.nAuthors > 3 ? `${shown} + ${p.nAuthors - 3} more` : shown;
}
const haystack = p => [p.id, p.title, p.authors.join(' '), p.abstract, p.notes, p.journal].join(' ').toLowerCase();

function card(p) {
  const c = el('div', 'card');
  c.draggable = true;
  c.dataset.id = p.id;
  if (p.id === selected) c.classList.add('selected');
  c.append(el('div', 't', p.title), el('div', 'a', authorLine(p)));

  const row = el('div', 'row');
  const badges = el('span', 'badges');
  badges.append(el('span', '', p.date.slice(0, 4)));
  if (p.alerts?.length) badges.append(el('span', 'badge-alert', 'updated'));
  if (p.notes?.trim()) badges.append(el('span', '', '✎ notes'));
  const moves = el('span', 'moves');
  const extra = el('span', 'extra');
  extra.append(
    ...(p.status === 'archived'
      ? [btn('Restore', () => restore(p.id), `Back to ${LABEL[p.prevStatus] || 'Done'}`), btn('Delete', () => deletePaper(p.id), 'Delete for good')]
      : [btn('Archive', () => archive(p.id), 'Keep it, off the board')]),
  );
  moves.append(extra);
  const i = STATUSES.indexOf(p.status);
  if (i > 0) moves.append(btn('←', () => move(p.id, STATUSES[i - 1]), `Move to ${LABEL[STATUSES[i - 1]]}`));
  if (i >= 0 && i < STATUSES.length - 1) moves.append(btn('→', () => move(p.id, STATUSES[i + 1]), `Move to ${LABEL[STATUSES[i + 1]]}`));
  row.append(badges, moves);
  c.append(row);

  c.onclick = () => openDetail(p.id);
  c.ondragstart = e => { e.dataTransfer.setData('text/x-arxiv-id', p.id); c.classList.add('dragging'); };
  c.ondragend = () => c.classList.remove('dragging');
  return c;
}

function render() {
  const terms = $('#search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const filtering = terms.length || onlyAlerts;
  const match = p => (!onlyAlerts || p.alerts?.length) && terms.every(t => haystack(p).includes(t));

  // Archive view
  const archived = papers().filter(p => p.status === 'archived').sort((a, b) => (b.moved || 0) - (a.moved || 0));
  $('#board').hidden = showArchive;
  $('#archive').hidden = !showArchive;
  $('#toggle-archive').textContent = `Archived papers (${archived.length})`;
  $('footer').hidden = showArchive;
  if (showArchive) {
    const shown = archived.filter(p => terms.every(t => haystack(p).includes(t)));
    $('#archive .count').textContent = terms.length ? `${shown.length}/${archived.length}` : archived.length;
    $('#archive .cards').replaceChildren(...shown.map(card));
    if (!shown.length) $('#archive .cards').append(el('div', 'empty', terms.length ? 'No matches' : 'Nothing archived yet'));
    typeset($('#archive'));
  }

  for (const status of STATUSES) {
    const col = $(`.column[data-status="${status}"]`);
    const all = papers().filter(p => p.status === status).sort((a, b) => (b.moved || 0) - (a.moved || 0));
    const shown = all.filter(match);
    col.querySelector('.count').textContent = filtering ? `${shown.length}/${all.length}` : all.length;
    const box = col.querySelector('.cards');
    box.replaceChildren();
    if (status === 'toread') for (const id of loading) box.append(el('div', 'card loading', `Fetching ${id}…`));
    for (const p of shown) box.append(card(p));
    if (!box.children.length) box.append(el('div', 'empty', filtering ? 'No matches' : 'Empty'));
  }
  // The "N updated" button only appears when some papers have unread news.
  const nAlerts = papers().filter(p => p.alerts?.length && p.status !== 'archived').length;
  if (!nAlerts) onlyAlerts = false;
  const b = $('#show-updated');
  b.hidden = !nAlerts;
  b.setAttribute('aria-pressed', onlyAlerts);
  b.textContent = onlyAlerts ? `Showing ${nAlerts} updated ✕` : `${nAlerts} updated`;
  typeset($('#board'));
}

for (const col of document.querySelectorAll('.column')) {
  col.ondragover = e => {
    if (!e.dataTransfer.types.includes('text/x-arxiv-id')) return;
    e.preventDefault();
    col.classList.add('drop');
  };
  col.ondragleave = e => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop'); };
  col.ondrop = e => {
    e.preventDefault();
    col.classList.remove('drop');
    const id = e.dataTransfer.getData('text/x-arxiv-id');
    if (id && lib.papers[id]?.status !== col.dataset.status) move(id, col.dataset.status);
  };
}

// ---------- side panel ----------
function openDetail(id) { selected = id; showPanel(true); renderDetail(); render(); }
function closeDetail() { selected = null; showPanel(false); render(); }
// Wide screens make room for the panel; narrower ones dim the board (click it to close).
function showPanel(open) {
  $('#detail').hidden = !open;
  $('#backdrop').hidden = !open;
  document.body.classList.toggle('panel-open', open);
}
$('#backdrop').onclick = closeDetail;

function renderDetail() {
  if (!selected) return;
  const p = lib.papers[selected];
  if (!p || p.deleted) { selected = null; $('#detail').hidden = true; return; }

  $('#d-status').value = p.status;
  $('#d-archive').textContent = p.status === 'archived' ? 'Restore to board' : 'Archive';
  $('#d-title').textContent = p.title;
  const extra = p.nAuthors - p.authors.length;
  $('#d-authors').textContent = p.authors.join(', ') + (extra > 0 ? ` and ${extra} more` : '');
  $('#d-meta').textContent = [
    `arXiv:${p.id}${p.version ? 'v' + p.version : ''}`, p.date, p.journal,
    p.citations != null ? `${p.citations} citations` : null,
  ].filter(Boolean).join(' · ');
  $('#d-pdf').href = pdfUrl(p.id);
  $('#d-abs').href = absUrl(p.id);
  $('#d-inspire').hidden = !p.inspireId;
  $('#d-inspire').href = p.inspireId ? `https://inspirehep.net/literature/${p.inspireId}` : '#';
  $('#d-abstract').textContent = p.abstract || '(no abstract available)';
  if (document.activeElement !== $('#d-notes')) $('#d-notes').value = p.notes || '';
  $('#d-alert').hidden = !p.alerts?.length;
  $('#d-alert span').textContent = (p.alerts || []).join(' · ');
  typeset($('#d-title'));
  typeset($('#d-abstract'));
}

$('#d-close').onclick = closeDetail;
$('#d-status').onchange = e => (e.target.value === 'archived' ? archive(selected) : move(selected, e.target.value));
$('#d-archive').onclick = () => (lib.papers[selected].status === 'archived' ? restore(selected) : archive(selected));
$('#d-dismiss').onclick = () => update(selected, { alerts: [] });
$('#d-notes').oninput = e => {
  const p = lib.papers[selected];
  lib.papers[selected] = { ...p, notes: e.target.value, updated: Date.now() };
  persist({ rerender: false });
};
$('#d-notes').onblur = render;
$('#d-delete').onclick = () => deletePaper(selected);
$('#d-refresh').onclick = async () => {
  const n = await checkPapers([lib.papers[selected]]);
  message(n ? 'Found changes — see the yellow note.' : 'Details refreshed, no changes.');
};

// ---------- header, adding ----------
$('#add-form').onsubmit = e => {
  e.preventDefault();
  const text = $('#add-input').value;
  $('#add-input').value = '';
  addFromText(text);
};
$('#add-input').onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#add-form').requestSubmit(); }
};
// Pasting anywhere outside a text field adds the papers.
document.addEventListener('paste', e => {
  if (e.target.closest('input, textarea, [contenteditable]')) return;
  const text = e.clipboardData.getData('text');
  if (parseArxivIds(text).length) { e.preventDefault(); addFromText(text); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#detail').hidden && !$('#settings').open) closeDetail();
});
$('#search').oninput = render;
const archBtn = $('#toggle-archive');
archBtn.onclick = () => { showArchive = !showArchive; render(); scrollTo(0, 0); };
$('#leave-archive').onclick = () => { showArchive = false; render(); };
$('#show-updated').onclick = () => { onlyAlerts = !onlyAlerts; render(); };
$('#check-updates').onclick = async () => {
  $('#check-updates').disabled = true;
  const n = await checkPapers(papers().filter(p => p.status !== 'archived'));
  $('#check-updates').disabled = false;
  message(n ? `${n} paper(s) have news — click “${n} updated” at the top to see only those.` : 'No updates found.');
};

// ---------- settings ----------
const form = $('#settings form');
const FIELDS = ['owner', 'repo', 'path', 'branch', 'token', 'relay'];
$('#sync-status').onclick = () => $('#open-settings').click();
$('#open-settings').onclick = () => {
  for (const f of FIELDS) form.elements[f].value = settings[f] || '';
  $('#settings').showModal();
};
// Enter in a field = Save (Cancel is a plain button, so it never submits).
$('#settings-cancel').onclick = () => $('#settings').close('cancel');
$('#settings').onclose = () => {
  if ($('#settings').returnValue !== 'save') return;
  for (const f of FIELDS) settings[f] = form.elements[f].value.trim();
  saveSettings(settings);
  settings = loadSettings(); // fills in defaults for emptied fields
  gh = new GitHubStore(settings);
  message('Settings saved.');
  gh.configured ? sync() : setStatus(LOCAL_ONLY, true);
};
$('#export').onclick = () => {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(lib, null, 1)], { type: 'application/json' }));
  a.download = 'library.json';
  a.click();
};
$('#import').onchange = async e => {
  try {
    const imported = JSON.parse(await e.target.files[0].text());
    lib = merge(lib, imported);
    persist();
    message(`Imported ${Object.keys(imported.papers || {}).length} papers.`);
  } catch (err) {
    message(`Import failed: ${err.message}`, true);
  }
  e.target.value = '';
};

// ---------- GitHub sync ----------
// Every save: pull the file, merge (newest change per paper wins), push.
let syncTimer = null, syncing = false;
const LOCAL_ONLY = 'Saved in this browser only';

function scheduleSync() {
  if (!gh.configured) { setStatus(LOCAL_ONLY); return; }
  setStatus('Saving…');
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 1500);
}

async function sync() {
  if (!gh.configured) return;
  if (syncing) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, 1000); return; }
  syncing = true;
  try {
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      const remote = await gh.pull();
      const merged = remote ? merge(lib, remote) : lib;
      if (!sameLibrary(merged, lib)) { lib = merged; saveLocal(lib); render(); renderDetail(); }
      done = (remote && sameLibrary(merged, remote)) || await gh.push(lib);
    }
    setStatus(done ? 'Synced with GitHub ✓' : 'Sync conflict — will retry', !done);
    if (!done) scheduleSync();
  } catch (e) {
    console.error(e);
    setStatus(`Not synced: ${e.message}`, true);
  }
  syncing = false;
}

// Pick up changes made on other devices when coming back to this tab.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && gh.configured && !syncing) sync();
});

// ---------- start ----------
render();
gh.configured ? sync() : setStatus(LOCAL_ONLY);
