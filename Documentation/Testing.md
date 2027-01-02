# Testing

Four layers, from fast and offline to slow and live. Only the first two run by default; the
oracle and the smoke run are opt-in, because one runs a third-party program and the other loads
real pages from the network. Each statement names the file or symbol it rests on.

| Command | What | Network |
|---|---|---|
| `npm test` | unit tests (vitest) | none |
| `npm run test:e2e` | the end-to-end specs (Playwright, `test/e2e/`) over the local fixture server | loopback only |
| `npm run oracle` | every fixture captured by page-archiver and by SingleFile, compared (`test/oracle/`) | loopback, plus `npx` fetching the pinned SingleFile once |
| `npm run smoke` | the real-site smoke list (`test/smoke/`) | the pages in `test/smoke-urls.txt` |

`npm run test:e2e`, `oracle` and `smoke` build first (`package.json` scripts): the e2e specs run
the built `pa`, the built serializer bundle and the built extension. They need Chromium:
`npx playwright install chromium`.

## Unit tests (`npm test`)

`vitest.config.ts`: every `*.test.ts` beside its code in `packages/*/src/` and
`packages/server/ui/src/`, in `fixtures/` and in `test/`. The workspace packages resolve to their sources (`resolve.alias`), so no build is
needed first. DOM tests run in happy-dom with stylesheet, script and frame loading switched off
(`environmentOptions.happyDOM.settings`), so a unit test cannot reach the network.

Tests that pin a case a reader could get wrong: a password or file input typed `PASSWORD`
(`hardening.test.ts`); two page ids sharing a prefix, which `get` and `remove` refuse
(`library.test.ts`); the reader UI's CSP written out byte for byte and `startServer` on a port in
use (`api.test.ts`); the extension's `ANSWER_TIMEOUT_MS` abort and `credentials: "omit"`
(`server.test.ts`); a malformed UTF-8 sequence (`bytes.test.ts`); the singular warning in the popup
(`popup.test.ts`); the 12-character page id's rejection of the biased bytes (`meta.test.ts`, the
random source fed by hand); a finish event the network tracker never saw start (`settle.test.ts`);
the id a child frame's element is given, and that it is given before the parent is read
(`frames.test.ts`); a page busy for just under the limit each time, which is not cut off
(`answers.test.ts`); the icon, TrueType, OpenType and AVIF signatures (`datauri.test.ts`). The `ONCLICK`
cases of `sanitize.test.ts` cannot fail on their own: parse5 lower-cases attribute names first.
`startServer` is tested on ports below 60000, above it and on any free one (`PORT_CASES`,
`api.test.ts`), because the server library answers `127.1:<port>` itself on some ports and leaves it
to the app's own `Host` check on the others.

The library's tests are split by what they exercise (`packages/library/src/`): `library.test.ts`
(the folder, tags, opening a library that must exist), `search.test.ts` (search, text without spaces, and facets),
`reindex.test.ts` (reindex, the count of folders a build left out, the index file, another process's write lock), `rebuild.test.ts` (what others
do while an index is built, and a rebuild that is cut short), `other-version.test.ts` (an index that another version of `pa` rebuilt while it was open), `newer-index.test.ts` (one that a newer version replaces halfway through a change, and the advice then given), `versions.test.ts`
(versions, save, `importHtml`), `deletes.test.ts` (remove, also over a broken or replaced index),
`killed-delete.test.ts` (deletes that were cut off), `marks-left.test.ts` (saves whose marks cannot be erased), `way-out.test.ts` (the repair a refused delete or
a skipped folder names), `marks.test.ts` (saves and deletes that were cut off, and their marks),
`listed-after-cut-off.test.ts` (the tags and version of a page listed after its save was cut off),
`erased.test.ts` (what a delete leaves in the bytes of the index),
`saves.test.ts` (a save that cannot be written, and one page saved twice), `refused-copy.test.ts` (what
a save refused as a copy says and leaves), `damaged-while-settling.test.ts` (an index that is damaged or
moved while a cut-off change is settled), `open-path.test.ts` (a listed folder that holds another page),
`canonical-url.test.ts` (a login in `canonicalUrl`), `nested-login.test.ts` (a page whose `url` has a login in an address inside it; the rule itself is tested in core),
`untitled.test.ts` (such a page without a title),
`linked-folders.test.ts` (a delete, and the settling of a cut-off delete or save, in a library whose folders are links; another disk is played by a rename that fails), `link-lost-midway.test.ts` (a disk that goes away or comes back in the middle of a save, a settle or a delete, and marks that lead to no folder), `save-link-lost.test.ts` (a new save whose linked year leads nowhere, before, during and after it is written, and an earlier delete settled while its page is away or gone),
`unreached.test.ts` (an index built while a linked folder leads to a disk that is away)
and `db.test.ts`. What
they share is in `library.testkit.ts` and `saving.testkit.ts`, which the package build leaves out.

