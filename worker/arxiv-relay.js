// Cloudflare Worker: arXiv relay for the reading list.
//
// Request:  https://<worker>/?id_list=2401.01234,hep-th/9711200
// Answer:   an Atom feed shaped like arXiv's API (one <entry> per paper),
//           with the header that lets a web page read it.
//
// arXiv's API (export.arxiv.org) throttles requests coming from Cloudflare
// heavily, so this reads the normal abstract pages (arxiv.org/abs/<id>)
// instead: they are cached and fast, and carry title, authors, abstract,
// date and the version list.

const MAX_IDS = 40; // Cloudflare's free plan allows 50 outgoing requests per call
const AT_ONCE = 2;  // pages fetched in parallel: gentle on arXiv

// Only these pages may use the relay (add yours if the app moves).
const ALLOWED = ['https://vincenthfh.github.io', 'http://localhost:8765'];

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin');
    if (!ALLOWED.includes(origin)) return new Response('Not allowed', { status: 403 });
    const ids = (new URL(request.url).searchParams.get('id_list') || '')
      .split(',').map(s => s.trim()).filter(s => /^[\w.\/-]+$/.test(s)).slice(0, MAX_IDS);
    const entries = [];
    for (let i = 0; i < ids.length; i += AT_ONCE) {
      entries.push(...await Promise.all(ids.slice(i, i + AT_ONCE).map(entryFor)));
    }
    const feed = '<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n'
      + entries.filter(Boolean).join('\n') + '\n</feed>\n';
    return new Response(feed, {
      headers: {
        'Content-Type': 'application/atom+xml; charset=utf-8',
        'Access-Control-Allow-Origin': origin,
        Vary: 'Origin',
      },
    });
  },
};

async function entryFor(id) {
  try {
    const r = await fetch(`https://arxiv.org/abs/${id}`, { headers: { 'User-Agent': 'reading-list-relay (personal use)' } });
    if (!r.ok) return null;
    const html = await r.text();
    const meta = name => [...html.matchAll(new RegExp(`<meta name="${name}" content="([^"]*)"`, 'g'))].map(m => decode(m[1]).trim());
    const title = meta('citation_title')[0];
    if (!title) return null;
    const version = Math.max(1, ...[...html.matchAll(/\[v(\d+)\]/g)].map(m => +m[1]));
    const date = (meta('citation_date')[0] || '').replace(/\//g, '-');
    // "Maldacena, Juan M." -> "Juan M. Maldacena"
    const authors = meta('citation_author').map(n => n.includes(',') ? n.split(',').slice(1).join(',').trim() + ' ' + n.split(',')[0].trim() : n);
    return `<entry><id>http://arxiv.org/abs/${id}v${version}</id><published>${date}T00:00:00Z</published>`
      + `<title>${esc(title)}</title><summary>${esc(meta('citation_abstract')[0] || '')}</summary>`
      + authors.map(a => `<author><name>${esc(a)}</name></author>`).join('') + '</entry>';
  } catch {
    return null;
  }
}

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
  });
}
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
