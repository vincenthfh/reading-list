// Where paper metadata comes from.
//   - arXiv API through your own relay, if one is set in Settings (see
//     worker/README.md): main source, always current, has version numbers.
//   - INSPIRE: journal, DOI, citations; the main source when there's no relay.
//   - Semantic Scholar: last resort; often rate-limited.
// Every source returns the same shape: see `paperFields` below.

const sleep = ms => new Promise(r => setTimeout(r, ms));
const MAX_AUTHORS = 30; // big collaborations: keep the first 30 + the total count

const INSPIRE_FIELDS = [
  'titles', 'authors.full_name', 'abstracts', 'preprint_date',
  'publication_info', 'citation_count', 'control_number', 'dois', 'arxiv_eprints',
].join(',');

const timeout = () => AbortSignal.timeout(20000); // never wait forever on a service

function paperFields({ title, authors, abstract, date, journal = null, doi = null,
                       citations = null, inspireId = null, version = null, source }) {
  return {
    title: (title || '(untitled)').trim(),
    authors: authors.slice(0, MAX_AUTHORS),
    nAuthors: authors.length,
    abstract: (abstract || '').trim(),
    date: date || '',
    journal, doi, citations, inspireId, version, source,
  };
}

// "Witten, Edward" -> "Edward Witten"
const flipName = n => (n.includes(',') ? n.split(',').slice(1).join(',').trim() + ' ' + n.split(',')[0].trim() : n);

function journalString(pubs) {
  const p = (pubs || []).find(x => x.journal_title);
  if (!p) return null;
  const page = p.artid || p.page_start || '';
  return [p.journal_title, p.journal_volume, p.year ? `(${p.year})` : '', page].filter(Boolean).join(' ');
}

async function inspireSearch(ids) {
  const q = ids.map(id => 'arxiv:' + id).join(' or ');
  const url = `https://inspirehep.net/api/literature?size=${ids.length}&fields=${INSPIRE_FIELDS}&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { signal: timeout() });
  if (!r.ok) throw new Error(`INSPIRE answered ${r.status}`);
  return (await r.json()).hits.hits.map(h => h.metadata);
}

export async function fromInspire(id) {
  const m = (await inspireSearch([id]))[0];
  return m ? inspireFields(m) : null;
}

// Many papers at once (Map id -> fields): 25 per request, one request per second.
export async function fromInspireMany(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 25) {
    if (i) await sleep(1000);
    for (const m of await inspireSearch(ids.slice(i, i + 25)))
      for (const e of m.arxiv_eprints || []) out.set(e.value, inspireFields(m));
  }
  return out;
}

function inspireFields(m) {
  const abs = (m.abstracts || []).find(a => a.source === 'arXiv') || (m.abstracts || [])[0];
  return paperFields({
    title: m.titles?.[0]?.title,
    authors: (m.authors || []).map(a => flipName(a.full_name || '')),
    abstract: abs?.value,
    date: m.preprint_date || '',
    journal: journalString(m.publication_info),
    doi: m.dois?.[0]?.value || null,
    citations: m.citation_count ?? null,
    inspireId: m.control_number,
    source: 'INSPIRE',
  });
}

// ---------- arXiv, through your relay (see worker/README.md) ----------


function parseEntry(entry) {
  const m = (entry.querySelector('id')?.textContent.trim() || '').match(/\/abs\/(.+?)(?:v(\d+))?$/);
  if (!m) return null; // arXiv's "error" entries have no /abs/ id
  const txt = sel => entry.querySelector(sel)?.textContent.replace(/\s+/g, ' ').trim() || '';
  return {
    id: m[1],
    fields: paperFields({
      title: txt('title'),
      authors: [...entry.querySelectorAll('author > name')].map(n => n.textContent.trim()),
      abstract: txt('summary'),
      date: txt('published').slice(0, 10),
      version: m[2] ? +m[2] : null,
      source: 'arXiv',
    }),
  };
}

// Map id -> metadata for many papers at once (the relay takes up to 40 per
// call; a short pause between calls keeps the load on arXiv low).
export async function arxivEntries(ids, relay) {
  const out = new Map();
  if (!relay || !ids.length) return out;
  for (let i = 0; i < ids.length; i += 40) {
    if (i) await sleep(3000);
    const chunk = ids.slice(i, i + 40);
    const url = `${relay.replace(/\/+$/, '')}/?max_results=${chunk.length}&id_list=${chunk.join(',')}`;
    // If arXiv says "busy" (429/503), wait 5 s and try once more.
    let r = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (r.status === 429 || r.status === 503) {
      await sleep(5000);
      r = await fetch(url, { signal: AbortSignal.timeout(90000) });
    }
    if (!r.ok) throw new Error(`arXiv relay answered ${r.status}`);
    const xml = new DOMParser().parseFromString(await r.text(), 'application/xml');
    for (const e of xml.querySelectorAll('entry')) {
      const p = parseEntry(e);
      if (p) out.set(p.id, p.fields);
    }
  }
  return out;
}

// ---------- Semantic Scholar ----------

export async function fromSemanticScholar(id) {
  const r = await fetch(`https://api.semanticscholar.org/graph/v1/paper/arXiv:${id}?fields=title,authors,abstract,publicationDate,citationCount`, { signal: timeout() });
  if (!r.ok) throw new Error(`Semantic Scholar answered ${r.status}`);
  const j = await r.json();
  return paperFields({
    title: j.title,
    authors: (j.authors || []).map(a => a.name),
    abstract: j.abstract,
    date: j.publicationDate || '',
    citations: j.citationCount ?? null,
    source: 'Semantic Scholar',
  });
}

// ---------- combining sources ----------

// What INSPIRE adds on top of arXiv's data.
export const inspireExtras = p => ({ journal: p.journal, doi: p.doi, citations: p.citations, inspireId: p.inspireId });

// Adding papers (see addPapers in main.js): INSPIRE first so the paper shows up
// at once, then arXiv's data (current title/abstract, version) replaces INSPIRE's
// when it arrives; Semantic Scholar only if neither knows the paper.

// Re-fetch a saved paper and describe what changed since it was saved.
// `entries` is the Map from arxivEntries (empty without a relay), `inspire` the
// Map from fromInspireMany. Returns { fields: fresh metadata to store,
// changes: [human-readable strings] }.
export function checkPaper(p, entries, inspire) {
  const changes = [];
  const fresh = {};
  const ax = entries.get(p.id);
  const ins = inspire.get(p.id) || null;

  if (ax) {
    if (ax.version && p.version && ax.version > p.version) changes.push(`New arXiv version: v${ax.version} (you saved v${p.version})`);
    Object.assign(fresh, ax);
  } else if (ins) {
    // No relay: INSPIRE's copy of the abstract is the best hint of a new version.
    if (p.source === 'INSPIRE') {
      if (norm(ins.title) !== norm(p.title)) changes.push('Title changed');
      if (ins.abstract && norm(ins.abstract) !== norm(p.abstract)) changes.push('Abstract changed (often means a new arXiv version)');
    }
    Object.assign(fresh, ins);
  }
  if (ins) {
    if (ins.journal && ins.journal !== p.journal) changes.push(`Published: ${ins.journal}`);
    Object.assign(fresh, inspireExtras(ins));
  }

  const fields = {};
  for (const [k, val] of Object.entries(fresh)) if (val != null && val !== '') fields[k] = val;
  return { fields, changes };
}

const norm = s => (s || '').replace(/\s+/g, ' ').trim();
