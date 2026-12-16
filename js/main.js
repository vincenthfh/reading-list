import { parseArxivIds, absUrl, pdfUrl } from './parse.js?v=20261216151528';
import { fromInspire, fromInspireMany, fromSemanticScholar, arxivEntries, inspireExtras, checkPaper } from './sources.js?v=20261216151528';
import { loadLocal, saveLocal, loadSettings, saveSettings, merge, sameLibrary, emptyLibrary, stamp, GitHubStore } from './storage.js?v=20261216151528';

// The three lists. To add a list, add it here and a <section> in index.html.
const STATUSES = ['toread', 'reading', 'done'];
const LABEL = { toread: 'To read', reading: 'Reading', done: 'Done', archived: 'Archive' };

const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let lib = emptyLibrary();   // filled from this browser's copy at start-up (see the end)
let settings = loadSettings();
let gh = new GitHubStore(settings);
let onlyAlerts = false;
let showArchive = false;   // archive view instead of the board
let selected = null;        // id of the paper open in the side panel
const picked = new Set();   // ids ticked with the card checkboxes (batch actions)
let anchor = null;          // last ticked card, for Shift-click ranges
const shownOrder = {};      // list -> ids in the order shown (set by render)
let dragIds = [];           // cards being dragged
const undoStack = [];       // undo steps, newest last (toast button / Cmd-Z)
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
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 10000 : action ? 8000 : 4000);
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
// Other tabs of this app in the same browser pick up changes from each other.
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('arxiv-reading-list') : null;
if (tabs) tabs.onmessage = async () => {
  const merged = merge(lib, await loadLocal());
  if (!sameLibrary(merged, lib)) { lib = merged; render(); renderDetail(); }
};
let saveWarned = false;
function saveHere() {
  saveLocal(lib).then(() => tabs?.postMessage('saved'), e => {
    console.error(e);
    if (saveWarned) return;
    saveWarned = true;
    message(`Couldn't save in this browser (${e.message || e}). ${gh.configured ? 'GitHub sync goes on.' : 'Set up GitHub sync (⚙︎) to keep your list safe.'}`, true);
  });
}
function persist({ rerender = true } = {}) {
  scheduleSync();
  saveHere();
  if (rerender) { render(); renderDetail(); }
}
function update(id, fields) {
  lib.papers[id] = { ...lib.papers[id], ...fields, updated: stamp(lib.papers[id]?.updated) };
  persist();
}
// ---------- actions on one or many papers; each one can be undone ----------
// `fn` returns the new version of a paper; `say(n, title)` the message text.
function change(ids, fn, say) {
  ids = ids.filter(id => lib.papers[id] && !lib.papers[id].deleted);
  if (!ids.length) return;
  const before = ids.map(id => lib.papers[id]);
  const now = Date.now();
  for (const id of ids) lib.papers[id] = { ...fn(lib.papers[id], now), updated: stamp(lib.papers[id].updated) };
  for (const id of ids) picked.delete(id);
  // Close the side panel if its paper was deleted, archived or restored (it left this view).
  const was = before.find(p => p.id === selected), now_ = lib.papers[selected];
  if (was && (now_.deleted || (now_.status === 'archived') !== (was.status === 'archived'))) closeDetail();
  const step = () => {
    const i = undoStack.indexOf(step);
    if (i < 0) return; // already undone
    undoStack.splice(i, 1);
    for (const p of before) {
      const cur = lib.papers[p.id];
      // Put back only what the action changed (list or deletion); notes and
      // details edited since then stay as they are.
      const back = !cur || cur.deleted ? { ...p } : { ...cur, status: p.status, prevStatus: p.prevStatus, moved: p.moved };
      lib.papers[p.id] = { ...back, updated: stamp(cur?.updated) };
    }
    persist();
    message('Undone');
  };
  undoStack.push(step);
  if (undoStack.length > 30) undoStack.shift();
  persist();
  message(say(ids.length, before[0].title), false, { label: 'Undo', run: step });
}
const one = (n, title, verb, where = '') => (n === 1 ? `${verb}${where}: ${title}` : `${verb} ${n} papers${where}`);

