# Architecture

How page-archiver turns a live page into one self-contained HTML file, and what keeps that
file, its folder and the library around it honest. Every statement names the symbol that
implements it (`symbol`, in `path`); when this file and the code disagree, the code is right
and this file is the bug.

## The idea

A page is captured **as rendered**, not as served: it is loaded in a real Chromium, allowed to
run and scrolled, and then its live DOM is frozen. Every resource the frozen DOM uses is taken
from the bytes the browser itself received while the page loaded, inlined as a `data:` URI or
a `<style>`, and every script is removed. What is left needs nothing but the file to render.

Two programs make archives the same way:

- **`pa save`** (Node): `capture` in `packages/core/src/capture.ts` drives Chromium through
  Playwright.
- **The Chrome extension**: `saveTab` in `packages/extension/src/save.ts` captures the tab the
  reader is looking at, signed in as they are.

Both inject the same serializer bundle into every frame and both build the archive with the
same `assemble` (`packages/core/src/assemble.ts`), which imports nothing from Node or Playwright
at run time so the extension's service worker can bundle it (`packages/core/src/portable.ts`). Core is marked free of side effects (`sideEffects` in its `package.json`), so the popup, which takes only `listedUrl`, carries no parser.

## Packages

| Package | Runs in | What it holds |
|---|---|---|
| `packages/serializer` | the page | `snapshot()`: the live DOM frozen into an inert clone plus a manifest of resource URLs; bundled to one IIFE, global `PageArchiverSerializer` (`packages/serializer/build.mjs`) |
| `packages/core` | Node (and, through `portable.ts`, the extension) | `capture`, `assemble`, inlining, sanitizing, stamping, the extras, `meta.json`, `importHtml` |
| `packages/library` | Node | the capture folders and `library.db`: `openLibrary` (`library.ts`) |
| `packages/cli` | Node | `pa` (`index.ts`; argument parsing in `args.ts`; page text made safe to print by `printable` and `printableLines`, `packages/core/src/printable.ts`) |
| `packages/server` | Node | the local API and the reader UI: `startServer` (`index.ts`), `createApp` (`api.ts`), `archiveResponse` (`serve-archive.ts`), the React UI in `ui/` |
| `packages/extension` | Chrome (MV3) | service worker `background.ts`, content script `content.ts`, popup `popup.ts` |

## A capture, step by step (`capture`, `packages/core/src/capture.ts`)

`capture` opens the browser (step 1) and calls one function per stage: `openAndSettle` (steps 2
to 4), `takeSnapshot` (5), `buildArchive` (6 and 7), `makeExtras` (8) and `describePage`
(`describe.ts`), which fills in `meta.json`'s fields. Then it writes the files (9).

Steps 2 to 7 run inside `whileAnswering` (`answers.ts`), which asks the page for an answer again
`ASK_AGAIN_MS` (1 s) after each one. When a script keeps the page from answering for
`PAGE_DEADLINE_MS` (60 s) at a stretch, the capture fails with `STOPPED`, writes nothing and closes the
browser; a page that is only slow answers in between, so it is not cut off. A frame in the page's own process stops the
page too. A page that does not load in time fails with `STOPPED` too when it also gives no answer within
`FRAME_DEADLINE_MS`. The extras (8) have limits of their own and cost only the copy.

1. **Launch.** `openBrowser` (`browser.ts`): Chromium at `VIEWPORT` 1280x900, device scale 1,
   `bypassCSP: true` (`contextOptions`) so the serializer runs on pages with a strict CSP. A
   `profileDir` gives a persistent, signed-in profile (`launchPersistentContext`); a `browser`
   passed in is reused with a new context.
2. **Record.** `createRecorder` (`recorder.ts`) notes the status and MIME type of every response
   as it arrives and reads bodies lazily, when the archive asks. A body over
   `DEFAULT_RESOURCE_CAP` (25 MB), or past `DEFAULT_TOTAL_CAP` (200 MB) for the page, is not
   used. A body is waited for `SNAPSHOT_DEADLINE_MS` (60 s), or until the child frame that asked for it
   has been silent for `FRAME_DEADLINE_MS`; then it is fetched again. So is one whose request failed after its
   response began (`requestfailed`). A body is asked for only once its request has finished (`trackEnds`): asked for
   earlier, one that then breaks off would make the browser request it once more, past `refusal`. When that
   fetch fails too, the last response for the same URL that had loaded whole is used (`Lookup.earlier`), and so it is when that fetch
   passes a size limit, when the broken-off response had said it would, and when the fetch brings an HTML page where a file was wanted (`Resource.earlier`). A lookup is a `hit`, a `miss`, or `unusable` (`Lookup`).
3. **Load and settle.** `page.goto(…, { waitUntil: "load" })` (60 s default, `timeoutMs`), then
   `settle` (`settle.ts`): wait for the network to be idle (`IDLE_QUIET_MS` 500 ms with nothing
   in flight, each wait capped at `IDLE_CAP_MS` 15 s; `trackNetwork`; Chromium never says that a document request ended
   when its frame shows another document, or is taken off the page, before it has all arrived, so `trackDocuments` ends
   the wait for it on `framenavigated` and `framedetached`), an optional `waitFor`
   selector, the `dismiss` selectors, then `dismissConsent` (`consent.ts`), which clicks the
   first visible button of `DEFAULT_DISMISS_SELECTORS` in every frame (each consent manager's
   *reject* button is listed before its *accept* button; a frame that has none of them is asked only once). A child frame that does not answer
   (`answers.ts`), such as a `loading="lazy"` one far down the page or one whose server never
   replies, is waited for `FRAME_DEADLINE_MS` (5 s), all the frames at the same time, and then
   passed over at once in this step and the next two until it does answer (one that goes silent while its buttons or its videos are
   worked on is given up after the same time, `inFrame`, clicks nothing more and, for its buttons, is a warning); the MHTML copy, the
   screenshot and the PDF (step 8) each wait for it again and are dropped. Then a scroll to the bottom in
   viewport steps (at most `MAX_SCROLL_STEPS`, 60), idle again, back to the top (each scroll
   `instant`, or a page with `scroll-behavior: smooth` would be read on its way up),
   `document.fonts.ready` (at most `FONTS_CAP_MS`, 5 s: a web font that starts loading after
   `load` and never answers would otherwise hold the capture open), and every image decoded
   (5 s cap). An idle cap that runs out, a selector that never came, fonts not ready in time, or
   a scroll that hit the step limit short of the page's end is a warning.
4. **Poster frames.** `capturePosterFrames` (`posters.ts`) screenshots each visible `<video>`
   in every frame, open shadow roots included (at most `MAX_POSTER_FRAMES`, 20; each frame's
   loading videos get `VIDEO_READY_MS`, 3 s, to show a picture, and a child frame that has not answered by
   `FRAME_DEADLINE_MS` is passed over), puts back the scroll position
   of the window and of every box around the video that the screenshot scrolled, and sets the
   PNG on the live element as
   `POSTER_FRAME_ATTRIBUTE`, with the video's own `videoWidth / videoHeight` as
   `VIDEO_RATIO_ATTRIBUTE` (both in `inline/media.ts`). A screenshot, not a canvas, so a
   cross-origin video works too, and so it shows what the page draws over the video: each one is
   made inside `withSecretsHidden` (step 8). When a secret field could not be hidden, or a child
   frame that may hold one does not answer, the video gets no poster frame and a warning says why.
5. **Snapshot.** `snapshotFrames` (`frames.ts`) marks each child frame's element with
   `FRAME_ATTRIBUTE`, then evaluates the serializer in every frame, recursively, down to
   `MAX_FRAME_DEPTH` (5); Playwright reaches cross-origin frames from Node. Each frame gives a
   `Snapshot` (`packages/serializer/src/snapshot.ts`): the frozen HTML, `baseUrl`, `url`,
   `title`, a `manifest` of element resource URLs, the page's `fonts` with their load status,
   and `warnings`. A child frame that does not answer, or whose
   snapshot, with the marking of its own frames, takes longer than `SNAPSHOT_DEADLINE_MS` (60 s), gives none and is left empty.
   A child frame whose own HTML broke off is kept as far as it came, with a warning: `documentBreaks` (`recorder.ts`) looks up
   the response its document came from, by the address the snapshot read with it, and is asked as step 7 ends, so a break
   while the archive is made counts too. One the page stopped (`ERR_ABORTED`) or the browser refused to show (`ERR_BLOCKED…`) does not. An answer that leaves the document in place (204, 205, or one the browser aborted before showing it, as it does a download) is passed over.
   A warning names a frame by `frameName` (`frames.ts`): a `data:` address, which can hold what somebody typed, is cut at its comma. So is the
   address of a `data:` stylesheet or video in a warning.