`in-use.test.ts` (`packages/server/src/`) holds the index's write lock from a second connection while
the server is asked to write and to read. `App.test.ts` (`packages/server/ui/src/`) runs the whole
reader UI in happy-dom with answers it holds back: what is typed during a re-capture, and what a tab
says after a restart.

`killed-save.test.ts` (`packages/library/src/`) kills real saves and tag changes. It starts `test/killed-save/child.ts`, a
process of its own that imports a page through `openLibrary`, or changes the tags of one, and stops itself before or after a named
write, move or erase on the disk (`Stop`), sends it SIGKILL there, checks what is on the disk, and opens
the library again.

## The fixture server (`fixtures/server.ts`)

Two origins on `HOST` (`127.0.0.1`): the pages on `DEFAULT_PAGES_PORT` (47310) and the assets
on `DEFAULT_ASSETS_PORT` (47311), so every fixture loads cross-origin resources the way real
pages do. `PAGES_PORT` / `ASSETS_PORT` override both (`test/e2e/env.ts`) when another checkout
holds the defaults. `playwright.config.ts` starts it as the `webServer` and never reuses a
running one (`reuseExistingServer: false`), so a server from another checkout cannot serve its
fixtures here. `npm run fixtures` starts it by hand.

One page per hard case of a capture, in `fixtures/pages/`: adopted sheets, an `attributionsrc`
attribution request (`attribution-src`), canvas, a cookie wall, CSS-in-JS, stylesheets written as `data:` URLs and one that does not parse
(`data-sheets`), form state, a secret field the page's own style or script tries to show in
the screenshot or the PDF (`secret-field`), nested same- and cross-origin iframes, `srcdoc` frames nested past
the depth cap (`deep-frames`; the one past it is set aside, not inlined, as its markup is what the
page had before its scripts ran, not what it showed), an `@import` chain, an `@import` written with CSS escapes
(`escaped-import`), elements named like the document's own properties on a page with its own `Document` (`named-elements`), `url()` and `image-set()` names written with CSS escapes (`escaped-url`), `url()`s
and `image-set()` strings in the shapes only the CSS tokenizer reads (left open at the end of a
`<style>` or a `style` attribute, a backslash-newline in a string, a comment before the `)`, a
no-break or ideographic space in an unquoted one; `css-tokenizer-edges`), a custom property's
string that `var()` brings into an `image-set()` (a `style` attribute, a `<style>`, `:root`, a
relative one in a linked sheet, one that answers 404 live and is set aside, and the strings that
must be kept as written: a `content` value, a font name, the page's own file name, an image used
only on `:hover`, the address of a picture shown as its caption; `var-image-set`), a string a substitution brings into an `image-set()` (a `var()`
fallback in a `<style>` and a `style` attribute, nested too, an `if()` branch, an `@function`'s
result and argument (in an `image-set()` and in a call whose result holds one), an `@property`'s `initial-value` behind an escaped at-rule or descriptor name
or in a sheet postcss cannot parse, an SVG `mask`'s `image-set()` image, in the attribute and
in a `<set>`, and a PNG its server declares as `text/html` or `application/json`, which the fixture
server's `?type=` query sets; `substitution-image-set`), lazy images,
external references (`<object>`, `<embed>` and SVG `<use>` of a sprite file, in
`fixtures/pages/sprites/`), SVG effects and paints from another file, an SVG `cursor` image and
`image-set()` strings (`svg-effects`), SVG `<set>` and `<animate>` elements that write a URL
attribute (`smil-urls`), link hints (fetch hints and touch icons), video and audio, a news article, a plain article,
shadow DOM, a single-page app, `srcset`, resources the site answers with an error
(`unfetched`), a hidden lazy image at another loopback name than the page's own host, which the
capture must refuse to fetch (`private-host`, written with the fixture server's
`{{ASSETS_LOCALHOST}}`), web fonts. `fixtures/import/` holds SingleFile saves for
`pa import`. The binary assets are generated (`fixtures/make-images.ts`), or made as their
`README.md` says (`fixtures/assets/media/README.md`).

## End-to-end specs (`npm run test:e2e`)

All in Chromium at `VIEWPORT` (1280x900, scale 1), `retries: 0` (`playwright.config.ts`).

- **`offline.spec.ts`, the central test.** For each entry of `FIXTURES` (and a test that every
  page in `fixtures/pages/` has one): screenshot the live page (`screenshotLive`, `live.ts`),
  capture it with core's `capture`, and assert: the capture's warnings are exactly the expected
  ones; nothing was fetched after the fact (`stats.fetched`, unless the entry says otherwise);
  no `<script>` and no `on*=` attribute survive; `verifyStamp` holds; the warnings in
  `meta.json` and in the stamp agree; the entry's own `check`. Then the archive is opened offline
  and must make **zero requests**, raise **zero CSP violations**, and differ from the live
  screenshot by at most `MAX_DIFF` (1%) of pixels (`diffScreenshots`, `compare.ts`, pixelmatch).
  An entry with `withoutCsp` is opened a second time with no CSP, as a file opened from disk is,
  and must still make zero requests. `LIVE_BROKEN` (`live.ts`) names the images a fixture is
  built not to load; any other broken image on the live page fails it.
- **`secret-pictures.spec.ts`**: the screenshot, the PDF and the video stills of pages with secret fields, and of pages
  that stop answering or change while the picture is made.
- **`page-requests.spec.ts`**: a resource of another site is fetched with the browser's user agent and
  no cookie, not even one that site set a redirect earlier, and not at all once the capture is over.
- **`nesting.spec.ts`**: a page deeper than a browser nests one is saved without a reader copy, with a warning, and one of
  more than 2,000 levels is refused in plain words.
- **`mhtml.spec.ts`**: the MHTML copy, which holds no value of a secret field, as `archive.html` does not, and is left out when it
  would hold a page of the library server.
- **`openOffline` (`offline.ts`), the offline assertion** shared by every layer: the archive is
  served at `ARCHIVE_URL` (a `.localhost` host, so a secure context, as a file opened from disk
  is) in an offline context, a route aborts every
  request but the document, the document carries `ARCHIVE_CSP`, and every
  `securitypolicyviolation` event is collected. Before its full-page screenshot it waits for
  fonts and decodes every image, so an image the archive has is never photographed blank.
- **`reparsed-script.spec.ts`**: markup that turns into a script when it is parsed again, in a captured
  page, an imported file and a frame of each, opened from disk: no script runs, and a captured page
  does not fetch a picture that appears that way. A page whose markup
  never settles is refused and leaves no folder.
- **`same-look.spec.ts`**: a captured page opened from disk with script off gives the same screenshot
  as the live page: open popovers and modal dialogs, boxes scrolled from the right or the bottom,
  and a `<pre>` or `<textarea>` that starts with a blank line.
- **`font-entries.spec.ts`**: which forms of a font's `src` entry Chromium tries and which it passes over, the table
  (`font-entries.ts`) that the unit test of `pruneFontSrc` uses too.
- **`archive-offline.spec.ts`**: a captured page opened from disk with no CSP asks the network for nothing,
  whatever a picture's `Content-Type` says, whatever a `<picture>` in a sprite names, and whichever
  tree the target of an SVG animation is in.
- **`offline-harness.spec.ts`** proves that harness can see what the offline spec asserts is
  absent: a network request, a CSP violation, a script, and a request Chromium makes only from a
  secure context.
- **`cli.spec.ts`**: `pa save <url> -o <file>` writes the archive; the exit codes (2 for an unknown
  command, an unknown id or a usage error, 1 for a search with no hit, a missing import file, an
  unloadable page or `pa serve` on a port in use, 0 for `pa help`); `pa serve` and `pa open` with no
  browser opener installed; `pa serve` with a save running: finished before it stops on SIGINT, SIGTERM and
  SIGHUP, cut off by a second signal, or cut off after 10 seconds and counted in the output; `pa reindex` with a killed save and an older copy put back by hand; a save
  refused when the page ends on the server or on a URL with a password; `pa import` refusing a file
  saved from such a URL, and a URL in place of a file; `pa list` and `pa open` given a URL do not print it;
  a command that has to build the index says on stderr what it left out, and its `--json` stays JSON.
- **`cli-output.spec.ts`**: what `pa` prints: no control character from a page's title, site, text or
  tags, or in a warning or an error, and `--json` as it was; a filtered `pa list` with no match and an empty
  library; `pa open --reader` with no reader copy and `pa reindex` that skips a folder exit 1; `pa open` refuses a page listed under another page's folder; `pa serve`
  ends when the library cannot be listed; `pa save` refuses the page of a server on any port.
- **`extras.spec.ts`**: `pa save -d <dir>` writes the archive, the reader copy, MHTML, PNG, PDF
  and a `meta.json` valid against `META_SCHEMA`; the reader and MHTML copies open offline; the PNG
  is as tall as the live page, and `printPdf` keeps a page's backgrounds (read from the PDF's
  drawing operators); what `meta.json` says of a page with no title and no article that redirected to
  another host, or left for `about:blank`.