function moveTo(ids, status) {
  ids = ids.filter(id => lib.papers[id]?.status !== status);
  change(ids, (p, now) => ({ ...p, status, moved: now }), (n, t) => one(n, t, 'Moved', ` to ${LABEL[status]}`));
}
// Archive = off the board but kept (with notes); restore puts it back where it was.
function archiveMany(ids) {
  ids = ids.filter(id => lib.papers[id]?.status !== 'archived');
  change(ids, (p, now) => ({ ...p, status: 'archived', prevStatus: p.status, moved: now }), (n, t) => one(n, t, 'Archived'));
}
function restoreMany(ids) {
  change(ids, (p, now) => ({ ...p, status: p.prevStatus || 'done', moved: now }), (n, t) => one(n, t, 'Restored'));
}
function deleteMany(ids) {
  change(ids, p => ({ id: p.id, deleted: true }), (n, t) => one(n, t, 'Deleted'));
}
// The one place with a confirmation: emptying papers out of the archive.
function deletePermanently(ids) {
  if (ids.length && confirm(ids.length === 1 ? `Delete “${lib.papers[ids[0]].title}” and its notes permanently?` : `Delete ${ids.length} papers and their notes permanently?`)) deleteMany(ids);
}
const move = (id, status) => moveTo([id], status);

// ---------- selection (card checkboxes) ----------
function togglePick(id) {
  picked.has(id) ? picked.delete(id) : picked.add(id);
  anchor = id;
  render();
}
function pickRange(id) {
  const status = lib.papers[id].status, order = shownOrder[status] || [];
  if (!anchor || lib.papers[anchor]?.status !== status) return togglePick(id);
  const [a, b] = [order.indexOf(anchor), order.indexOf(id)].sort((x, y) => x - y);
  for (const x of order.slice(a, b + 1)) picked.add(x);
  render();
}
function clearPicks() { picked.clear(); render(); }
// What keyboard shortcuts act on: the selection, else the focused card.
const targets = id => (picked.size ? [...picked] : id ? [id] : []);