6. **Resolve.** `createResolver` (`resources.ts`) answers each resource from the recorder first;
   a miss (or an unusable recording that can be fetched again) is fetched by `fetchForPage` (the
   `fallback` in `buildArchive`) with one of the two clients of `pageRequests` (`page-requests.ts`):
   `page.context().request`, which sends the reader's cookies, only for the page's own site, and
   one with the browser's user agent and no cookies for any other (a new client for each request, closed with the capture). `credentialsFor`
   (`hosts.ts`, the extension's rule, below) chooses again at each redirect. That fetch runs from Node, outside the browser's private-network checks, so every
   hop is checked first by `refusal` (`hosts.ts`, the same rules as the extension's, below). The
   page's own host is the one in the browser's address for the top frame (`FrameCapture.url`),
   never the snapshot's `url`, which the page's scripts can change. A loopback,
   private-network, link-local or unspecified host other than the page's own, and the
   library server (`CaptureOptions.server`: the server passes its own address, `pa save` the
   default one, `DEFAULT_PORT`, so a server on another port is refused only as any loopback
   host other than the page's own is) by any loopback name, are refused, before the fetch and at each redirect, which is
   followed by hand (`maxRedirects: 0`, at most `MAX_REDIRECTS`). A request whose connection is lost before any answer
   (`lostBeforeAnswer`) is sent once more, once for each resource: Playwright keeps connections open and shares them between captures,
   and a server may close an idle one just as it is used again. A connection closed during the TLS handshake counts too, a certificate
   that is refused does not. The second request, which does not count as a redirect, passes the same checks and has what is left of the
   first one's `FETCH_TIMEOUT_MS`; a redirect it is answered with starts on a full one. An HTTP error, a timeout,
   or an answer that broke off is not asked for again. Results are cached. A failure or a refusal is a warning, never a failed capture.
7. **Assemble.** `assemble` → `buildFrame` (`assemble.ts`) for each frame: `sanitizeDocument`,
   then `inlineDocument` (below), then each captured child frame built the same way and written
   into its `<iframe>` as `srcdoc`. A `<frame>` in a frameset is left empty with a warning.
   An `<iframe>` that was not captured (nested deeper than `MAX_FRAME_DEPTH`, not located, or
   never loaded) is left empty: its `src` is removed, and its own `srcdoc`, which is sanitized
   but never inlined, is set aside into `data-page-archiver-unfetched-srcdoc`, so its images and
   sheets are not fetched from the live site when the file is opened from disk.
   `withoutSecretValues` (`set-aside.ts`) first takes out the values of its secret fields, those in a
   `srcdoc` or a `<template>` inside it too, by the rule the live page is judged by ("State", below);
   a `srcdoc` that does not settle while it is cleaned, or whose labels are too long to read, is dropped,
   and the warning says so. A `srcdoc` that shows nothing (on another element, or set aside by an earlier
   save) is cleaned the same way (`cleanUnusedSrcdoc`). An `<iframe>` too deep,
   that failed or that stopped answering after it had loaded is warned for by `snapshotFrames`
   (`; left empty`); one that is not marked (not located, or added too late) or never loaded is warned for here, `; left empty`, with `, its srcdoc set aside` when it had one that was kept.
   A document with a `<meta name="pa-token">` that holds a write token (32 or more lower-case hex
   digits, `WRITE_TOKEN`) is a page of the library server, on
   whatever port: `refuseServerPage` (`server-page.ts`) refuses it, so saving that page never stores
   the write token. `buildFrame` runs it on each document it builds, before anything is inlined, and it looks into every
   `srcdoc` there, set aside or not. Any other `pa-token` meta is a site's own. `importHtml` makes its own check, `refuseServerFile`.
   Then `sizeWarning` (over `LARGE_ARCHIVE_BYTES`, 50 MB), `summarizeWarnings` and
   `finishArchive` (`finish.ts`): `stamp`, the last cleaning ("Sanitizing", below) and
   `finalizeStamp` (`stamp.ts`).
8. **Extras** (when asked; all of them for a folder, `resolveExtras`): `captureMhtml`
   (`extras/mhtml.ts`, CDP `Page.captureSnapshot`) inside `withSecretsCleared`, first because a page can
   change itself for a picture (Chromium also keeps the document of an `<object>`, an `<embed>` or a `<frame>`, so a copy
   with a library server's page in it is left out, with a warning), then `screenshotPng` and `printPdf`
   (`extras/shot.ts`; no PDF when headed), each inside `withSecretsHidden`, which runs the
   serializer's `hideSecretFields` (`mask.ts`) in every frame, again in one that reloads before the picture is made, and undoes
   it afterwards: the
   fields `hidesValue` matches, file inputs aside, get a marker attribute and inline
   `!important` styles that draw them and what is inside them as dots, which no rule of the
   page in the same tree can beat, so the check need not know the paper's size. Page rules can
   still reach the parts of a date field and elements inside an option, so those fields are
   emptied with `content-visibility`, and `contain-intrinsic-width` and `-height` give them the room their
   content takes unstretched, so a size the page sets still follows the paper. A `::slotted` rule beats an inline style:
   for any field but a password field, which no page rule can show, each open shadow tree that
   slots it gets a first style element whose layer comes before the page's own, and the field,
   or the last slot that forwards it, gets a random `slot` name, which takes it out of a closed tree. After the picture (for the PDF
   under emulated print media) it asks each mask whether every secret field still has the
   marker, those styles and its slot guard, masks again a frame whose page was replaced, and
   looks for secret fields in frames that arrived meanwhile; a field found unhidden, or
   a frame that does not answer within `MASK_DEADLINE_MS`, drops the picture with a
   warning (`UNHIDDEN`, with `UNANSWERED` when a frame did not answer). Switching to the print styles has the same limit and the picture
   itself `SHOT_DEADLINES` times as long (the screenshot ends sooner, at Playwright's own
   30 seconds); past either, the picture is dropped with `STALLED`. Switching back has the
   limit too and is given up without a warning. `withSecretsCleared` shares those frames, checks and
   deadlines (`withMasks`) but runs `clearSecretValues` (`values.ts`), which takes the `value` attribute
   off those fields, file inputs too, and the child nodes out of a `<textarea>` and out of the
   `<selectedcontent>` of a secret `<select>`, where Chromium copies the chosen option, and puts
   back each one the page has
   not filled since; a field whose markup holds a value at the check drops the MHTML copy with
   `UNCLEARED`. Then the reader copy, `extractReader` +
   `renderReader` (`extras/reader.ts`, Mozilla Readability over the finished archive, so its
   images are already inlined). The archive is parsed with jsdom's `DOMParser` and not as a page of its own, since jsdom makes a window for each `<iframe>` of a page. An extra that fails is a warning (`attempt`). `holdPage`
   (`same-page.ts`) marks the page's JavaScript context as its snapshot is taken and asks for the mark after the
   MHTML copy, the screenshot and the PDF: a page that navigated or reloaded has lost it, and the
   copy is dropped. So is the copy of a page that does not answer within `FRAME_DEADLINE_MS` (5 s), with `STALLED`. A page that
   only changes its address (`history.pushState`) keeps it. `holdFrames` marks each child frame the same way and, once the
   copies are made, asks those that navigated: one that lost its mark and takes up room on the page (more than one pixel each way; off screen or `visibility: hidden` too, but not `display: none`) is a
   warning and the copies stay, since an advert or a widget may do that on its own.
9. **Write.** `openOutput` (`output.ts`) looks at an `outDir` before the browser starts, refuses an
   HTTP error over an earlier save once `takeSnapshot` has read the status of the page it took (the first
   answer can be a check that then moves on to the page), and again after the copies of step 8 when the
   live page has moved to one (`refuseMoved`), and writes at the end. `outFile` goes
   through `writeWhole`: a temporary file beside the end of any symlink, flushed, then renamed.
   `outDir` goes through `writeCapture` (`capture-files.ts`): the new files go to a private
   `.page-archiver-<pid>-…` folder inside it, each flushed; that folder is renamed to
   `.page-archiver-saving`, which only one save can hold; the earlier files move into its `earlier`
   (`meta.json` first) and the new ones out of it (`meta.json` last), so a folder with a `meta.json`
   is complete. An error undoes the moves in reverse. `capture-folder.ts` holds that claim, the check
   that the files there are a capture's (`heldIn`, asked again under the claim: a folder that changed
   since the start is refused) and the names of folders that a cut-off save left. The CLI asks
   `libraryAround` for an `outDir` and `libraryKeeping` for an `outFile` (`around.ts` of the library) first,
   since core does not know libraries. A folder is a library when its pages' folders say so or when its
   `library.db` may be an index (`mayBeIndex`, `index-file.ts`, which reads a copy in memory, so nothing is
   made beside the file); a file is kept by one when it, or a link on the way to it, is the index or lies in a page's folder.
   An `outDir` that a link leads out of a library is kept in the same way (`keeperOf`). A `YYYY/MM/name` folder whose
   `meta.json` reads as a capture's is kept without any other sign of a library, whatever its name ends in; only one
   with its page's id at the end of its name also makes the folder above it a library. `libraryAround` and `libraryKeeping` say which of the two
   they found (`keeperNamed`), and the CLI words the refusal of `-d` and of `-o` by that. The CLI also passes its check of an `outFile` in as `CaptureOptions.checkOutFile`:
   `writeWhole` asks it before it makes anything, and again, for the path given and for the file it leads to, once the
   temporary file is whole, right before the rename.

`pageUrl` (`page-url.ts`) is the one check of a URL to save, for `capture`, `importHtml`, the CLI,
the server and the extension: it refuses what is not http or https, a URL with a user name or a password, and a
page of the server it is given (`capture`, the server and the extension give one; `importHtml` and the CLI's check
of its arguments do not). `refuseEnd` checks the page's own address in `capture`: where it was
when its text was read, and where it is after the extras, since a page can redirect or move
meanwhile; `capture` reads both from the browser, and the extension checks the snapshot's own, read
from `document.URL`, as `location` leaves the password out. Both throw `RefusedUrlError`,
whose message never holds the URL; the server answers it with 400.

## What the serializer freezes (`packages/serializer/src/`)

The clone is made in a document from `createHTMLDocument`, which never fetches or runs
anything, walking the live tree and the clone in step (`snapshot.ts`). What would take elements
out of the clone waits until the walk is over (`Walk.after`); when the walk comes to an
element that was not in that place as the clone was made, or one tree ends before the other,
`snapshot()` throws and writes nothing. What a field may show is decided as the walk passes it.

- **Styles** (`styles.ts`): a `<style>` whose rules script changed is written from its CSSOM
  (`styleElementText`, `cssomText`); sheets in `adoptedStyleSheets` become `<style>` elements
  marked `ADOPTED_ATTRIBUTE` at the end of their root (`adoptedStyles`); a disabled sheet stays
  off, one whose `<link>` has a `disabled` attribute too (`sheetDisabled`).
- **Top layer** (`top-layer.ts`): an open popover or modal dialog (`topLayerState`) gets
  `TOP_LAYER_ATTRIBUTE`, its computed `position` and the highest `z-index`, a lower one if
  another covers its middle (`holdTopLayer`, `isCovered`; a popover under a modal dialog cannot be
  told from one over it, and is kept in front of the dialog's backdrop). One placed `absolute` was placed on
  the page, so its offsets are written anew from a positioned ancestor (`placeInAncestor`). A
  backdrop that paints becomes a `<page-archiver-backdrop>` at the end of its parent. What the browser's
  own sheet does for the open state is a `<style>` in the first cascade layer of the root
  (`topLayerSheet`), so any rule of the page wins over it. In core, `matchTopLayer`
  (`inline/top-layer.ts`) lets `:popover-open` and `:modal` in the page's rules match the mark;
  a page without a mark keeps its CSS as it is.
- **Line breaks** (`doubleFirstLineBreaks`): an HTML parser drops a line break right after
  `<pre>` or `<textarea>`, so one that belongs to the text is written twice, as
  `serializeDocument` does in core.
- **Shadow DOM** (`shadow.ts`): open roots become `<template shadowrootmode="open">`
  (`shadowTemplate`); closed roots cannot be read (`openShadowRoot`).
- **Canvas** (`canvas.ts`): `readCanvas` → `canvasToImage`, an `<img>` of the bitmap marked
  `CANVAS_ATTRIBUTE`; a tainted or cleared canvas is a warning (`CanvasResult`). In the reader's
  own tab (`snapshot({ liveTab: true })`, `content.ts`) a blank canvas is not probed for a
  drawing context, so every blank one is a warning.
- **Images** (`images.ts`): `freezeImage` keeps `img.currentSrc` (the candidate the browser
  chose) and drops what would make a reader choose again; an image that never got a URL takes
  the first of `LAZY_SRC_ATTRIBUTES` it has; `collapsePicture` reduces a `<picture>` to its
  `<img>`.
- **State** (`state.ts`): `freezeFormState` writes typed values, checked boxes, chosen options
  and open `<details>` into attributes (never the value of a field `hidesValue` matches: a
  password or file input, one whose `autocomplete`, `name`, `id` or label marks a secret
  (`hintsAtSecret`), or one whose typed value is a card number (`isCardNumber`); a `value`
  attribute a script wrote on such a `<textarea>` or `<select>`, or a card number in that of any
  `<textarea>`, is dropped, and so is that of a custom element with such a mark
  or a card number (`hidesCustomValue`); the
  `value` a page gives a checkbox, a radio button or a button is kept). The rule itself is
  `holdsSecretValue` (`secret.ts`), which reads a field through a `Markup`: the live DOM here, the parsed
  tree of an imported file or of a `srcdoc` set aside in core's `set-aside.ts`;
  `planScroll` keeps a scrolled box's position, measured on each axis from the edge its content
  starts at (`startsAtEnd`): the right one in a right-to-left box, for one.

## Making the document self-contained (`packages/core/src/inline/`)

`inlineDocument` (`inline/html.ts`) walks the document; the parts it calls are in files of their own:
`inline/css.ts` (stylesheets), `inline/css-scan.ts` (reading CSS text, nothing fetched),
`inline/css-import.ts` (reading an `@import`), `inline/fragment.ts` (a URL's `#fragment`),
`inline/held-strings.ts` (custom properties that are only text), `inline/sprites.ts` (SVG references to other files), `inline/animation.ts` (SVG animations),
`inline/media.ts` (video and audio), `inline/links.ts` (absolute URLs and what is set aside) and
`inline/remote.ts` (the last check that nothing remote is left, "Sanitizing" below).
`inline/sprites.ts` inlines what it copied through `SpriteState.inlineElements`, which
`inlineDocument` sets, so it does not import `inline/html.ts`.

- `<link rel=stylesheet>` becomes a `<style>` of the sheet inlined by `inlineCss`; an alternate
  stylesheet is dropped with a warning; one in an SVG or MathML, which no browser applies, only
  has its URL set aside; a sheet that cannot be had stays a `<link>` with no
  `href`, its absolute URL set aside (below).
- `<style>` text and `style` attributes have their `url()`s, and the string arguments of
  `image-set()` and `-webkit-image-set()`, inlined (`inlineUrls`). A function's name is read as
  Chromium reads it, its CSS escapes decoded (`urlTokens`, `imageSetStrings`): `\75rl(`, `u\72l(`
  and `\55 RL(` are `url(`s and `image-s\65t(` is an `image-set(`, in a sheet, a `style`
  attribute, a font's `src` list and an SVG attribute alike (of the SVG attributes only a `mask`
  and a `cursor` take an image, so only theirs have an `image-set()` read, below). A `url()` and a string are read as
  the CSS tokenizer reads them (`urlAt`, `stringAt`), which is how Chromium reads them: the end of
  the text closes an open `url(` or string (a `style` attribute, or a `<style>` postcss cannot
  parse, may end inside one); a backslash before a newline in a string is a line continuation;
  comments between a `url()`'s string and its `)` are skipped; and only space, tab, LF, CR and FF
  are whitespace, so a no-break or ideographic space is part of an unquoted `url()`. A bad url (a
  quote or a broken escape in an unquoted one) and a bad string (a newline in one) fetch nothing
  and are left as they came. Comments, strings and a bad url's remnants are read past as the
  tokenizer reads them, so a `url(` or a quote in one is not a `url()` and hides nothing after it.
  `parseImport` and the `setImportsAside` fallback read an `@import`'s URL the same way.
- A string in a custom property (`--u: "a.png"`, or an `@property`'s `initial-value`) is fetched
  as a `url()` is when `var()` brings it into an `image-set()` (`image-set(var(--u) 1x)`). So is
  one written inside a substitution function in an `image-set()` (scanImageSet's `substituted`):
  a `var()`, `env()`, `attr()` or `inherit()` fallback (`image-set(var(--nope, "a.png") 1x)`,
  nested too), an `if()` branch, a custom function's argument (`image-set(--pass("a.png") 1x)`),
  and an `@function`'s `result` or a default in its prelude, which `image-set(--img() 1x)` brings
  in. So is a string directly in a custom function's call anywhere in a value (or in a `var()`
  fallback in one), `background-image: --wrap("a.png")`, since its result may put it in an
  `image-set()`; a string in a `type()` or an `if()`'s `style()` condition is not one. An `@property` and an
  `@function` are known by their at-rule's name and a descriptor by its name, escapes decoded as
  Chromium decodes them (`@p\72operty`, which postcss names `p`; `@\70roperty`, which postcss
  cannot parse; `initial-v\61lue`), and in a sheet postcss cannot parse the reader tracks which
  at-rule's block it is in. Each such string is inlined too (`inlineCustomPropertyStrings`,
  `customPropertyStrings` and its `StringScope`), in a sheet, a `style` attribute and a sheet
  postcss cannot parse, but
  only when its URL, resolved against the sheet it is written in, is one the browser got a
  response for while the page loaded: an image it fetched (`ctx.fetched`, and an image by
  `imageMime`, since `"/"` or `"app.css"` names the page or a sheet the browser did fetch: never
  an HTML page (`isHtmlPage`), else the
  declared type when it is an image's, else the bytes, sniffed by `sniffMime` when the type is
  generic, and for a raster signature only (PNG, JPEG, GIF, WebP, AVIF, icon) when it is not an
  image's, a PNG served as `text/html` or `application/json` say, as Chromium decodes one whatever
  the type; an SVG it takes only as `image/svg+xml`) becomes a `data:` URI string, and
  one it asked for whose bytes cannot be had (`ctx.requested`: an HTTP error live, or a cap)
  becomes `"data:"` and a comment with its URL. Any other string is kept as written, and so
  is one the page only shows as text (next item): a custom
  property holds font names and `content` text as often as images, a fallback or an `if()` branch
  may never be the value, and only the browser's fetch tells them apart. `capture()` (the CLI and the server) passes `fetched` from the recorder (a 2xx
  response, but not one that broke off with no whole one before it) and `requested` from it too (any response). The extension passes `fetched` from each
  frame's resource timing entries, compared without their `#fragment` (`resourceKey`), since Chromium lists a file it
  fetched once under the first fragment it was asked for with. They hold an HTTP error too (its own fetch of one then fails
  and sets it aside); that buffer keeps 250 entries unless a page enlarges it, and a page can
  clear it, so on a page past 250 resources an image loaded after it filled is not seen and its
  string is kept as written. A caller that passes no `fetched` (`inlineDocument` or `inlineCss`
  called directly) keeps every such string as written. So an image a substitution names that got
  no response while the page was saved (one used only on `:hover`, a branch the page did not take,
  a host that did not answer, a request still pending when the recording stopped), or whose
  response is not an image by `imageMime` (an SVG served as `text/html`, which the page did not
  draw either; a cross-origin image served as `text/html` or `application/json` with
  `X-Content-Type-Options: nosniff`, whose body Chromium's ORB blocks, so the recorder holds no
  bytes for it), stays a live URL, and an archive opened from
  disk with no CSP fetches it if that value ever applies; served by the library, the CSP refuses it.
- A custom property that is only text (`--name: "photo.png"`, shown with `content: var(--name)`) can
  equal the address of an image the page fetched. Which it is depends on every style of the
  document, so `inlineCustomPropertyStrings` puts a mark in place of each string it would replace
  (`HeldStrings.hold`, `inline/held-strings.ts`), and `settle` replaces the marks when every sheet
  is in the document. The string is put back as written when a declaration uses its property and
  none can make an image of it; else it gets the image. A use makes an image when its value holds an
  `image-set()`, a `src()` or a custom function's call, when it is in an `@function` (its body or
  its parameters' defaults) or in a sheet postcss cannot parse, or when it is an SVG attribute with
  one of those calls; a use in another custom property counts as that property's uses do. This goes by the property's name in the whole
  document, not by element: a name used both ways gets the image everywhere, and so does one that
  nothing uses. `inlineCss` called directly has no `held` and always puts the image in.
- `img src` (with `srcset`, `sizes`, `loading` removed, and `srcset` and `sizes` of a `<source>` too), `input type=image`, `video poster`,
  SVG `<image>`/`<feImage>` `href`, and `background` become `data:` URIs (`inlineAttr`); one that
  cannot be had is set aside and reported.
- **Set aside**: a resource the capture cannot have (an HTTP error, a cap, an HTML page) never stays a
  live reference, so an archive opened from disk with no CSP asks the network for nothing the page
  loaded, with one kind of exception: a string a substitution may bring into an `image-set()`
  (a custom property's, a fallback's, an `if()` branch's or a custom function's) stays live when
  it got no response while the page was saved, when its response is not an image by its type or
  its raster signature (an SVG served as `text/html`, which the page did not draw, or a
  cross-origin `nosniff` response served as `text/html` or `application/json`, which Chromium
  blocks), or, in an extension save, when the page's resource timing did not hold it (past 250 entries, or
  cleared by the page), above.
  That holds for `<object>`, `<embed>`, SVG `<use>`, SVG `url()` attributes, an SVG `cursor` and
  the values an SVG `<set>` or `<animate>` writes into any of those URL attributes too (below), and for
  a `url()` or `image-set()` whose name is written with CSS escapes or that is written in any shape
  the tokenizer reads (left open at the end, continued over a line, a comment before its `)`, a
  no-break space in it): each one's file is inlined or set aside, never left as a URL. An uncaptured frame's `srcdoc` is set
  aside whole, but for the values of secret fields (Assemble, above).
  An attribute moves to `UNFETCHED_ATTRIBUTE_PREFIX` (`inline/links.ts`) + its name (`data-page-archiver-unfetched-src`)
  with its absolute URL; a `url()` becomes `UNFETCHED_URL` (`url("data:,")`, which fails to load
  as the fetch did) followed by a `/* page-archiver unfetched: <url> */` comment (`unfetchedNote`),
  and an `@import` becomes a `/* page-archiver unfetched @import: <url> */` comment. Each one's
  warning ends `; set aside`.
  Chromium looks for `@import`s ahead of its CSS parser and ends an at-rule at the first `;`, in a
  comment or a string too. A `<style>` that starts with an at-rule and still holds the text
  `@import` gets `@page-archiver no-preload;` in front (`withoutPreload`, `inline/remote.ts`): that
  search stops at the first at-rule it does not know, and the parser drops the rule.
- **An HTML page is no image, font or stylesheet.** `getFile` (`inline/file.ts`) sets one aside, with the
  warning of a file that could not be fetched, wherever such a file is inlined, so a page
  on 127.0.0.1 cannot bring a page of the library server, write token included, into its archive.
  Where the page came from fetching again, because the last recording could not be used, and the same file had loaded whole earlier,
  that answer is used in its place (`getAnswer`).
  `isHtmlPage` (`inline/datauri.ts`) goes by how the body begins (a doctype or a common tag of HTML, those in
  `PAGE_START` and `FRAGMENT_START`, after white space,
  comments and an XML declaration), never by the declared type: an image, a font or a stylesheet
  served as `text/html` is inlined, and a page served as `image/png` is not. A stylesheet (`getSheet`) is dropped
  only for a start in `PAGE_START` (`isWholeHtmlPage`): one that begins with a stray tag, a notice of the site's
  server for one, still styles the page, since the browser skips the first broken rule. For an `<object>` or `<embed>` and for
  a string in a custom property such a page is not an image.
- **The type of a `data:` URI** (`effectiveMime`, `inline/datauri.ts`) is the response's
  `Content-Type` only when it is written as a type (`MIME_TYPE`); any other text, a quote in it for
  one, counts as no type and the bytes are read instead, so a server cannot end the string or the
  attribute the URI stands in.
- **A `#fragment`** (`inline/fragment.ts`): an SVG file inlined as a `data:` URI keeps the fragment of the URL it
  replaces, which names an element or a view of it (`filter: url(fx.svg#blur)` in CSS, `<img src="map.svg#north">`);
  no other file's is kept (`fileUri`, `listFileUri`). In CSS, a `<use>` and an `<feImage>`, and in what an
  animation writes to one, a URL of the page itself with a fragment is a reference to the page's own
  element, as in Chromium: it becomes `#id` (`pageFragment`) and nothing is fetched. The page is known by
  its own URL, `pageUrl`, not by its `<base>`, and another query is another page.
- **`<object>` and `<embed>`** (`inlineEmbedded`): an image in one (`object data`, `embed src`,
  by its declared `type` or the response's) becomes an `<img>` of it as a `data:` URI in the
  element's place, keeping its other attributes, so it takes the page's `img` rules. Anything else
  (a document, a PDF, a plugin) is set aside with a warning, its `type` with it: left with a type
  alone, Chromium still starts the plugin. A declared non-image, or an untyped one whose file
  extension is never an image's (`.pdf`, `.swf`, `.html`…), is not fetched. A `data:` URL is
  never put back into the element: there it is a document, which the sanitizer removes.
- **SVG `<use>` of another file** (`inlineUse`, `inline/sprites.ts`), an icon sprite: the element it names, and every
  element that one refers to by `#id` (a gradient, a clip path, another symbol), is copied once
  into a hidden `<svg SPRITES_ATTRIBUTE>` at the end of the `<body>` (or of the shadow root the
  `<use>` is in, where ids are scoped), each id renamed `SPRITE_ID_PREFIX<n>-<id>`, and the
  `<use>` (`href` or `xlink:href`) points at the copy. The sprite is sanitized before anything is
  copied, and what the copies refer to is inlined against the sprite's own URL. A sprite is taken
  in the types Chromium takes it in (SVG or XML), and a plain `href` wins over `xlink:href`. A sprite that
  cannot be had, is not SVG, or has no such element is set aside with a warning.
- **SVG `url()` attributes that name another file** (`inlineSvgRef`, `SVG_REF_ATTRIBUTES`, `inline/sprites.ts`): a
  `filter`, `mask`, `clip-path`, `marker-start`/`-mid`/`-end`, `fill` or `stroke` of an SVG element
  whose `url()` names an element in another file (`url(fx.svg#blur)`) has that element copied in
  as a `<use>`'s is, and the `url()` points at the copy. A `url()` naming the page itself (by its
  own URL, `pageUrl`, not its `<base>`) points at the page's own element (`url(#id)`). One that cannot be had is set aside with a warning: its
  URL in `data-page-archiver-unfetched-<name>`, the attribute left as the failed reference renders
  (a `fill` or `stroke` keeps its fallback colour, else `none`). A string in an `image-set()`
  in a `mask` names an image, not an element (`mask="image-set('m.png' 1x)"` is a mask image, as is the
  same value a `<set attributeName="mask">` writes): it is inlined as a `data:` URI as a `style`
  attribute's is, or, when it cannot be had, becomes `UNFETCHED_URL` (the mask is not made `none`)
  with its URL in `data-page-archiver-unfetched-<name>`.
- **SVG `url()` attributes that name an image** (`inlineSvgImageAttr`; `SVG_IMAGE_ATTRIBUTES`, `inline/sprites.ts`): an
  SVG element's `cursor` (`url(cur.png) 4 4, auto`) has each `url()` inlined as a `data:` URI, as a
  `style` attribute's are, never copied in as an element. One that cannot be had becomes
  `UNFETCHED_URL`, so the cursor passes to the next as it did live, its URL in
  `data-page-archiver-unfetched-cursor`.
- **SVG animations that write a URL attribute** (`inlineAnimation`, `inline/animation.ts`; `ANIMATION_ELEMENTS`, `inline/sprites.ts`): a
  `<set>` or `<animate>` runs again when the archive opens, so when its `attributeName` is an
  `href` (`xlink:href` too) or one of `SVG_REF_ATTRIBUTES` or `SVG_IMAGE_ATTRIBUTES`, every value
  it writes (`to`, `from`, `by`, and each of `values`, split at every `;` as Chromium splits it) is
  made what that attribute itself is made. For an `href` that depends on the element animated
  (the one the animation's `href="#id"` names in its own tree, the page's or one shadow root's, else its parent): an `<image>` or `<feImage>`'s
  image becomes a `data:` URI, a `<use>`'s element is copied in and the value is the copy's `#id`,
  an `<a>`'s link is made absolute, and any other element's (or no element's) is set aside with a
  warning. A `url()` value is inlined or copied in as the attribute's is. In a `values` list a
  `data:` URI is percent-encoded with no `;` (`toListDataUri`). One that cannot be had becomes a
  value that fails without the network (`UNFETCHED_HREF`, `data:,`; `UNFETCHED_URL`; the failed
  reference's fallback), its URL in `data-page-archiver-unfetched-<to|from|by|values>`. A copied
  sprite's own `href` animation has its `#id`s renamed with the copy's.
- Icons: a `<link>` whose `rel` is one of `ICON_RELS` (`icon`, `apple-touch-icon`,
  `apple-touch-icon-precomposed`) is inlined, or removed when it cannot be had.
- **Video and audio** (`freezeMedia`, `inline/media.ts`): media files are not archived. The `src` of a `<video>` or
  `<audio>`, and of the `<source>` and `<track>` elements inside it, is moved to
  `MEDIA_SRC_ATTRIBUTE` as an absolute URL (a `data:` source stays where it is) with one warning
  per element. A video's `POSTER_FRAME_ATTRIBUTE` (only a `data:image/png|jpeg|webp` value)
  becomes its `poster`, over the page's own, and a well-formed `VIDEO_RATIO_ATTRIBUTE` becomes
  `aspect-ratio` in its `style`, so the box keeps its height.
- Links (`a`, `area`, `form action`, `formaction`, `cite`, and every other `<link href>`) are
  made absolute (`absoluteLink`, `inline/links.ts`; `LINK_ATTRIBUTES`), so they still lead to the live web.

`inlineCss` (`inline/css.ts`) replaces each `@import` by the imported sheet, wrapped in its
`layer`/`supports`/media conditions (`parseImport`, `inline/css-import.ts`), recursively up to `MAX_IMPORT_DEPTH` (16),
with a cycle guard; every `url()`, and every string argument of an `image-set()` (`imageSetStrings`, `inline/css-scan.ts`;
never a `type()` string), resolves against the sheet's own URL, never the page's
(`resolveCssUrl`). Only an `@import` Chromium applies is inlined
(`honouredImports`): one at the top level, with no block, and with nothing ahead of it but comments, `@charset`, other
`@import`s, `@layer` statements (only before the first `@import`), at-rules Chromium does not know, and rules it drops for a
`-moz-`, `-ms-` or `-o-` selector (one in a string, an escape, `:is()` or `:where()` does not make it drop the rule). Any other is
removed, with no warning, since the page did not have its rules, and its file is not fetched. A rule ahead of it that Chromium
drops for any other reason (`:nope {}`, `@keyframes none {}`) is taken for a valid one, so that `@import` is lost. A stylesheet written as a `data:text/css` URL, linked or imported, is decoded
(`dataCssText`, base64 or percent-encoded) and made self-contained the same way; a relative URL in
it names nothing, live or in the archive, and becomes `url("data:,")`. A `data:` sheet of any
other type is left as it is in a standards-mode page, where a browser does not apply it; a
quirks-mode page (`CssContext.quirks`, from the archive's own doctype) applies a `data:` sheet of
any type, so there every one is inlined. An `@import` or `url()` that cannot be
had is set aside (above). CSS that does not parse keeps its text with `url()`s inlined, every
`@import` in it set aside as a comment (`setImportsAside`, which reads past comments and
strings), and a warning. An imported sheet that does not parse is the exception: it would become
rules in the sheet that imports it, where its text (an unclosed block) would swallow the rules
after it, so it is dropped with its `@import`, nothing it names is fetched, and a comment
(`page-archiver dropped @import: <url>`) and a warning say so. An at-rule's name is read as Chromium reads it, its CSS escapes decoded
(`identAt`, `inline/css-scan.ts`): `@\69mport`, which postcss cannot parse, is set aside, and `@i\6dport`, which postcss
reads as an at-rule `i`, is renamed `import` (`unescapeImportName`) and inlined as any `@import`.
A function's name is read the same way, whole (`myurl(` is not a `url(`) and decoded (`\75rl(` is),
wherever a `url()` is looked for: a declaration, an `@import`, a font's `src` list, CSS that does
not parse.

Fonts (`inline/fonts.ts`): `createFontFilter` keeps an `@font-face` rule only when the page's
`FontFaceSet` loaded that face (a rule the set does not know is kept). `pruneFontSrc` then keeps, of
the `url()` entries in the rule's `src`, only the one that loaded, and every `local()`. The page may
have fetched more than one of them (another for another face, by a preload or as a picture), so it
takes those the page fetched and Chromium would try (`chromiumTries`), and of these the first whose
file is a font by its first bytes (`isFontFile`), or the first when none is. When Chromium would try
none of the fetched ones, the first fetched is kept; when the page fetched none, the list stays as
it is. Chromium tries an entry with no `format()` and no `tech()`; a `format()` has to be one it
knows (`woff2`, `woff`, `truetype`, `opentype`, `collection`, and, only in quotes, the first four
with `-variations` after them), every name in a `tech()` one it supports, and nothing else may
follow. `test/e2e/font-entries.ts` lists the forms, checked against Chromium.

`toDataUri` (`inline/datauri.ts`) takes the response's MIME type, or sniffs the bytes for the
common image and font signatures when it is missing or generic (`sniffMime`, `effectiveMime`).

## Sanitizing (`packages/core/src/sanitize.ts`)

`sanitizeDocument` removes `REMOVED_ELEMENTS` (`script`, `noscript`, `base`, wherever they
are), `<meta http-equiv>` in `REMOVED_META_HTTP_EQUIV` (the page's CSP, refresh), and `<link>`s
with a `rel` in `REMOVED_LINK_RELS` (fetch hints, the manifest, `serviceworker`, and the
`compression-dictionary`/`dictionary` links Chromium fetches on load). From every element it
strips `on*` attributes, `REMOVED_ATTRIBUTES` (`ping`, and `attributionsrc`, an attribution
request a file opened from disk would send), any `URL_ATTRIBUTES` value that is a
script URL (`isScriptUrl`), a `data:` document in a frame, embed or object
(`DOCUMENT_URL_ATTRIBUTES`), and SVG animations that would write a script URL; `srcdoc` is
sanitized recursively. An animation that writes any other URL is kept, and its values are
inlined or set aside with the rest of the document (`inlineAnimation`, above).

One pass is not enough: some markup (a table inside MathML, for one) parses to one tree,
and what that tree is written as parses to another, in which text has become an element with its
handler. `sanitizeUntilStable` therefore parses, runs `sanitizeDocument` and writes again, until a
pass gives back the text it was given. It runs twice (and on a `srcdoc` set aside, "Assemble" above). First on what came in (each frame's snapshot,
an imported file, a sprite), so that the inlining and the removal of passwords see every element that will be
there. Then in `finishArchive` (`finish.ts`), the last step of both, on the stamped document as it
is written: that text is the archive, and only the digits of its hash are filled in after. A frame's `srcdoc` is parsed and cleaned in every pass, so it has to
settle too. After `MAX_SANITIZE_PASSES` the save is refused with an `UnsettledHtmlError`, before
anything is written; a reader copy
that does not settle is left out, and a sprite is set aside, with a warning. `sanitizeHtml` is the same over a string, and makes the reader copy. The MHTML
copy is Chromium's own and is not cleaned: Chromium runs no script in an MHTML file.

In `finishArchive` a capture's passes also run `setRemoteAside` (`inline/remote.ts`) on every
element: an absolute `http(s)` URL still in a place the browser loads by itself (an `img`, frame,
media, SVG image or stylesheet or icon link attribute, a `srcset`, a `background`, CSS in a
`<style>`, a `style` or an SVG attribute, a value an animation writes) is set aside as above, and so
is any stylesheet link left, whatever its URL, as a `data:` sheet can import. The
inlining leaves none it knows of, so this catches what it missed or what only a second parse shows.
It adds no warning, as the stamp that lists them is already written. Links, text, metadata, other
`data-` attributes and the strings of item 61 (Review.md) stay. An imported file keeps its URLs
(item 63), so `importHtml` does not pass it.

Three harmless things would settle late or never: the parser drops a line break right after `<pre>`,
`<textarea>` and `<listing>`, so `serializeDocument` writes one more where the text starts with one;
`<plaintext>` swallows its own end tag, so it is written as a `<pre>`; and a form cannot hold a form
in HTML, so an outer one (often a form a page never closed) is written as a `<div>` and the inner
ones are kept.

Chromium also looks for things to fetch in the HTML text, ahead of its parser, and there takes the
inside of a `<title>`, `<textarea>`, `<xmp>`, `<iframe>`, `<noembed>` or `<noframes>` for plain text
up to the first end tag. In SVG and MathML the parser reads markup there, so a comment could hide an
end tag and a live `<img>`. `closeToTextReaders` (`sanitize.ts`) keeps only the text of such a
`<title>` and puts `x-` before the name of the others, which SVG and MathML do not define.

## The archive file

- `<meta name="page-archiver:*">` stamps (`STAMP_PREFIX`, `stamp`): source URL, canonical URL
  (`canonicalUrl`), capture time, capture id (the page id of a capture by `capture`, kept by an
  import, so two captures in the same millisecond differ in `sha256`; the extension writes none),
  tool version (`TOOL_VERSION`), the summarized warnings, and a
  sha256 of the file with the hash's own value zeroed (`finalizeStamp`); `verifyStamp` checks
  it, `readStamp` reads the metas back. All three look only at the metas `<head>` begins with
  (`ownMetas`), tag by tag and no further than the hash, so a stamp quoted in a comment, an attribute or the body is never taken for the file's own.
  A file in which another program put anything but white space, a comment, a doctype or another `<meta>` before them has no stamp.
- Served and tested under `ARCHIVE_CSP` (`packages/core/src/archive.ts`):
  `default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'; sandbox allow-scripts`.
  Anything left pointing at the network is refused by the browser and seen as a violation.
  Frames come from `about:` only (a captured frame is a `srcdoc`; the sanitizer strips a
  `data:` document from a frame). `sandbox` gives an archive opened as a page of its own
  (`/archive/<id>/original`) an opaque origin, never the server's, and no forms or popups;
  `form-action 'none'` and `base-uri 'none'` refuse a form target and a `<base>` that slipped
  past the sanitizer. It allows scripts only because a sandbox without `allow-scripts` makes
  Chromium draw native controls on every `<video>`; no script runs, since there is no
  `script-src` and `default-src` is `'none'`.

`meta.json` (`PageMeta`, schema `META_SCHEMA`, `packages/core/src/meta.ts`): id (12 characters
of `[0-9a-z]`, `newPageId`), url, canonicalUrl, title, byline, site, excerpt, lang, capturedAt,
`versionOf`, bytes per file, sha256, tags (`normalizeTags`), tool, warnings. An imported page also has
`sourceSha256`, the hash of the file it came from; it is optional, and pages without it stay valid.

## Importing (`packages/core/src/import.ts`)

`importHtml` makes a saved HTML file into a capture without fetching anything: sanitized,
stamped, with a reader copy and `meta.json`. The URL and date come from SingleFile's header
comment (`readSingleFileHeader`) or, for a file page-archiver made itself, from its own stamp
(`readOwnStamp`), which outranks a SingleFile comment the page carried (`readSavedHeader`).
A stamp whose hash does not match the file is still used when there is no such comment. With or
without one, a warning says that the file was edited or cut short. A reader copy has no hash, so
it gets no warning.

Before the sanitizer removes `<base>`, `resolveByOwnBase` (`file-base.ts`) makes the links and the
canonical URL absolute by it, without its user name and password; a frame's `srcdoc` has its own
`<base>` or takes its page's. The links, images and other media of the reader copy
are resolved by it too. In the archive, what the browser loads by itself (an image, a stylesheet)
stays as written, so that opening the file asks for nothing it did not ask for before. A file
without a `<base>` keeps its relative links. The warning about removed scripts counts `ScriptReport`
(`sanitize.ts`): `<script>`, handlers and script URLs; a `data:` document is counted apart, and
`<noscript>`, `<base>` and hints are not mentioned.

A file that holds a page of the library server is refused before anything is written: `refuseServerFile` (`server-page.ts`) looks
at the page, each `srcdoc`, each `srcdoc` set aside and each `<template>` in them, and decodes each `data:` URI in their
attributes and stylesheets, and one inside that, also when its quotes are written as character references
(`&quot;`), up to four deep. Text is searched for `data:` anywhere (`dataUrisIn`). An attribute, a word of one, a `url()` and a string
of an `image-set()` that start with `data:` are also read whole, as a browser reads them (`addressHolds`): the type runs to
the first comma, also with `<` or `>` in it, and a later "data:" in the page's own text ends nothing. In a page in base64 the `data:` of a link and the name of the token's `<meta>` may be
written with references too (`data&colon;`, `pa&#45;token`). The references in its bytes are decoded only when the bytes
hold `srcdoc`, `<meta` (`HOLDS_NAMES`), `data:` or a reference that writes a character of `data:`, a tab or a line break
(`MAY_DECODE_TO_DATA`), which the bytes of an image seldom do. References are decoded before tabs and line breaks are
taken out, as a browser does. A `data:` page may be in UTF-16 or ISO-2022-JP, the encodings that do not write these names
in plain ASCII. Its bytes say so, not the charset it declares, which can be written in many ways: `readingsOf` (`bytes.ts`)
decodes UTF-16 when it finds a tag written in it, and takes out the escapes of ISO-2022-JP, with the Japanese text between
them read as one character. Such text is known only while it holds no byte above 127. A `data:`
document in a frame or an `<object>` is gone by then: the
sanitizer has taken it out.

A page with more than 2,000 elements one inside the other, or more than 20 frames, is refused too, by the first parse of
it (`boundNesting`, `nesting.ts`), before anything is written: parse5's serializer calls itself for each level and
in a new process runs out of stack between 2,000 and 2,500. A captured page has the same limits (`buildFrame`). A browser's HTML parser nests no more than 513;
only a page that a script built deeper can reach the limit. The limits
hold in each frame and template, and, in an imported file, in a `data:` page that names the token. All of these share one more limit, since
parse5 looks through the open elements for each tag: each element, and each end tag that closes nothing, counts the
levels it stands below the first 100 (`parseWithin`, `dom.ts`), and a file is refused when they add up to more than 20,000,000 (`MAX_LEVELS_IN_ALL`). That is
12 frames of 1,900 levels, or some 48,000 elements at the bottom of a page of 513, and a few seconds of work.
A captured frame that also has a `srcdoc` is read, and counted, twice, so `save` takes 6 such frames of 1,900.
Above 513 the page gets no reader copy, with a warning (`tooDeepForReader`, asked by `makeReader`):
Readability's time grows faster than the square of the depth.

`dropLinkCredentials` (`page-url.ts`) reads a URL attribute, and `data-href`, `data-url` and each of `LAZY_SRC_ATTRIBUTES`, as a browser does,
without tabs and line breaks, and takes out
every user name and password of the page's host. In any other attribute `dropTextCredentials` leaves what looks like a
sentence: words between the `https:` and the `@` with white space in them, no `name:password` and no path or query after the host
(`isLoginInText`). A host name reads as a sentence too when white space and a
word follow it, also after a port and any punctuation marks, a backtick or `>`, as in `a.test:8080" or`, or, with no
port, after `.,;:!?)]`. `dropCssCredentials` reads each URL in a stylesheet
with its escapes undone, and writes it anew only when it took a user name or password out.

That same sanitizing pass runs `secretCleaner` (`set-aside.ts`), which takes the values of secret fields out of
the page, each `srcdoc`, each `srcdoc` set aside and each `<template>` in them, before anything is stamped or read
for the reader copy and `meta.json`. It calls back for each field that held a value, and the warning gives that
count. A secret list loses its `selected` marks, and any text or comment straight in the list or in one of its groups. `sourceSha256`
is still the hash of the file as it was given, so importing it again is refused.

`capture` and `importHtml` share `makeReader` and `describePage` (`describe.ts`) for the reader copy
and `meta.json`. A page without a reader view is named by its title: the live page's, or in an
imported file the first HTML `<title>` (`documentTitle`), never an SVG's; without one, by its URL,
less a login in an address inside it (`listedUrl`, `nested-login.ts`), in the reader copy's heading too. A title the page wrote stays, even when it is such an address.

## The library (`packages/library/src/`)

- **Where** (`resolveLibraryDir`, `layout.ts`): `--library <dir>`, else `$PA_LIBRARY`
  (`LIBRARY_ENV`), else `~/Archive/pages` (`DEFAULT_LIBRARY_DIR`).
- **Folders** (`captureFolder`): `YYYY/MM/<slug>-<id>/` in the UTC month of capture, `slugify`
  of the title. A capture time outside the years 1000 to 9999 (`captureDate`, `import.ts`) is no
  time: a SingleFile header's or a stamp's is replaced by the file's own, and `captureFolder` and
  `meta.json`'s check refuse one, since the scan reads four-digit year folders only. A folder without `meta.json` is an unfinished capture and is passed over
  (`scanLibrary`, `listCaptureFolders`, `readCaptureFolder`).
- **Addresses**: a `url` that `pageUrl` refuses keeps the page out of the index (`checkUrl`). A `canonicalUrl` is resolved against `url`
  and checked by the same rule where a row is written (`listedCanonical`, `indexEntry`), as is the address read without `url`; one that is refused is left out of the
  row and the page is listed. So is one with a login in an address inside it, written or percent-encoded, or before any scheme (`hidesLogin`, `packages/core/src/nested-login.ts`).
  A `url` with such a login inside it is listed, and compared with other pages' (`urlKey`), without that login (`listedUrl`); a re-capture asks for the one in `meta.json` (`savedFrom`, `packages/server/src/api.ts`).
  A login with no scheme inside another address (`https://archive.example/name:password@site.example/`) looks like any path and stays. `meta.json` is not changed.
  A stored title that is an address with such a login is listed and searched without it (`hasUrlAsTitle`, `readCaptureFolder`), unless the HTML `<title>` or a title `<meta>` of `archive.html` says the same (`namesPage`, `text.ts`): then the page wrote it. The folder keeps its name. When `meta.json` is read a second time before its page is listed, this is looked at again, as the title may have been changed (`withMeta`, `layout.ts`).
  An `@` after a site and a blank or a slash (`https://site.example by: @name`), after the quote that ends an address, or in the next field of a query, is no login; `first.last:12+34@` can be read both ways, and is taken for one.
  So can a site, a `+` or an encoded slash, and a later `:` before the `@` (`https://site.example+at+10:30+@name`). An address with ten or more logins one behind the other is listed as its site alone.
  `http` or `https` and a colon start a next address only before a slash, or after a blank, a `(` or a mark that parts a text (`NEXT_ADDRESS`); anywhere else they are part of a login (`secretHTTPS%3A123`).
  A user name can begin with `)`, so a text such as `(https:) by @name` is cut as well, and listed as `(https:name`.
- **Index** (opened in `db.ts`; the file found, judged and set aside in `index-file.ts`; the schema
  and row writes in `schema.ts`; its version in `shape.ts`; the rebuild in `rebuild.ts`): `library.db` (`DB_FILE`), a pages table and an FTS5 table (`TEXT_INDEX`) over
  title, byline, site and text, and a second one (`UNSPACED_INDEX`) for text without spaces. It is never the record: `rebuildIndex` (`pa reindex`)
  builds it again from the folders, and `ensureIndex` does so on open when it is
  missing, outdated (`SCHEMA_VERSION`) or damaged and known to be ours. A build keeps the number of folders it left out, links that lead nowhere among them (`unreachedFolders`, looked for before the folders are read and again in the transaction that puts the new index in; one that leads somewhere again, or is gone, by the second look counts only if a folder under it is not in the new index, `stillUnreached`), and no name of one,
  in `pages_left_out`, in the transaction that puts the new index in. An open says it on stderr, with the advice to run `pa reindex` (`tellLeftOut`, `left-out.ts`), when it was not said yet or
  was last said 24 hours ago or more (`TELL_AGAIN_MS`), and notes the time after that, so a process killed in between, or one that finds the index locked, not writable or written by another connection since it read the number, says it twice and never loses it; a reindex, which names each folder, notes the time when its report is ready, unless another connection wrote to the index since it put its own build in (`markTold`): that can be another build, whose folders the report does not name.
  Before it is said the folders not listed and not being saved are counted again: the folders are read first, then the marks of running saves, then the rows, and a folder gone by then is passed over, so a save that starts or ends and a page that is deleted meanwhile are not counted. When there are none the number is deleted, unless a folder is still being saved (that save can yet be killed), a year, month or page folder is there by name but cannot be reached before or after the count, as a link to a disk that is not mounted (`unreachedFolders`), or another connection wrote to the index meanwhile. Such a folder that cannot be reached both before and after the count, and holds no listed page, is named in a warning of its own, with the advice to connect the disk; when it holds a listed page, the index is taken to have been built with the disk there, and nothing is said of it. A link counts as one folder, as the pages behind it cannot be counted: when more folders are found unlisted than the build left out (the disk is back, or a folder was put there since), the warning says "at least" the number of the build. A build does not keep the rows of a folder it cannot reach: they may be of another schema version, or of pages deleted since. It is said on stderr only, so a command's `--json` and the server's answers stay as they are. An index carries
  `APPLICATION_ID`; a readable `library.db` without it is refused, its contents unchanged
  (SQLite may still fold in a journal or write-ahead file left beside it), unless its
  application id is 0 and it either holds exactly the tables of an index made before the id, or
  holds nothing and has `user_version` 0 (`assertOurs`, read in one transaction, on open and
  again inside a rebuild). Another version of `pa` can rebuild the file in place while it is open, so `run` asks the version
  before each use, unless the index is locked then, and what lists, searches or changes pages asks again in the
  transaction that reads or writes (`reading`, `indexEntry`, `removeIndexed`, `setIndexedTags`), and so do the smaller reads
  of a save, a delete, a tag change and a reindex, and the merge that clears removed text (`clear`, `erase.ts`). One read does not (Review.md row 103). Rebuilds go upwards only: an index of an earlier version is
  built anew and the use, or the open, starts again once (`OutdatedIndexError`, `run`, `bringUpToDate`); one that meets
  such an index again after that is refused. One of a later version is refused, on open, while open and by a reindex,
  with what to do in the message. If each built the index as it knows it, two versions
  used in turn would build it for ever. Versions with a `SCHEMA_VERSION` up to 5 do not refuse: one of them that opens the
  library still builds its own index, and the next use by this version builds it again. Before SQLite opens the file, `assertMayOpen` reads its header: one
  that is not SQLite's, or that names another application id, is refused with its side files
  untouched, since SQLite can play a journal into a file it cannot read. A header of zeros goes
  on to SQLite, as the first build can write other pages before that one, and so does an
  application id of 0: SQLite may then delete side files that are not its own before the file is
  refused. A side file with no `library.db` stops the open (`findOrCreate`), as SQLite deletes a
  journal or write-ahead file it finds beside a new one. Only `findOrCreate` makes that file, right
  after it looked for side files, and it looks again for a quarter of a second before it refuses,
  since another process may be making or moving the two. A side file put there by another program
  between that look and the making of the file is not protected. SQLite is told to open a file
  that is there, never to make one, and one moved away before that is looked for again. Nothing
  may open a library while its own process has a transaction open on the same one: closing the
  header read drops that process's locks. An index that SQLite cannot read or reports as corrupt is never deleted:
  `setAside` says so on stderr, then renames it, side files first, to `library.db.bad-<birth
  time>-<inode>`, if it is still the file that failed (by inode) and its header carries
  `APPLICATION_ID`, or carries 0 and the file was opened as an index made before the id, or a
  set-aside of it was cut short (known from the kept file names alone); a header that shows
  neither is refused, and a file that has since been replaced is left alone and opened. It holds
  a write lock on `library.db.lock` meanwhile, so two processes cannot move each other's file,
  and the name is the file's own, so a run cut short is finished by the next open, which finds a
  kept side file under that name (`isHalfSetAside`). A kept file is never overwritten. An open
  library runs every query through `Index.run`, which opens `library.db` again when another
  process has replaced it, and sets it aside and rebuilds when a query finds it damaged. FTS5
  reports some damage with the code of a mistyped query (`SQLITE_ERROR`), so after that code, here
  and on open, a fixed read of the two text tables decides (`hasBrokenText`): only an index of ours with a
  text table that is there, is an FTS5 table and fails that read too is damaged. A
  current index is opened with no lock (a read-only command never waits for a writer; one that still has to be cleared, see below, is cleared only if
  the lock is free). A rebuild
  (`rebuild`) scans the folders and builds the new index in a temporary database of SQLite's own, attached to the same
  connection as `beside`, with no lock on `library.db`, so nobody waits for the long part. (It first takes the write lock
  for a moment, so nothing is built when that lock cannot be had, or when another process has built the index meanwhile.) Then it takes the write lock,
  reads each folder's `meta.json` again and brings the new index up to date (`lookAgain`, `catchUp`): a tag written
  meanwhile is kept, a folder that is gone is dropped, and a page the old index lists that the scan did not see is added.
  Last, in that same transaction, it copies the tables over the old ones (`copyIndex`; each text index by its five
  underlying tables, so no text is parsed twice). A process killed at any step up to there leaves the old index, and nothing to
  clear up: the temporary file has no name. `library.db` stays the same file: were a new one renamed onto it, a writer that
  waited for the lock of the old file would hold a lock that keeps nobody out. SQLite guards the underlying tables, so
  the copy runs in `unsafeMode`, and nothing may read the new text index before it is whole, since FTS5 remembers what it read.
  The old tables are renamed and dropped at the end, since dropping them first kept savers waiting
  longer (2.8 and 5.3 s against 1.0 to 2.6 s, with about 3,000 pages); a table that cannot be renamed, such as a
  text index too damaged for it, is dropped at once (`putAside`). They are not overwritten there (`secure_delete` is off
  for the copy): `VACUUM` writes the file anew right after, which clears them and gives their space back. `legacy_alter_table` is on meanwhile, so a view someone added to the file stays as it is.
  What is removed is also overwritten (`erase.ts`): `secure_delete` is on for every connection, and both text indexes have
  FTS5's own `secure-delete`, without which they keep the words of a deleted row and only mark them. `clearOnce` cleans
  an index that lacks that option (`optimize`, `VACUUM`), then sets it, so the option also says that the file is clean. These are several transactions, so the option
  is not set when `data_version` shows that another process wrote in between. It runs after a rebuild,
  on open without waiting for a lock, and before a delete; when the index is busy, the disk is full or another program writes to the index in between, it is left for the next
  of these, and a delete or `pa reindex` warns; an open that builds the index says nothing, since the next open tries again; a delete that finds the index busy fails there, since it needs the same lock.
  `emptyLog` empties a write-ahead log after a delete, a tag change and a rebuild, on open and before a save. A `VACUUM` at each delete would
  clear what Review.md 96 names, but keeps every reader out while it writes the whole file.
  Every write (`indexEntry`, `setIndexedTags`, `removeIndexed`,
  the copy of a rebuild) takes the write lock before it reads (`BEGIN IMMEDIATE`) and waits
  `BUSY_TIMEOUT_MS` (10 s) for it, so `pa save`s run side by side take turns: a transaction that
  read first would fail at once, as SQLite will not wait to make a read a write while another
  process holds the write lock. That wait stops the whole process, so `Library.inTurn` waits
  first without stopping it: it tries the lock every `TRY_LOCK_EVERY_MS` (50 ms) and gives up with
  SQLite's own busy error after `BUSY_TIMEOUT_MS`. The writes given to it in one process run one at
  a time, in the order they came, so a save that is sent after a delete sees the page gone. The server
  gives it each tag change and delete, `store` the listing of a page it has written, and
  `refuseIfStillListed` the second look for a page that is saved again: when that wait runs out it looks once more
  without the lock and without waiting, and the page is stored if the listed one is gone by then, after a wait of its own to be listed. Review.md 83 has what still stops the server.
  `Library.withVersions` reads a page and its versions in one transaction, so the two agree. The index uses SQLite's default rollback journal (a
  `library.db-journal` beside it only while a write is open), not WAL, whose `-wal` and `-shm`
  files and shared memory a network share or a read-only volume does not give. The indexed text
  is the reader copy's article, or the archive's visible text when there is no reader copy
  (`readerText`, `archiveText`, `text.ts`; capped at `MAX_TEXT`, 2 MB). A space goes before and after
  each element that ends a word (`BREAKS`: the block-level ones, `br`, ruby text and form controls, and
  every custom element, whose display the markup does not tell; for ruby text over text without spaces see Readings) and nothing around any other, so a word
  with a tag inside it stays whole. The walk keeps its own stack, so a deeply nested page is read too. The two private-use
  characters the server's snippet marks are made of (U+E000, U+E001) are never indexed
  (`indexEntry`): an icon font draws its glyphs there.
- **Search** (`search.ts`): `toFtsQuery` turns words into an FTS5 query (all words, `word*`,
  `"phrases"`, `OR`, `NOT` between two words); a stray `OR` or `AND` is dropped, but a `NOT` with
  no word on each side is a `QueryError` (dropped, it would search for what it was meant to
  exclude), and words mode has no `-word` exclusion. With `raw`, any `SQLITE_ERROR` the `MATCH`
  raises is a `QueryError` (the query is its only user input). A NUL character in either is a
  `QueryError`: SQLite would cut the query there. FTS5 joins words before it applies a `NOT`, so
  `withExclusionsLast` puts what is excluded at the end of its `OR` group.
- **Text without spaces** (`unspaced.ts`): FTS5 takes a run of Chinese, Japanese, Thai, Lao, Khmer or
  Burmese as one word. A page with any such character is therefore also in `UNSPACED_INDEX`, each of
  those characters, with its signs, a word of its own (`spread` puts U+001F around it, `closeUp` takes it out of a snippet),
  and `spreadQuery` makes a run in the query a phrase of them. `wordMarks` keeps the vowel and tone signs of
  the scripts that have them. `NEAR` in a `--raw` query counts these words too. A page that is in both is judged by the second. For a query without such
  characters it keeps the score and snippet of the first, so the pages for a word of a spaced language
  come in the order they had; a Latin word inside such text (`新しいiPhone`) is an extra hit.
  The scores of the two are on different scales (a word most of the second's pages have scores near 0 there), so
  a hit of the second gets the score of each word on its own, multiplied by how rare the word is in the first over
  how rare it is in the second (the rarity of `bm25`), and the sum of these. A word with such characters is counted
  in the second alone, and a word after `NOT` not at all. A `raw` query is not split: it counts as one word, whose
  rarity is never below 1 when it has an `OR` (its words are each rarer than the pages found together).
  Snippets are made for the pages that are returned only, in one pass over each index.
  The trigger `pages_unspaced` takes a deleted page out of the second index also when an earlier version, still
  running, deletes it; a page that one saves is not in the second index until a reindex.
  Kana and a voicing mark written as two code points (か and U+3099) are put in the second index, and in a query, as the one they make, with
  U+0331 after it: FTS5 leaves that mark out of the word but keeps it in the word's place, so `closeUp` gives a
  snippet the two code points back.
- **Readings** (`collect`, `text.ts`): the `<rt>` of a `<ruby>` over a character of such text is put after the block it is in, and
  its `<rp>` is left out, so `<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>の本` is indexed as 漢字の本 かんじ and found by either.
  A word written partly over a reading (`<ruby>食<rt>た</rt></ruby>べる` as たべる) is not. The reading of a word in
  Latin or Korean letters stays right after it.
  Measured on 3,000 made-up pages (27.6 MB of text, 1,200 of them with such characters), SQLite tables alone:

  | Index | Size | Build | One save | `東京` |
  |---|---|---|---|---|
  | the first only | 44 MB | 1.0 s | 1.3 ms | not found |
  | **and characters, those pages** | 67 MB | 1.4 s | 2.4 ms | 1.0 ms |
  | and pairs of characters, those pages | 83 MB | 2.0 s | 2.9 ms | 1.5 ms |
  | and trigrams, those pages | 80 MB | 2.2 s | 4.0 ms | 16 ms |
  | and trigrams, every page | 145 MB | 5.3 s | 2.7 ms | 31 ms |
  | characters in the first, no second | 55 MB | 1.3 s | 2.2 ms | 1.0 ms |

  A trigram index cannot match fewer than three characters: the times above are a `LIKE` over all its text, with no
  score or snippet. Pairs give broken snippets. Characters in the first index change the average
  length its scores are made of: 1,480 of 1,683 pages for one English word changed places.
- **Filters**: `searchPages` and `listPages` take
  `Filters` (site, tag, since, until, all, limit; since and until are a UTC day or an instant);
  `findPage` takes an id or a unique prefix, and looks the page up by its address in the view of versions, which numbers
  every page when asked by id alone. `listFacets` counts under a site what its filter
  lists, so a page with a name counts under its host too when the host is listed.
- **Versions** (`versions.ts`): captures of one URL (`urlKey`: the fragment ignored) are its
  versions, numbered from the captures' URLs and times, and within one millisecond first the copies `importHtml` warned were edited or cut short
  (`is_whole` in the index, from the `warnings` in `meta.json`: `isWhole`), then by id, every time they are read
  (`VERSIONS_VIEW`, `versionsOf`, `previousVersion`), so a rebuilt index numbers them the same.
- **Errors with a next step** (`LibraryError`, `errors.ts`): a save, tag change or delete that
  stopped halfway, or that the library refuses over the state of a folder, and a page opened from a folder that is not one of the library's, mostly throws one with a
  `kind`; an index that is still busy (`isBusy`) when nothing has been changed gets a 503 that says to try again; an index of another version of `pa` (`IndexVersionError`) gets a 409 with its own message, which names no folder; any other error, such as a folder it may not write in, gets the fixed 500 (`answerError`). Its
  message is what the command line prints. The server prints the error, folder included, and answers
  with a status and a fixed text for the `kind` (`TO_DO`, `api.ts`): 409 when the library refused and
  changed nothing, 500 when something was left half done. A page saved already stays a 409, with the
  text for its tags when they could not be changed or listed. A save that failed because its folder cannot be reached has a text of its own that asks for the disk
  (`isAway`, `TO_DO_AWAY`). When the index was of another version, the message and the
  fixed text give that reason in place of the advice to run `pa reindex`, which a newer index refuses too (`whyAndWhat`, `shape.ts`; `answerTo`, `api.ts`).
- **No library**: `openLibrary` with `mustExist` refuses a folder with no index, no mark and no `meta.json` in a capture folder (`isLibrary`, `layout.ts`) and makes nothing in it; the message names the links in it that cannot be reached, if it has any (`whyNoLibrary`, `left-out.ts`), or the folder itself when that is such a link (`whyNoRoot`, `linked-folders.ts`).
- **Writes** (`openLibrary`, `library.ts`; listing and settling saves in `saves.ts`, deletes in `deletes.ts`, tag changes in `tags.ts`,
  the names of the `.saving-*`, `.tagging-*`, `.deleting-*` and `.deleted-*` files, built and parsed, in `mark-names.ts`,
  finding and erasing those files in `marks.ts`): `add` writes the folder first (`writeCapture`), then
  indexes it (a folder it cannot finish is erased again; an index write that fails says `saved to <dir>, but not indexed (...): pa reindex
  adds it`, or `not saved: <dir> is gone, ...` if another process erased the folder meanwhile (`whyUnlisted`). When the folder is behind a link that leads nowhere or may not be read, the message gives that and the remedy (`whyUnreached`, and `whyAway` for a page already written, `linked-folders.ts`) in place of the error, as it does when the folder of the library itself is gone once the page is written: a folder not yet written is not saved, and one written by then keeps its `.saving-` files, so that it is settled once the disk is back, unless another process settled it before (`undoWrite` says it when part of the page can be left on that disk); when the marks described below cannot be erased either, the error stays the one of the save, `eraseMarkQuietly`). An import
  first looks for the page in the index, so a page saved already is refused with no new folder written (the tags given with it are added to that page, as below). While `add` runs, a file `.saving-<id>-<pid>` in the library's root names the folder, and for a save or an import
  `.saving-<id>-<pid>.json` beside it holds the tags it began with (`had`: those of the version it began from, `own`: those given with it, `from`: that version's id, `fromDir`: its folder then, `fromAt`: when it was captured); both are
  flushed to the disk before the folder is made, and
  removed once the page is listed. The tags have a file of their own because an older release of page-archiver reads the first file as a folder's name and
  nothing else: it lists the page with the tags in its `meta.json` and leaves the `.json` file, which the next settle erases once its process is gone (`eraseOrphans`). One that is left means a killed or failed save, and is settled when a killed delete
  is, after it: on open and before each save or import (`settleAll`), the oldest capture first and none after one that found the index locked; a reindex
  settles saves once the index is rebuilt, so that it knows every older copy (`settleSaves`): a folder with a
  `meta.json`, which is written last, is indexed; without one there is nothing to list (unless it is behind a link that leads nowhere or may not be read, `waitForFolder`, when the file is kept and reported), and the file
  is removed unless its process still runs. When the file does not name a folder that is there, as when it was only half written, the folder is looked up by the id at the end of its name (`markedFolder`). A `.saving-` file whose folder's `meta.json` cannot be read or names another
  page is kept, and each reindex reports it, and its folder, unless its process still runs. A folder whose save started during the reindex is not reported either, whether the save is still running, has listed its page or has failed and erased the folder. `pa reindex` opens the library with
  `settleOnOpen: false`, so that no save is settled before the rebuild. A save is indexed in one write transaction that first looks for
  a listed page with the same URL and `sha256` or `sourceSha256` (`listSaved`, `listedTwin`). Such a page counts as the kept copy only if its folder is in place and holds `archive.html` and every file of the new folder, except hidden and temporary ones: a file `meta.json` gives a size for has that size, none of the kinds a save writes is empty (`holdsFile`), and a file of any other name is the same in both, byte for byte. The URL and the hash are also checked in the `meta.json` of that folder, which must be one that a reindex lists (`readListableMeta`). If none counts, the new folder is listed as a page of its own, so the only screenshot, PDF or MHTML copy of a page is never erased; if there is one, the
  new folder is renamed to `.deleted-<id>-<time>` and erased, and the save is refused
  (`AlreadySavedError`), so two imports of one file at once are stored once. Tags given with the refused save are added to the listed page, and the
  error says so if that fails, or, when that page's `meta.json` holds the tags and only the index lacks them, `tags saved, but not indexed (...)` (`whyUntagged`). Only when the new folder is on another disk, so that the rename fails with `EXDEV`, does the save succeed: the folder stays and is listed as a page of its own, as erasing it in place could be cut off half way, and the listed page keeps the tags it was given. If the transaction fails after the rename and the folder cannot be renamed back, the error says why and, to the process that is saving, that the next command erases the copy (`returnCopy`); the listed page is then given the tags of that save, and if that fails too the error says that they were not added, and to which page (`withTagsOf`). The error stays the same when the save's own marks cannot be erased after it. When they cannot be erased after a save that is listed, the save has succeeded: a warning (the server's 201 and the CLI's exit status 0 stay) says that the page is in the list, names what is left (`endSave`) and says that a reindex erases it; `importFile`, which returns only the page, prints it after `warning: ` and the file's name. A reindex that cannot erase it either says that its page is in the list and names what is left, also while the process that saved it still runs, and then with the advice to stop `pa serve`; a `.json` file left alone is named only once that process has ended, as a save writes that file first. Neither stops the reindex. The same transaction names the version numbered before the new one in its `versionOf`, and gives it the tags of the version before it as it is
  then (for a capture the latest one listed, however it is dated), read from that one's `meta.json`, or from the index when that cannot be read or names another page, plus the tags given with the save and those the new folder gained since the save began, less those it lost (`carryOver`), and writes `meta.json` again. `meta.json` stays as the save wrote it, with the tags it began with, when the version it began from is not in the index but has a folder, or may have one that cannot be reached: a link that leads nowhere at or above `fromDir`, or any when an older release wrote the file without it (`mayBeAway`). But when the version whose tags it would take is listed and dated after
  the one it began from (`fromAt`), that one is the nearer of the two whatever the disk holds, so its tags are taken as usual, beside those the page began with (`hadFirst`, which a second try does not change) if the list does not show it as a later version of that one (`isLaterVersionOf`): it never had them, or a version between the two is gone from the list, and then a tag is kept rather than lost; `versionOf` changes only if the version just before the page is dated so too. A save that is listed
  later, by settling its `.saving-` file, goes the same way, with what the `.json` file holds: tags changed since on the version before it, or on the page itself, are kept as they were changed. It takes the tags of the version just before it, or of the one it began from if that is dated later; only while its process still runs does it take those of the latest one, as that process would (`fromLatest`).
  Unless it takes the latest one's, it takes those of the one it began from when both were captured in the same millisecond, whichever of the two is numbered first; a save listed by its own process
  that began from none of that millisecond takes those of one listed meanwhile.
  `carryOver` writes the outcome to the `.json` file before `meta.json`, as `next`, and in place of what it began with after it (`lost`: the tags taken off the page), so it can run again if the transaction fails or the process is killed: `next` holds as soon as `meta.json` has its tags. The new `meta.json` is first written under the temporary name `next` gives (`staged`) and then renamed (`writeStaged`), so `next` holds once no file has that name, whatever tags were changed since; a `next` with no such name, from an older release, holds while `meta.json` has exactly its tags. When it runs again, it starts from the one of the two that holds, so that a second kill loses nothing either. The page keeps the tags and `versionOf` its `meta.json` holds when there is no such file, when it cannot be read, and when the version it began from has a folder but is not in the index, as after a reindex that could not read it. A save with a `.json` file, settled or listed by its own process, that turns out to be a copy of a listed page gives that page the tags of its own that its `meta.json` or the index lacks, in a transaction before the one that drops its folder, so neither a failed commit nor a kill loses any of them. The `.json` file says which tags that page was given or had already (`given`), and which it is being given, under which temporary name (`due`, which holds as `next` does), so a tag taken off that page after a kill is not given to it again; a copy killed before that is written still gives its tags. When that page cannot be tagged, a save listed by its own process drops its folder all the same and its error says so, and a settled one keeps its folder and its `.saving-` files. A save listed by its own process also drops its folder when that page has its tags and only the `.json` file cannot be written again to say so; a settled one keeps it. A process that settles a save as a copy while that save still runs leaves the `.json` file, so that the save knows its tags were given (`wasGiven`) and does not give them again; it goes when the save ends (`endSave`), or with `eraseOrphans` once its process is gone. `endSave` erases the `.saving-` file, then its `.json`, and last a new `meta.json` that was written under its temporary name and never renamed, in either page's folder: the other way round, a kill in between would make a change that never happened look done. `tag`
  refuses a page whose folder is not one of the library's or whose `meta.json` names another page, and changes nothing (`heldMeta`); otherwise it
  reads `meta.json`, writes it (`writeAtomic`) and updates the index in one write transaction (`changeTags`), so two processes tagging one page
  both keep their tags; a failure once `meta.json` is written says `tags saved, but not indexed (...): pa reindex lists them`. An empty file
  `.tagging-<id>-<time>` in the library's root, written before `meta.json` and erased once the index is committed, says that the two may differ. One that
  such a failure or a kill leaves is settled after the saves: the index takes the tags `meta.json` holds (`settleTags`). It is kept while that `meta.json` cannot be read or names another page, or the folder the index names is not one of the library's, and erased if the index no longer has the page. A reindex reports it only when the index cannot be written, as while another process has it locked; an index found damaged
  there, or by the settling of a save or a delete (`isIndexFault`: damaged, or an I/O error, which is what a file that another process moved away gives), is set aside and built again like any other. An I/O error of an index that is still in its place ends the reindex, and so does an error in the settling of a delete that made the index undo the whole change. `pathOf` and
  a rebuild refuse or pass over a folder name from the index that is not one of the library's (`isCaptureDir`).
  `openPath`, which `pa open` and the server's `/archive/` read a page's files through, also refuses a folder whose `meta.json` names another page (its `id` alone is read, so damage elsewhere in the file does not matter), or gives no valid id while the folder's name does not end in the page's id (`page-misplaced`). `remove` checks
  by `meta.json` that the folder is the page asked for. A renamed folder is looked up by its id; if
  none holds it and the `meta.json` of some capture folder cannot be read, if that of the folder the
  index names or of one named after the id cannot be read, or if more than one folder holds it, the
  delete is refused; if none holds it and all can be read, only the rows go, unless a year, month or page folder cannot be reached, as a link that leads to no folder or one that may not be read (`refuseIfAnyUnreached`,
  `linked-folders.ts`, with the walk a rebuild uses, `unreachedFolders`): the page may be on a disk that is away. The links are looked at before the search and again after it, and one that led nowhere either time refuses the delete, as its disk can come back or go while the folders are read. If that is so on the way to the folder the index names, the delete is refused before any other folder is looked for (`refuseIfUnreached`), as a copy found elsewhere would not be all of the page. A page behind a linked year or month folder is deleted where it is, and the link stays, but a delete is
  refused when the link leads into another library, one with its own index (each link on the way is looked at, `isInAnotherLibrary`), or to another disk, where the folder cannot be renamed into this library (`moveAside`), and when the rename fails for another reason, as in a month folder that may not be written to. It is refused too if a
  `.deleting-*` folder named after the page has a `meta.json` that names another page or cannot be
  read, or if one named after another page holds this one. Each of these refusals says what to do next: repair a
  folder that cannot be read or move it out of the library, leave one of several folders that hold the page, or move a
  mislabelled `.deleting-*` folder to the place a save gives its page (`moveHome`), to a
  free name beside it when that place is taken, or out of the library when the folder the index names, or the
  place a save gives the page, already holds it with its whole archive; for a link, connect its disk or repair or remove it, delete the page in the other library, or move
  the folder out of the library. For a folder that a save is still writing, the advice is to wait,
  or to treat it as one that cannot be read if no save is running (another program can have the process id of a save that died). A reindex gives the same advice for a folder it
  skips because it cannot be read, holds another page, is in the way, or is the second one of a page. In one
  write transaction it renames the folder to `.deleting-<id>-<time>`, which the scan never reads,
  and drops its rows. If that fails, the folder is renamed back, before the lock is freed unless
  SQLite has already rolled back. Moving it back, here or when a cut-off delete is settled, names the link that leads nowhere, the disk or the failure that prevents it, and leaves the files in the `.deleting-*` folder (`moveBack`). Once it is committed, the folder is renamed, under the write lock,
  to `.deleted-<id>-<time>` and erased, or deleted again if another process has listed the page
  meanwhile. Apart from the folder of a save that failed, only a `.deleted-*` folder is ever erased: the index can be rebuilt at any time, so a
  page missing from it proves nothing. The page is looked up once, and each of the two steps then goes
  through `Index.run` by its id: a step that meets a damaged or replaced index runs again on the new
  one, after its folder was put back and listed there. What a killed delete left is settled by the
  next open (unless another process is using the index), by an open library that opens the index
  again, before each save or import, or by reindex: `.deleted-*` is erased, once the row of its page is gone
  if that page has no folder (both stay while that folder is behind a link that leads nowhere or may not be read); `.deleting-*` is indexed if the index has lost it and then, once that is
  committed, put back, or erased if the same page (URL, and `sha256` or `sourceSha256`) was saved again meanwhile and the kept copy holds all its files, as above. The erased page leaves the index first, if that still has it, as when the process was killed before the commit; then the kept copy takes the tags it lacks (`passTagsOn`, with a `.tagging-` file as for `tag`), and only then is the old folder erased. When the tags cannot be written, the old folder is kept, and the reason names both folders, the cause and what to do (`yieldTo`): put the cause right, or move the old folder out of the library if its tags can go, then reindex. One that cannot be put back,
  or whose `meta.json` can be read and names another page, is kept and each reindex reports it, until
  the cause is fixed.

## The server (`packages/server/src/`)

A running server's `close` refuses new requests (503), waits up to `CLOSE_WAIT_MS` for those that are
running to finish and be answered, then cuts the connections and closes the library it opened. It
returns how many saves and re-captures were still running then (`cutOff`), and `pa serve` prints that number unless it is 0.
Its captures run with `keepOnSignal`, or Playwright would close the browser, and on SIGINT end the
process, as soon as the signal comes. `pa serve` exits when `close` is done, or at a second signal (one
within `SAME_STOP_MS` of the first is the same stop, sent on by a launcher such as `npx`), and
Playwright then ends a browser that is still open.
`startServer` (`index.ts`) listens on `DEFAULT_HOST` (`127.0.0.1`) only, on `DEFAULT_PORT`
(47320) unless told otherwise, with a write token of 24 random bytes in hex (`newToken`).
An error of a request that has no answer of its own is printed whole, stack and cause, without control characters (`printableLines`).
`createApp` (`api.ts`) refuses (403) any request whose `Host` is not exactly the address and
port the server bound (`127.0.0.1:<port>`, from the listener's `AddressInfo`), so a page at a
public name that resolves to 127.0.0.1 (`127.0.0.1.nip.io`, DNS rebinding) cannot read the API or
the token page; `localhost:<port>` is refused too. On port 80 the address alone
is accepted as well, because browsers leave `:80` out of the header. Some spellings never reach it: `@hono/node-server`
answers `127.1:<port>` at a port below 1000 or above 59999 with 400 ("Invalid host header"). Every write needs `Authorization: Bearer <token>`. The reader UI is
served under `UI_CSP`. Archives are served by `archiveResponse` (`serve-archive.ts`) with
`ARCHIVE_HEADERS` (`ARCHIVE_CSP`, `nosniff`, `no-referrer`, `no-store`) at
`/archive/<id>/original|reader` (`VIEWS`), and the UI shows them only in an
`<iframe sandbox="">` (`Copy`, `ui/src/Viewer.tsx`), loaded again when a clicked link has taken the
frame away. `Copy` asks the server for the copy before each load (`mayShow`, `ui/src/api.ts`) and makes the frame only when the answer is a good one; for any other it shows the
server's words as an alert outside the frame, with a button to try again; opening the same page again asks again too, and leaves a shown frame as it is. Only the status of that answer decides, so nothing in a saved page can bring the message up. `App` (`ui/src/App.tsx`) holds the query and the open page. The hooks are in files of
their own names beside it: `useList` reads the list, `useFilters` reads the sites and tags to choose
from, and `useJobs` keeps the running job of each page, so a reply that comes after another page was
opened refreshes the list and leaves the open page alone. One `Viewer` stays for all versions of a
page (its `key` is the page's `jobKey`), so a tag typed during a re-capture is still there, with the
focus, when the new version opens; until that version is loaded, the controls that change the page are
off. A tab keeps the token it was loaded with. After a restart of `pa serve` its writes get a 401,
which the UI words as a call to reload the tab (`RESTARTED`, `ui/src/api.ts`); nothing hands out the
new token but the page itself.

## The extension (`packages/extension/src/`)

`saveTab` (`save.ts`): `snapshotTab` injects `CONTENT_FILES` (the serializer IIFE and
`content.ts`) into every frame; `createContentApi` (`content.ts`) marks child frames
(`FRAME_ATTRIBUTE`) and snapshots each frame (after `document.fonts.ready`, at most
`FONTS_CAP_MS`, as core's capture waits); `buildTree` (`tree.ts`) rebuilds the frame tree;
`fetchResource` fetches each resource from the service worker (host permission for every site,
so no CORS), with the reader's cookies only for the page's own site (`credentialsFor`,
core's `hosts.ts`: the same registrable domain, from the public suffix list in `tldts`); a fetch with
cookies does not follow a redirect (`redirect: "manual"`), and a resource that redirects is
fetched again without them, since the cookies would go with every hop. A page could
otherwise name a resource on the reader's machine or network and have it inlined: `refusal`
(core's `hosts.ts`, shared with `pa save`'s fallback) refuses, before the fetch and again after a redirect, a loopback, private-network, link-local
or unspecified address (`hostClass`: 127/8, `localhost`, ::1, 10/8, 172.16/12, 192.168/16,
fc00::/7, fec0::/10, 169.254/16, fe80::/10, 0/8, ::, the IPv6 forms that carry such an IPv4
address (::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96, 2002::/16), all of 64:ff9b:1::/48, and local names: one with no dot, or
ending in `.local`, `.internal`, `.lan` or `home.arpa`) unless it is the page's own
host, any port (a page served locally keeps its assets on another port), and the library
server (`serverUrl`) by any loopback name unless the page is the server's own; the resolver
sets a refused resource aside with a warning ending `; set aside`. core's `assemble` builds the archive, with
`node:crypto` replaced by a plain SHA-256 (`shims/node-crypto.ts`, `sha256.ts`). `saveTab` checks
the tab's address before the snapshot (`pageUrl`) and the snapshot's own after it (`refuseEnd`),
since the tab may have moved, and refuses a snapshot of another page than the address it was
given (`samePage`, `protocol.ts`: a fragment does not count, unless it is a `#/` or `#!` route). `deliver`
(`server.ts`) posts it to `pa serve` at the address in the popup (`DEFAULT_SERVER`), pairing by
reading the token from the UI page (`tokenFromPage`) before every post, storing it nowhere and
following no redirect, and waiting at most `ANSWER_TIMEOUT_MS`
(120 s); when the server is not there or fails, the archive is downloaded instead (`downloadName`, from the host and the page's own title,
or else its URL less a login in an address inside it, `listedUrl`; never the tab's title, since Chrome gives an untitled tab its URL there, without `http://`, partly decoded and cut in the middle when long)
and counts as downloaded once `chrome.downloads` says it is complete,
but a 400 with a reason is a refusal of the page's own address: `saveTab` reports it and downloads nothing. An
answer lost after the post was sent, or a 5xx, is `unsure`: when the download fails too, the popup
says to look in the library.

`install` (`background.ts`) runs one save per page of a tab: a second request for the same page
joins it and adds its tags, and those that come after the page was sent are named in the result
(`lostTags`). Another page opened in the tab is saved beside it. A request names the page it was made
for, so one that finds its tab closed or on another page is refused (`refuse`). It also says
whether that was a private tab, since a closed tab can no longer be asked. A save not finished in
`SAVE_TIMEOUT_MS` (5 minutes) is reported as failed and aborted: it neither posts nor downloads
after that, though a post already sent may still land, which the report says. The page can then be
saved again.

Chrome stops an idle service worker after 30 s, so a running save calls an extension API every
`KEEP_ALIVE_MS`. Each save has a record in `chrome.storage.session` (`records.ts`), written
when it starts, before its post and when it ends. A worker that starts and finds a save still
marked as running reports it as cut off (`recover`). When the record before the post cannot be
written, nothing is sent. Records hold no user name or password (`withoutLogin`), and `prune` drops
those of pages that need no telling once their tab has left them. A port held open in the saved page starts the worker
again when it was stopped; if that page is gone too, the next event of the extension does.
The popup names the page by the tab's title; one that is the URL, in full or as Chrome shortens it (`shownTitle`), is shown less such a login, and so is a URL in its status line. The popup's Save button is disabled until its handlers are in place, and
Enter in the tags field presses it. The server form is handled from the start, so the browser never
sends it itself; the stored address fills the field only while it is empty, and whether an address
was set is said under the form, apart from a save's message. The popup asks the worker for the page's record (`statusOf`), and is told of other pages of the tab,
or of closed tabs, that were not saved, were downloaded, lost tags or left something on the disk (`newsOf`). It answers with a
`page-archiver:seen` message once it has shown them, so a popup closed too soon loses none
(`markSeen`). Of a save's warnings it shows only their number, and the words of those that name a file or folder left on the
disk (`leftOnDisk`, which knows them by the library's wording), with control characters replaced. `refreshBadge` draws the badge from the records alone, one drawing at a time: a running
save of the tab, then a failure not yet shown, then the page's own record, then `•` for
other news: `✓` and `↓` are only drawn for the page in the tab. The badge is drawn again when a tab
closes and when its address changes, with or without a load (`tabs.onRemoved`, `tabs.onUpdated`;
the host permissions give the address, so `tabs` is not asked for). A tab with nothing of its own
has its badge cleared, not set empty, so it shows the badge of no particular tab. A colour cannot be cleared, so a tab that had
a mark is given the colour of `!`, which the news shown there later must not fall short of. So is a tab whose save ended and
could not be recorded, which would otherwise stay grey. A closed tab's
news goes there, a private tab's never. A private tab shows the badge of no tab only until it is drawn: its popup lists
no news of a normal window, so it is given an empty badge of its own when it is made (`tabs.onCreated`), when the worker
starts (`recover`), when its address changes and when it loads, which makes Chrome forget what the tab was given. `build.mjs` builds into `dist/unpacked.next` and puts it in place of
`dist/unpacked` only when every step has passed.
The extension makes no poster frames: a video saved from Chrome keeps its own poster, or none.

## Limits, as built

- Closed shadow roots, `<frame>`s in a frameset, frames deeper than five, tainted canvases and
  video or audio files are not archived; each one is a warning. A frame deeper than five is left
  empty, its `srcdoc`, if it had one, kept in `data-page-archiver-unfetched-srcdoc` without the
  values of secret fields.
- A resource the site will not give again (an HTTP error, a cap) is not in the archive: it is
  set aside, so an archive opened online does not show it either. The warning and the set-aside
  attribute or comment name the URL.
- The capture (`pa save`'s fallback, and the extension) refuses private hosts by the URL, not the
  address: a public host name that resolves to a private address (`127.0.0.1.nip.io`, DNS
  rebinding) is fetched, since neither the fallback nor the service worker checks the address. `pa serve` refuses such a request by its `Host`, so the
  token page is not among them. A
  resource on another site that needs the reader's cookies is fetched without them, so it may be
  refused and set aside.
- The reader copy needs Readability to find an article; a page without one gets none.