- **`reader-layout.spec.ts`**: the reader copy does not scroll sideways at a phone width (long URLs
  and words, wide tables, iframes and embeds), puts the quote bar on the reading side, and keeps small
  SVG icons icon-sized while larger drawings fill the column.
- **`overwrite.spec.ts`**: a page that now answers 404 does not replace its earlier save with `-o` or
  `-d`, nor does one that moves to or from an error while it is read; `-d` into a library, or over files that are not a capture, and `-o` onto a page's file or the index, exit 1 and change nothing;
  so does `-o` onto a file that becomes a page's while the page is saved.
- **`capture-truth.spec.ts`**: a page that reloads or moves on before or during its copies loses them, with a
  warning each, and one that only changes its address keeps them; an image whose response breaks off is
  fetched again or set aside with a warning; a page that scrolls smoothly is read at its top.
- **`looping.spec.ts`**: a page whose script loops for ever, at six moments of a capture, ends it with
  one plain error, no folder and no open page; one that only loads too slowly keeps its load error; one that starts to loop as its picture is made loses only
  the picture.
- **`library.spec.ts`**: every capture fixture saved with `pa save` and the SingleFile saves
  brought in with `pa import`, then search, a rebuilt index, versions, tags and `pa open`. Every
  command names its library and `PA_LIBRARY` points there too, so no test reaches
  `~/Archive/pages`. Four `pa save` of one URL at once each save one version, 1 to 4 (one
  failure of this is unexplained: Review.md, item 55); two captures given the same millisecond
  are both saved, and importing either file again is refused.
