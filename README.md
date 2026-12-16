# arXiv Reading List

A reading list for arXiv papers in three columns: **To read → Reading → Done**.
Paste arXiv links or IDs; title, authors, abstract, journal and citation count
are fetched from arXiv (through a small free relay, see below) and
INSPIRE. Click a paper for the abstract (maths rendered),
your notes, and links to the PDF, arXiv and INSPIRE.

Plain HTML/CSS/JavaScript: no build step, no frameworks, no paid services.

## Using it

- **Add papers:** paste into the box at the top of **To read** and press Enter. Accepted:
  `arxiv.org/abs/…`, `arxiv.org/pdf/…`, `arXiv:2401.01234`, `2401.01234v2`,
  `hep-th/9711200`. Several at once is fine. Duplicates are skipped.
  With the arXiv relay set up, papers posted today work right away. Without it,
  the app uses INSPIRE (which can lag a day or more) and then Semantic Scholar.
- **Move papers:** drag between columns, use the ← → buttons, or the menu at
  the top of the side panel.
- **Archive / delete:** drag cards onto the **Archive** / **Delete** areas that
  appear at the bottom while dragging, use the side panel, the selection bar
  or the keyboard. On a phone, press and hold a card for a menu (Open, Select,
  Move to, Archive, Delete). Every move, archive and delete shows a message
  with **Undo**; ⌘Z undoes step by step. Archived papers keep their notes; the
  **Archived papers (N)** link at the bottom of the page shows them, with
  **Restore** and **Delete permanently** (the only action that asks first).
  Archived papers are skipped by "Check for updates".
- **Selecting several papers:** tick the small box at a card's top-left (it
  shows on hover), ⌘-click a card, or Shift-click to select a range in a
  column; **Select all** appears next to each list name. A bar at the bottom
  then offers Move to / Archive / Delete. Dragging a selected card drags all
  selected ones. Esc or a click on an empty spot clears the selection. On a phone, once one paper is
  ticked, tapping other cards adds them to the selection.
- **Keyboard** (on a focused card, or on the selection): Space select,
  Enter open, `e` archive, Delete/Backspace delete, `1` `2` `3` move to
  To read / Reading / Done, ⌘Z undo.
- **Search:** matches title, authors, abstract, notes, journal and arXiv ID.
- **Check for updates:** re-checks every paper. Changed papers get a yellow
  *updated* badge, and an **N updated** button appears at the top to show only
  those; **Dismiss** in the side panel clears a paper's note.
  With the relay: "New arXiv version: v3" and "Published: <journal>". Without it:
  journal publication, and title/abstract changes on INSPIRE as a hint of a new version.
- **Backup:** Settings → *Download library.json* / *Import JSON*.

## One-time setup

### 1. Put the app on GitHub Pages

1. On github.com, create a new **public** repository, e.g. `reading-list`
   (free GitHub Pages sites must be public; the app contains none of your data).
2. Upload the contents of this folder to it (or `git push`).
3. Repository **Settings → Pages → Build and deployment**: Source *Deploy from
   a branch*, Branch `main`, folder `/ (root)`, **Save**.
4. After a minute the app is at `https://<your-user>.github.io/reading-list/`.
   Bookmark it (on iPhone/iPad: Share → *Add to Home Screen*).

### 2. Set up the arXiv relay

Done: the relay runs at `https://arxiv-relay.woshihfh.workers.dev` and its
address is built into the app (`js/config.js`). To set up a new one, follow
`worker/README.md`.

### 3. Make a private repository for your list

1. Create a second repository, **private**, e.g. `reading-list-data`. Tick
   *Add a README* so it isn't empty.
2. Make an access token that can only touch that repository:
   github.com → your avatar → **Settings → Developer settings → Personal access
   tokens → Fine-grained tokens → Generate new token**.
   - Expiration: up to you (when it expires, make a new one and paste it in Settings).
   - Repository access: **Only select repositories** → `reading-list-data`.
   - Permissions → Repository permissions → **Contents: Read and write**.
   - Generate, and copy the token.
3. Open the app → **⚙︎ Settings** and paste the token (Owner and Repository
   are already filled in from `js/config.js`). Press **Save** or Enter.
   The status in the header should say *Synced with GitHub ✓*.

The app creates `library.json` in that repository and updates it after every
change (each save is a commit, so you also get a full history for free).

### On another computer / phone

Open the app's address and enter the same settings (same token or a new one).
The token is stored only in that browser.

Papers you add before entering settings stay in that browser and are merged
into the GitHub copy the first time it syncs.

## How syncing works

Every change is saved in the browser immediately, then ~1.5 s later the app
downloads `library.json` from GitHub, merges it with the local copy (for each
paper, the most recently changed version wins) and uploads the result. It also
pulls when you come back to the tab. If you're offline, changes wait in the
browser and go up at the next sync. Deleted papers are kept as small
"deleted" markers so deletions sync too.

## Changing the app later

| File | What's in it |
|---|---|
| `index.html` | page layout: header, the three columns, side panel, settings dialog |
| `style.css` | all styling (colours at the top; dark mode follows the system) |
| `js/main.js` | behaviour: lists (`STATUSES`), cards, side panel, search, update check, sync |
| `js/sources.js` | fetching metadata from INSPIRE / arXiv relay / Semantic Scholar |
| `js/parse.js` | recognising arXiv links and IDs in pasted text |
| `js/storage.js` | browser storage, GitHub file read/write, merging |
| `vendor/katex/` | KaTeX 0.16.11 (maths rendering), a copy so no outside script runs on the page |
| `worker/` | the arXiv relay (Cloudflare Worker) and its setup |

Try changes locally before pushing:

```bash
python3 -m http.server 8765 --directory arxiv-reading-list
```

then open http://localhost:8765. (Opening `index.html` directly as a file
doesn't work; browsers need a server for JavaScript modules.) Locally the
list is kept separately from the one on GitHub Pages until you enter the same
settings there.

Before pushing, run `tools/bump-version.sh`: it stamps the file links with a
new version so browsers load the new code rather than an old saved copy.
Pushing to the `reading-list` repository updates the live site within a
minute or two (browsers may keep the old page for up to 10 minutes).

## Outside services used (all free, no account except GitHub)

- **arXiv** — paper metadata and versions (abstract pages, through your relay).
- **INSPIRE** (inspirehep.net) — journal, DOI, citations; main source if there's no relay.
- **Semantic Scholar** — last-resort fallback.
- **GitHub** — hosting the page and storing your list.
- **Cloudflare** — runs the arXiv relay (free plan).

## Storage and sync details

- This browser keeps its copy in IndexedDB (room for thousands of papers);
  settings and the token stay in localStorage. Other open tabs of the app
  pick up changes from each other.
- Changes go to GitHub about 5 s after the last edit (several quick edits
  become one commit), and right away when you leave the tab. Unchanged files
  aren't downloaded again (GitHub answers "not modified").
- Each paper carries a change time; when two devices edited the same paper,
  the later change wins, except notes, which are merged on their own time.
  Change times always move forward, so a device with a wrong clock can't
  override newer edits.
- Undo only reverses what the action changed (list, archive, deletion);
  notes written since are kept.
- **Safari**: it deletes a site's stored data (including the token) if you
  don't open the site for 7 days. Your list is safe on GitHub; just enter the
  token again. On iPhone, "Add to Home Screen" avoids this.
