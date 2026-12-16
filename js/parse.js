// Turn pasted text (links, IDs, one or many) into a list of {id, version}.
// Accepts arxiv.org/abs/..., arxiv.org/pdf/....pdf, arXiv:ID, bare new-style
// IDs (2401.01234v2) and old-style IDs (hep-th/9711200, math.AG/0101001).

const NEW_STYLE = /(\d{4}\.\d{4,5})(?:v(\d+))?$/;
const OLD_STYLE = /([a-z][a-z-]*)(?:\.[a-z]{2})?\/(\d{7})(?:v(\d+))?$/i;

export function parseArxivIds(text) {
  const found = new Map();
  for (let tok of text.split(/[\s,;]+/)) {
    tok = tok.replace(/[?#].*$/, '').replace(/\.pdf$/i, '').replace(/\/+$/, '');
    if (!tok) continue;
    let id, version = null, m;
    if ((m = tok.match(NEW_STYLE))) {
      id = m[1];
      version = m[2] ? +m[2] : null;
    } else if ((m = tok.match(OLD_STYLE))) {
      id = `${m[1].toLowerCase()}/${m[2]}`;
      version = m[3] ? +m[3] : null;
    } else continue;
    if (!found.has(id)) found.set(id, { id, version });
  }
  return [...found.values()];
}

export const absUrl = id => `https://arxiv.org/abs/${id}`;
export const pdfUrl = id => `https://arxiv.org/pdf/${id}`;
