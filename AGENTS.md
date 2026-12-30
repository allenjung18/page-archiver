# Working in this repo

page-archiver saves a web page as one self-contained HTML file that opens offline, and keeps the
saves in a local, searchable library. Start here, then read only the part you need:

- [README.md](README.md): what it does and every command and option, for the person using it.
- [Documentation/Architecture.md](Documentation/Architecture.md): how each step works, by symbol.
  It is long: read the section of the package you are changing (`grep -n '^## '`).
- [Documentation/Testing.md](Documentation/Testing.md): the test layers and the fixtures.
- [Documentation/Review.md](Documentation/Review.md): known problems that are still open.

## House rules

- Conventional, small commits.
- No AI attribution in commits.
- No references to any personal notes system, personal paths, or any AI-assistant workflow inside this repo.
- Tests live beside the code they prove.

## Packages

| Package | What it does | Start at (`src/`) | May import |
|---|---|---|---|
| `packages/serializer` | runs inside the page: freezes the live DOM | `index.ts` | nothing |
| `packages/core` | drives Chromium, makes the file self-contained, writes a capture | `index.ts`; `portable.ts` for the extension | serializer |
| `packages/library` | the capture folders and the search index | `index.ts` | core |
| `packages/server` | the local API; the reader UI is in `ui/src/main.tsx`, outside `src/` | `index.ts` | core, library |
| `packages/cli` | the `pa` command | `index.ts` | core, library, server |
| `packages/extension` | saves the open Chrome tab | `background.ts`, `content.ts`, `popup.ts` | `core/portable`, serializer |

- Source files import only in these directions (a test may also use core), and between packages
  only by package name (`@page-archiver/core`), never by a path into another package's `src/`.
- The reader UI imports only types from library and server: it runs in a browser.
- `eslint.config.js` holds the table (lowest package first) and these rules, and limits package
  source to 400 lines a file and 80 a function, blank lines and comments counted (tests and test kits
  are outside); each exception is listed there with its ceiling.
- What `portable.ts` exports is bundled into a service worker: no Playwright, and nothing from
  Node but `node:crypto`, which the extension's build replaces.
- `fixtures/`: test pages and their server; `test/`: end-to-end, oracle and smoke runs, and
  `killed-save/`, the process a library test kills.

## Commands

Node 22.18 or newer. Once: `npm ci`, then `npx playwright install chromium`.

| Command | What |
|---|---|
| `npm run lint && npm run typecheck && npm test && npm run build` | the check to pass before each commit |
| `npx vitest run packages/library` | the unit tests of one folder or file; no build needed |
| `npm run test:e2e` | builds, then every spec in `test/e2e/`; run it when a capture, an archive or the UI changes |
| `npx playwright test test/e2e/offline.spec.ts -g media` | one spec or fixture, after `npm run build` |
| `node packages/cli/dist/index.js help` | the built `pa` |

`npm run smoke` loads real sites and `npm run oracle` downloads another program: neither is part of the check.
When trying `pa` by hand, pass `--library <dir>`: the default is the reader's own `~/Archive/pages`.

## What must not break

Known gaps in these rules are in Review.md. Do not add a new one.

1. **Opening a captured page fetches nothing.** What a capture could not get is set aside,
   never left as a live URL (exception: item 61). An imported file keeps its own URLs (item 63).
   `ARCHIVE_CSP` covers only an archive opened through `pa serve`, not the file.
2. **Secrets are never written.** The value of a field `hidesValue` (serializer) matches stays out of
   the HTML; the pictures and the MHTML copy are made with it hidden, or left out. `importHtml` (core)
   takes such values out of a file's markup by the same rule (`holdsSecretValue`). A page whose own
   address has a user name or password is refused. README.md names what cannot be recognised.
3. **`meta.json` is the truth.** It is written last, so a folder that has one is complete.
   `library.db` is only an index: `pa reindex` rebuilds it from the folders, so nothing may live
   in it alone. Change a listed page's `meta.json` only inside the index's write transaction.
4. **No saved page's folder is deleted before its `meta.json` id is checked** against the page asked
   for. When it cannot be read or names another page, refuse and say what to do. A page missing from
   the index proves nothing. A save that failed, or found its page already listed, erases only the
   folder it made itself. A folder named `.deleted-*` is erased with no further check, so give
   that name only to a folder already checked, or one the save itself made.
5. **page-archiver's own fetches never go to the reader's network for a public page.** `refusal`
   (core) checks the URL of each one, but in the extension a redirect only once followed (item 60);
   what the browser loads for the page is not checked (item 64). The server listens on 127.0.0.1
   only, answers only its own `Host`, and a write needs its token.

## Changing something

- A bug found on a real page gets a fixture that fails without the fix (Testing.md, "Adding a fix").
- Architecture.md names symbols and their files: when you move or rename one, update it in the same commit.
- A problem you leave open goes in Review.md; delete its entry when it is fixed.
