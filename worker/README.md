# arXiv relay (recommended)

arXiv doesn't let web pages read its data directly, so this tiny relay
fetches it. It reads arXiv's normal abstract pages (`arxiv.org/abs/…`), which
are cached and fast, rather than arXiv's API, which throttles requests from
Cloudflare heavily. With it set in **Settings → arXiv relay**:

- new papers are fetched from **arXiv itself**, so papers posted today work
  (INSPIRE can lag a day or more); INSPIRE still adds journal, DOI and
  citation count whenever it has the paper;
- the arXiv version number is saved, and "Check for updates" reports
  "New arXiv version: v3 (you saved v2)".

Without it, the app uses INSPIRE only (see the main README).

Cloudflare's free plan (100,000 requests/day) is far more than enough.

## Setup (about 5 minutes)

1. Make a free account at https://dash.cloudflare.com/sign-up
2. **Workers & Pages → Create → Create Worker** (start from "Hello World"),
   name it e.g. `arxiv-relay`, **Deploy**.
3. **Edit code**, replace everything with the contents of `arxiv-relay.js`,
   **Deploy**.
4. Put the worker's address (like `https://arxiv-relay.yourname.workers.dev`)
   into `js/config.js` and push, so every device uses it. (Settings → arXiv
   relay overrides it in one browser.)

The relay only answers pages listed in `ALLOWED` at the top of
`arxiv-relay.js` (your app's address and the local test address), so opening
its address directly in a browser shows "Not allowed"; that's expected.

Papers added before you set the relay have no saved version number; press
"Check for updates" once to record it. Version alerts start from then on.

## Good to know

- New papers appear at once with INSPIRE's data; arXiv's data (usually a
  second later) replaces it. If the relay doesn't answer, INSPIRE's data
  stays and the version is filled in at the next "Check for updates".
- The relay takes up to 40 papers per call (Cloudflare's free plan allows 50
  outgoing requests per call); the app sends larger lists in batches of 40
  with a 3-second pause; the relay fetches 2 pages at a time to stay gentle
  on arXiv.
- Abstract pages are cached by arXiv for up to an hour, so a version posted
  in the last hour may show up at the following check.