// `titles` collects what one paste added, so the message can sum it up.
function addPaper(id, meta, titles) {
  const now = Date.now();
  lib.papers[id] = { id, ...meta, status: 'toread', notes: '', alerts: [], added: now, moved: now, updated: stamp(lib.papers[id]?.updated) };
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
      lib.papers[id] = { ...cur, ...a, ...inspireExtras(cur), updated: stamp(cur.updated) };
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
  $('#check-updates').textContent = 'Asking INSPIRE…';
  let inspire = new Map();
  try { inspire = await fromInspireMany(list.map(p => p.id)); }
  catch (e) { message(`INSPIRE: ${e.message}`, true); }
  let found = 0;
  for (const p of list) {
    try {
      const { fields, changes } = checkPaper(p, entries, inspire);
      const cur = lib.papers[p.id];
      if (!cur || cur.deleted) continue;
      const alerts = [...(cur.alerts || [])];
      for (const c of changes) if (!alerts.includes(c)) alerts.push(c);
      const next = { ...cur, ...fields, alerts };
      if (alerts.length > (cur.alerts || []).length) found++;
      if (JSON.stringify(next) !== JSON.stringify(cur)) lib.papers[p.id] = { ...next, updated: stamp(cur.updated) };
    } catch (e) {
      message(`Could not check ${p.id}: ${e.message}`, true);
    }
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
  c.tabIndex = 0;
  c.dataset.id = p.id;
  if (p.id === selected) c.classList.add('selected');
  if (picked.has(p.id)) c.classList.add('picked');
  const box = el('input', 'sel');
  box.type = 'checkbox';
  box.checked = picked.has(p.id);
  box.title = 'Select (Shift-click: range)';
  box.setAttribute('aria-label', `Select ${p.title}`);
  box.onclick = e => { e.stopPropagation(); e.shiftKey ? pickRange(p.id) : togglePick(p.id); };
  c.append(box, el('div', 't', p.title), el('div', 'a', authorLine(p)));

  const row = el('div', 'row');
  const badges = el('span', 'badges');
  badges.append(el('span', '', p.date.slice(0, 4)));
  if (p.alerts?.length) badges.append(el('span', 'badge-alert', 'updated'));
  if (p.notes?.trim()) badges.append(el('span', '', '✎ notes'));
  const moves = el('span', 'moves');
  const i = STATUSES.indexOf(p.status);
  if (i > 0) moves.append(btn('←', () => move(p.id, STATUSES[i - 1]), `Move to ${LABEL[STATUSES[i - 1]]}`));
  if (i >= 0 && i < STATUSES.length - 1) moves.append(btn('→', () => move(p.id, STATUSES[i + 1]), `Move to ${LABEL[STATUSES[i + 1]]}`));
  row.append(badges, moves);
  c.append(row);

  // Phones: press and hold a card for a menu (Open, Select, Move, Archive, Delete).
  let holdTimer = null, held = false, start = null;
  c.addEventListener('touchstart', e => {
    held = false;
    start = [e.touches[0].clientX, e.touches[0].clientY];
    holdTimer = setTimeout(() => { held = true; navigator.vibrate?.(10); openMenu(p.id); }, 500);
  }, { passive: true });
  c.addEventListener('touchmove', e => {
    if (Math.hypot(e.touches[0].clientX - start[0], e.touches[0].clientY - start[1]) > 10) clearTimeout(holdTimer);
  }, { passive: true });
  c.addEventListener('touchend', e => { clearTimeout(holdTimer); if (held) e.preventDefault(); });
  c.addEventListener('contextmenu', e => { if (matchMedia('(hover: none)').matches) e.preventDefault(); });

  c.onclick = e => {
    if (held) { held = false; return; }
    if (e.metaKey || e.ctrlKey) return togglePick(p.id);
    if (picked.size && matchMedia('(hover: none)').matches) return togglePick(p.id); // touch: tap = select while selecting
    if (e.shiftKey && picked.size) return pickRange(p.id);
    openDetail(p.id);
  };
  // Dragging a ticked card drags all ticked cards.
  c.ondragstart = e => {
    dragIds = picked.has(p.id) ? [...picked] : [p.id];
    e.dataTransfer.setData('text/x-arxiv-id', p.id);
    e.dataTransfer.effectAllowed = 'move';
    if (dragIds.length > 1) { // a small stack with the count follows the pointer
      const g = $('#drag-ghost');
      g.querySelector('.t').textContent = p.title;
      typeset(g.querySelector('.t'));
      g.querySelector('.n').textContent = `${dragIds.length} papers`;
      // one card edge behind for each extra paper (up to 3), so 2 papers look like 2
      const layers = Math.min(dragIds.length - 1, 3);
      g.querySelector('.g-card').style.boxShadow = Array.from({ length: layers }, (_, k) => {
        const d = 6 * (k + 1);
        return `${d}px ${d}px 0 -1px var(--panel), ${d}px ${d}px 0 0 var(--muted)`;
      }).join(', ');
      e.dataTransfer.setDragImage(g, 20, 20);
    }
    const n = dragIds.length > 1 ? ` ${dragIds.length} papers` : '';
    setTimeout(() => { // changing the page during dragstart can cancel the drag
      for (const id of dragIds) document.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.classList.add('dragging');
      $('#drop-archive').textContent = (showArchive ? 'Restore' : 'Archive') + n;
      $('#drop-delete').textContent = (showArchive ? 'Delete permanently' : 'Delete') + n;
      document.body.classList.add('dragging-cards');
    }, 0);
  };
  c.ondragend = () => {
    document.querySelectorAll('.card.dragging').forEach(x => x.classList.remove('dragging'));
    document.body.classList.remove('dragging-cards');
    dragIds = [];
  };
  return c;
}

function render() {
  const focusId = document.activeElement?.closest?.('.card[data-id]')?.dataset.id;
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
    shownOrder.archived = shown.map(p => p.id);
    $('#archive .cards').replaceChildren(...shown.map(card));
    if (!shown.length) $('#archive .cards').append(el('div', 'empty', terms.length ? 'No matches' : 'The archive is empty'));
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
    shownOrder[status] = shown.map(p => p.id);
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

  // Selection: keep only cards shown in the current view, then the action bar.
  const visible = new Set(showArchive ? shownOrder.archived : STATUSES.flatMap(s => shownOrder[s] || []));
  for (const id of picked) if (!visible.has(id)) picked.delete(id);
  document.body.classList.toggle('selecting', picked.size > 0);
  $('#actionbar').hidden = !picked.size;
  $('#ab-count .n').textContent = picked.size;
  $('#ab-board').hidden = showArchive;
  $('#ab-restore').hidden = !showArchive;
  $('#ab-delete').textContent = showArchive ? 'Delete permanently' : 'Delete';
  $('#ab-move').value = '';

  typeset($('#board'));
  if (focusId) document.querySelector(`.card[data-id="${CSS.escape(focusId)}"]`)?.focus({ preventScroll: true });
}

for (const col of document.querySelectorAll('.column')) {
  col.ondragover = e => {
    if (!dragIds.length) return;
    e.preventDefault();
    col.classList.add('drop');
  };
  col.ondragleave = e => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop'); };
  col.ondrop = e => {
    e.preventDefault();
    col.classList.remove('drop');
    moveTo(dragIds, col.dataset.status);
  };
  // "Select all" next to each list name (shown while something is selected)
  const all = btn('Select all', () => { for (const id of shownOrder[col.dataset.status] || []) picked.add(id); render(); });
  all.className = 'link selall';
  col.querySelector('h2').append(all);
}
{
  const all = btn('Select all', () => { for (const id of shownOrder.archived || []) picked.add(id); render(); });
  all.className = 'link selall';
  $('#archive h2').append(all);
}

// Drop zones at the bottom while dragging
for (const [zone, act] of [['#drop-archive', ids => (showArchive ? restoreMany(ids) : archiveMany(ids))],
                           ['#drop-delete', ids => (showArchive ? deletePermanently(ids) : deleteMany(ids))]]) {
  const z = $(zone);
  z.ondragover = e => { if (dragIds.length) { e.preventDefault(); z.classList.add('over'); } };
  z.ondragleave = () => z.classList.remove('over');
  z.ondrop = e => { e.preventDefault(); z.classList.remove('over'); act([...dragIds]); };
}

// Action bar for selected cards
for (const b of document.querySelectorAll('#ab-board [data-move]')) b.onclick = () => moveTo([...picked], b.dataset.move);
$('#ab-move').onchange = e => e.target.value && moveTo([...picked], e.target.value);
$('#ab-archive').onclick = () => archiveMany([...picked]);
$('#ab-restore').onclick = () => restoreMany([...picked]);
$('#ab-delete').onclick = () => (showArchive ? deletePermanently([...picked]) : deleteMany([...picked]));
$('#ab-clear').onclick = clearPicks;

// ---------- side panel ----------
function openDetail(id) { selected = id; showPanel(true); renderDetail(); render(); }
function closeDetail() { flushNotes(); selected = null; showPanel(false); render(); }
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
$('#d-status').onchange = e => (e.target.value === 'archived' ? archiveMany([selected]) : move(selected, e.target.value));
$('#d-archive').onclick = () => (lib.papers[selected].status === 'archived' ? restoreMany([selected]) : archiveMany([selected]));
$('#d-dismiss').onclick = () => update(selected, { alerts: [] });
// Notes: kept in memory while typing, saved after a short pause or on leaving the box.
let notesTimer = null;
function flushNotes() {
  if (!notesTimer) return;
  clearTimeout(notesTimer);
  notesTimer = null;
  persist({ rerender: false });
}
$('#d-notes').oninput = e => {
  const p = lib.papers[selected];
  lib.papers[selected] = { ...p, notes: e.target.value, notesUpdated: stamp(p.notesUpdated), updated: stamp(p.updated) };
  clearTimeout(notesTimer);
  notesTimer = setTimeout(flushNotes, 800);
};
$('#d-notes').onblur = () => { flushNotes(); render(); };
$('#d-delete').onclick = () => (lib.papers[selected].status === 'archived' ? deletePermanently([selected]) : deleteMany([selected]));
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
// Clicking an empty spot (not a card, button, field or bar) clears the selection.
document.addEventListener('click', e => {
  if (picked.size && !e.target.closest('.card, button, input, textarea, select, a, label, #actionbar, #menu, #detail, #toast, dialog')) clearPicks();
});

// ---------- long-press menu (phones) ----------
// Acts on the selection if the pressed card is part of it, otherwise on that card.
let menuIds = [];
function openMenu(id) {
  menuIds = picked.has(id) && picked.size > 1 ? [...picked] : [id];
  const p = lib.papers[id], archived = p.status === 'archived';
  $('#menu .m-title').textContent = menuIds.length > 1 ? `${menuIds.length} selected papers` : p.title;
  typeset($('#menu .m-title'));
  $('#m-open').hidden = menuIds.length > 1;
  $('#m-select').textContent = picked.has(id) ? 'Unselect' : 'Select';
  $('#m-moves').hidden = archived;
  for (const b of document.querySelectorAll('#m-moves [data-move]')) b.disabled = menuIds.every(x => lib.papers[x].status === b.dataset.move);
  $('#m-archive').textContent = archived ? 'Restore' : 'Archive';
  $('#m-delete').textContent = archived ? 'Delete permanently' : 'Delete';
  $('#menu').hidden = false;
  $('#menu').dataset.id = id;
}
const closeMenu = () => { $('#menu').hidden = true; };
$('#menu').onclick = e => { if (e.target.id === 'menu') closeMenu(); };
$('#m-cancel').onclick = closeMenu;
$('#m-open').onclick = () => { closeMenu(); openDetail($('#menu').dataset.id); };
$('#m-select').onclick = () => { closeMenu(); togglePick($('#menu').dataset.id); };
for (const b of document.querySelectorAll('#m-moves [data-move]')) b.onclick = () => { closeMenu(); moveTo(menuIds, b.dataset.move); };
$('#m-archive').onclick = () => { closeMenu(); lib.papers[menuIds[0]].status === 'archived' ? restoreMany(menuIds) : archiveMany(menuIds); };
$('#m-delete').onclick = () => { closeMenu(); lib.papers[menuIds[0]].status === 'archived' ? deletePermanently(menuIds) : deleteMany(menuIds); };

// Keyboard: Esc closes the panel / clears the selection; Cmd-Z undoes. On a focused card
// (or the selection): Space select, Enter open, e archive, Delete/Backspace delete, 1-3 move.
document.addEventListener('keydown', e => {
  if ($('#settings').open) return;
  if (e.key === 'Escape') {
    if (!$('#menu').hidden) closeMenu();
    else if (!$('#detail').hidden) closeDetail();
    else if (picked.size) clearPicks();
    return;
  }
  if (e.target.closest?.('input:not(.sel), textarea, select')) return; // typing
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    if (undoStack.length) { e.preventDefault(); undoStack.at(-1)(); }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const focusId = document.activeElement?.closest?.('.card[data-id]')?.dataset.id;
  const ids = targets(focusId);
  if (!ids.length) return;
  // after the focused card leaves its column, focus its neighbour so you can carry on
  const cur = focusId && document.querySelector(`.card[data-id="${CSS.escape(focusId)}"]`);
  const next = cur && (cur.nextElementSibling?.dataset?.id || cur.previousElementSibling?.dataset?.id);
  const col = cur?.closest('[data-status]')?.dataset.status;
  setTimeout(() => {
    const stillThere = document.querySelector(`[data-status="${col}"] .card[data-id="${CSS.escape(focusId)}"]`);
    if (next && !stillThere) document.querySelector(`.card[data-id="${CSS.escape(next)}"]`)?.focus({ preventScroll: true });
  }, 0);
  if (e.key === ' ' && focusId) { e.preventDefault(); togglePick(focusId); }
  else if (e.key === 'Enter' && focusId) { e.preventDefault(); openDetail(focusId); }
  else if (e.key === 'e') showArchive ? restoreMany(ids) : archiveMany(ids);
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); showArchive ? deletePermanently(ids) : deleteMany(ids); }
  else if (['1', '2', '3'].includes(e.key) && !showArchive) moveTo(ids, STATUSES[+e.key - 1]);
});
$('#search').oninput = render;
const archBtn = $('#toggle-archive');
archBtn.onclick = () => { showArchive = !showArchive; picked.clear(); render(); scrollTo(0, 0); };
$('#leave-archive').onclick = () => { showArchive = false; picked.clear(); render(); };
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
  syncTimer = setTimeout(sync, 5000); // several quick edits become one commit
}