- **The reader UI**, `pa serve` over a test library (the shared helpers are in `reader.ts`), always
  `--no-open` with `PA_NO_OPEN=1`: `reader-ui.spec.ts` (search, filters, Original/Reader, versions, days
  in three time zones, links in a saved copy, the archive route's CSP header byte for byte, and a planted
  script that must not run), `reader-actions.spec.ts` (tags, delete, re-capture, and re-capture of a page
  that now answers 500 or cannot be reached, against a loopback page the test controls) and
  `reader-errors.spec.ts` (late and failed replies, and pages that are gone),
  `reader-refused-copy.spec.ts` (the message in place of a copy the server refuses).
- **`extension.spec.ts`**: the built extension in a throwaway profile (`extension.ts`): the
  popup saves a fixture into a test library through `pa serve`, and with no server the download
  fallback's `archive.html` passes the offline assertion; a page whose text only the tab holds
  (`sessionStorage`) is saved with that text, so the extension's own capture, not the server's
  fetch, is what is archived; a page whose elements are named like properties the save reads is saved,
  its frames included; a file the page fetched under one `#fragment` is inlined where it is named
  with another; a save cut off by stopping the service worker is reported on the badge and in the
  popup; a page whose URL holds a password and one of the library server are
  neither saved nor downloaded.
