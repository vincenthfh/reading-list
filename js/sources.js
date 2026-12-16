// Where paper metadata comes from.
//   - arXiv API through your own relay, if one is set in Settings (see
//     worker/README.md): main source, always current, has version numbers.
//   - INSPIRE: journal, DOI, citations; the main source when there's no relay.
//   - Semantic Scholar: last resort; often rate-limited.
// Every source returns the same shape: see `paperFields` below.

const MAX_AUTHORS = 30; // big collaborations: keep the first 30 + the total count

const INSPIRE_FIELDS = [
  'titles', 'authors.full_name', 'abstracts', 'preprint_date',
  'publication_info', 'citation_count', 'control_number', 'dois',
].join(',');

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

export async function fromInspire(id) {
  const url = `https://inspirehep.net/api/literature?size=1&fields=${INSPIRE_FIELDS}&q=${encodeURIComponent('arxiv:' + id)}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`INSPIRE answered ${r.status}`);
  const hit = (await r.json()).hits.hits[0];
  if (!hit) return null;
  const m = hit.metadata;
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

const sleep = ms => new Promise(r => setTimeout(r, ms));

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

// Map id -> metadata for many papers at once. arXiv asks for at most one
// API call every 3 seconds, hence batches of 100 with a pause in between.
export async function arxivEntries(ids, relay) {
  const out = new Map();
  if (!relay || !ids.length) return out;
  for (let i = 0; i < ids.length; i += 100) {
    if (i) await sleep(3000);
    const chunk = ids.slice(i, i + 100);
    // arXiv's API can be slow; give up after 40 s (INSPIRE still answers).
    const r = await fetch(`${relay.replace(/\/+$/, '')}/?max_results=${chunk.length}&id_list=${chunk.join(',')}`,
                          { signal: AbortSignal.timeout(40000) });
    if (!r.ok) throw new Error(`arXiv relay answered ${r.status}`);
    const xml = new DOMParser().parseFromString(await r.text(), 'application/xml');
    for (const e of xml.querySelectorAll('entry')) {
      const p = parseEntry(e);
      if (p) out.set(p.id, p.fields);
    }
  }
  return out;
}

export const fromArxivRelay = async (id, relay) => (await arxivEntries([id], relay)).get(id) || null;

// ---------- Semantic Scholar ----------

export async function fromSemanticScholar(id) {
  const r = await fetch(`https://api.semanticscholar.org/graph/v1/paper/arXiv:${id}?fields=title,authors,abstract,publicationDate,citationCount`);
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
const inspireExtras = ins => ({ journal: ins.journal, doi: ins.doi, citations: ins.citations, inspireId: ins.inspireId });

// Fetch a new paper.
//   With a relay: arXiv (always up to date, has versions) + INSPIRE extras if INSPIRE has it.
//   Without:      INSPIRE.
//   Last resort:  Semantic Scholar.
export async function fetchPaper(id, relay) {
  const errors = [];
  const attempt = async (name, f) => {
    try {
      const p = await f();
      if (!p) errors.push(`not found on ${name}`);
      return p;
    } catch (e) {
      errors.push(e instanceof TypeError || e.name === 'TimeoutError' ? `${name} unreachable or busy` : e.message);
      return null;
    }
  };
  const [ax, ins] = await Promise.all([
    relay ? attempt('arXiv', () => fromArxivRelay(id, relay)) : null,
    attempt('INSPIRE', () => fromInspire(id)),
  ]);
  if (ax) return ins ? { ...ax, ...inspireExtras(ins) } : ax;
  if (ins) return ins;
  const s2 = await attempt('Semantic Scholar', () => fromSemanticScholar(id));
  if (s2) return s2;
  throw new Error(errors.join('; '));
}

// Re-fetch a saved paper and describe what changed since it was saved.
// `entries` is the Map from arxivEntries (empty without a relay).
// Returns { fields: fresh metadata to store, changes: [human-readable strings] }.
export async function checkPaper(p, entries) {
  const changes = [];
  const fresh = {};
  const ax = entries.get(p.id);
  const ins = await fromInspire(p.id).catch(() => null);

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