async function sync() {
  syncTimer = null;
  if (!gh.configured) return;
  if (syncing) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, 1000); return; }
  syncing = true;
  try {
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      const remote = await gh.pull();
      const merged = remote ? merge(lib, remote) : lib;
      if (!sameLibrary(merged, lib)) { lib = merged; saveHere(); render(); renderDetail(); }
      done = (remote && sameLibrary(merged, remote)) || await gh.push(lib);
    }
    setStatus(done ? 'Synced with GitHub ✓' : 'Sync conflict — will retry', !done);
    if (!done) scheduleSync();
  } catch (e) {
    console.error(e);
    setStatus(`Not synced: ${e.message}`, true);
    // network trouble or GitHub asking to slow down: try again in a minute
    if (e.name === 'TypeError' || e.name === 'TimeoutError' || /slow down/.test(e.message)) {
      clearTimeout(syncTimer);
      syncTimer = setTimeout(sync, 60000);
    }
  }
  syncing = false;
}

// Coming back to the tab: pick up changes from other devices. Leaving it:
// save notes and send pending changes now rather than in 5 s.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushNotes();
    if (gh.configured && syncTimer) { clearTimeout(syncTimer); syncTimer = null; sync(); }
  } else if (gh.configured && !syncing) sync();
});
window.addEventListener('online', () => { if (gh.configured) sync(); });

// ---------- start ----------
render();
lib = merge(lib, await loadLocal()); // anything added in the first moments is kept
render();
gh.configured ? sync() : setStatus(LOCAL_ONLY);