- **`badge.spec.ts`**: with no popup open, a closed tab's news reaches the badge, and a page that
  changes its own address without loading loses its old mark.

Run one spec: `npx playwright test test/e2e/offline.spec.ts -g media` after `npm run build`.

## The oracle (`npm run oracle`)

`test/oracle/oracle.spec.ts` captures every fixture with page-archiver and with SingleFile
(`SINGLEFILE`, a pinned `single-file-cli`, run through `npx` as a separate program and never
imported), puts both through `openOffline`, and compares sizes and pixel diffs. SingleFile's
result is recorded, never asserted. `setup.ts` clears the rows; `table.ts` writes
`test-results/oracle.md` (`playwright.oracle.config.ts`).

## The real-site smoke run (`npm run smoke`)

`test/smoke-urls.txt` lists real pages, one per line:

```
label | url | text the archive must contain | miss: <reason>
```

`parseSmokeList` (`test/smoke/list.ts`) rejects a malformed line, a label outside `[\w.-]`, a
repeated label and a URL that is not http(s). For each page, `test/smoke/smoke.spec.ts` captures
it once (with the reader copy and a PNG, `capture` with `extras`), opens the archive with
`openOffline`, and fails on:

- any request the archive made;
- any CSP violation, exactly as in the offline assertion. A resource the site would not give (an
  HTTP error, a cap) is set aside by the capture, with a warning ending `; set aside`, so it is
  never a violation;
- the archive failing to open at all;
- the expected text missing from `document.title` plus the body's text, compared ignoring case
  and runs of white space (`normalizeText`): this tells a saved page from a bot wall or an error
  page.

The live-versus-offline pixel diff is reported, never asserted: real pages move. A line with
`miss: <reason>` marks a page known not to save cleanly; its test is expected to fail
(`test.fail`), so Playwright reports it when it starts passing. A site that refuses headless
capture is recorded that way, never worked around.

After the run, `test/smoke/table.ts` writes `test-results/smoke.md`: one row per page (result,
size, diff, warnings, problems) and each page's warnings. Each test writes a
provisional failing row before it starts, so a page whose test throws or runs out of time is
still in the table. Captures stay in
`test-results/smoke/<test>/capture/` until the next run. `playwright.smoke.config.ts` reuses the
main config without the fixture server, two workers.

The list in the repository is ten public pages chosen to cover the common shapes (a news
article, a docs page, a GitHub README, a blog with web fonts and video, a recipe page with lazy
images and many ads, Wikipedia, MDN, Medium, Substack, a product page). Replace them with the
pages you care about.

## Adding a fix

A bug found on a real page gets a fixture in `fixtures/pages/` that reproduces it offline, and an
entry in `FIXTURES` (`offline.spec.ts`) that fails without the fix. The smoke run finds bugs; the
fixture keeps them fixed. A problem left open goes in [Review.md](Review.md).
