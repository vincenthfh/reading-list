# arXiv relay (recommended)

arXiv doesn't let web pages read its API directly, so this tiny relay passes
requests on. With it set in **Settings → arXiv relay**:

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
4. Copy the worker's address (like `https://arxiv-relay.yourname.workers.dev`)
   into the app's **Settings → arXiv relay**, on each device.

Check it works: opening
`https://arxiv-relay.yourname.workers.dev/?id_list=hep-th/9711200`
in a browser should show XML with the paper's title.

Papers added before you set the relay have no saved version number; press
"Check for updates" once to record it. Version alerts start from then on.

## Good to know

- arXiv's API is sometimes slow (10–20 s) or briefly refuses requests (error
  429). The app then falls back to INSPIRE for that paper, so adding still
  works; at worst the version is filled in at the next update check.
- "Check for updates" asks arXiv about up to 100 papers per request, with a
  3-second pause between requests, as arXiv asks of API users.
