// Cloudflare Worker: passes requests on to the arXiv API and adds the header
// that lets a web page read the answer. Only forwards to export.arxiv.org/api/query.
export default {
  async fetch(request) {
    const query = new URL(request.url).search;
    const r = await fetch('https://export.arxiv.org/api/query' + query);
    return new Response(r.body, {
      status: r.status,
      headers: { 'Content-Type': 'application/atom+xml; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
    });
  },
};
