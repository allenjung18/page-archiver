# page-archiver

Give it a URL (from the terminal, or one click in Chrome on the page you are
reading) and it saves the page as one self-contained `.html` file that
opens correctly offline, years from now, in any browser: styles, images and
fonts inside the file, no scripts, and nothing the page loaded left to fetch (the narrow exceptions are named below). Each save also gets a
clean reader-view copy and goes into a local, full-text-searchable library you
browse in a small local web app. Your archive is a folder on your disk; no
Pocket, no Instapaper, no subscription.

Status: the capture core works from the terminal (`pa save <url> -o <file>`), including
CSS-in-JS and adopted stylesheets, shadow DOM, canvas, form state, iframes and cookie walls,
and `pa save <url> -d <dir>` adds a reader copy, an MHTML copy, a full-page PNG and PDF, and
`meta.json`. `pa save <url>` saves into the library (a folder with a full-text index), which
`pa list`, `pa search`, `pa tag`, `pa open`, `pa reindex` and `pa import` work on, and
`pa serve` opens in the browser to read it. The Chrome extension saves the tab you are
reading, signed in as you are, into the library through `pa serve`.

To try it on your own pages, see [Documentation/TryIt.md](Documentation/TryIt.md).

## Install

Node 22.18 or newer, then from this folder:

```
npm ci
npx playwright install chromium   # the browser pa captures with (once)
npm run build
npm link -w @page-archiver/cli    # puts `pa` on your PATH
```

Without the link, `node packages/cli/dist/index.js` is `pa`. `npm unlink -g @page-archiver/cli`
takes it off again.

## Saving a page

```
pa save https://example.com/article -o article.html
```

Or into a folder, with everything a capture makes:

```
pa save https://example.com/article -d article/ --tag reading
```

| File | What it is |
|---|---|
| `archive.html` | the self-contained page (below) |
| `reader.html` | the article alone, as [Readability](https://github.com/mozilla/readability) finds it in the archive (images already inlined), in a plain script-free page; light and dark follow the system |
| `archive.mhtml` | Chromium's own MHTML snapshot of the live page, taken with the values of secret fields out of its markup (below); Chromium opens it directly |
| `shot.png` | a full-page screenshot at 1280 wide |
| `shot.pdf` | the page printed to PDF (headless only; `--headed` skips it with a warning) |
| `meta.json` | id, url, canonicalUrl, title, byline, site, excerpt, lang, capturedAt, bytes per file, the archive's sha256, for an imported page the sha256 of the file it came from (`sourceSha256`), tags, tool and warnings; its JSON Schema is `META_SCHEMA` in `packages/core/src/meta.ts` |

`--no-reader`, `--no-mhtml`, `--no-shot` (PNG and PDF) and `--no-pdf` leave an extra out.
An extra that fails is a warning in `meta.json`, never a failed save; `meta.json` is written
last.

Options: `--profile <dir>` (a persistent Chromium profile, for pages behind a login),
`--wait-for <selector>` (a client-rendered page's content), `--dismiss <selector>`
(repeatable: cookie or consent buttons to click first), `--no-default-dismiss` (do not
click the built-in list of common consent-manager reject/accept buttons), `--headed`.

What a capture does: loads the page in Chromium (1280x900), records every response body,
waits for the network to go quiet, scrolls to the bottom so lazy images load, then
serializes the live DOM (images as the browser chose them from `srcset`/`<picture>`),
inlines every stylesheet (`@import` chains and `url()`s resolved against each sheet's own
URL) and image as `data:` URIs, removes every script, event handler, `javascript:` URL,
`<base>`, CSP `<meta>`, preload/prefetch hint and `<noscript>`, makes links absolute, and
stamps the file with `page-archiver:*` metas (source URL, capture time, capture id, tool
version, and a sha256 of the file). A resource that cannot be had (the site answers an error, or an HTML
page for an image, a font or a stylesheet, or it is over a size cap) is set aside: its URL moves into a `data-page-archiver-unfetched-*` attribute or a CSS
comment, and a warning names it, so the archive opened straight from disk asks the network
for nothing the page loaded, with the exceptions below. One kind of URL is kept as written: a
string that a CSS substitution (a custom property or an `@property`'s `initial-value`, a `var()`,
`env()`, `attr()` or `inherit()` fallback, an `if()` branch, a custom `@function`) may bring into
an `image-set()`, when the browser got no response for it while the page was saved (an image used
only on `:hover`, a branch the page did not take, or a host that did not answer, say), because
nothing else tells it from a font name or `content` text. A string the browser did fetch is
inlined when its response is an image: by its declared type, or by its bytes when that type is
generic or not an image's, so a PNG, JPEG, GIF, WebP, AVIF or icon served as `text/html` or
`application/json` is inlined as the browser drew it. A string whose response is not an image by
either test is kept as written, and an archive opened from disk asks for it again: an SVG served
under a type that is neither generic nor `image/svg+xml` (the browser does not draw it either), or
an image served from another site as `text/html` or `application/json` with
`X-Content-Type-Options: nosniff`, which Chromium blocks, so the save gets no bytes for it. The
Chrome extension learns what the page loaded
from the browser's resource timing, which keeps 250 entries unless the page enlarges it, and which
a page can clear, so past that, or once a page clears it, such a string naming an image the page
did load may be kept as written as well. Opened from disk, the archive fetches a kept URL if that
value ever applies; served by the library, its CSP refuses the request.

Video and audio files are not archived: they are often hundreds of megabytes, streamed in
pieces, or both. Each `<video>` keeps a still of the frame it was showing as its poster (or the
page's own poster), at its own aspect ratio, and every media element keeps its source URL in
`data-page-archiver-src`, so the archive shows where the video was without trying to load it.
A save from the Chrome extension keeps the page's own poster only. No video of the page gets a
still, and each is reported, when a secret field (see **State** below) could not be hidden or a
frame that may hold one does not answer.

What the serializer freezes from the live page, not the HTML source:

- **Styles**: a `<style>` whose rules script changed (`insertRule`, CSS-in-JS libraries that
  write only to the CSSOM) is written from its CSSOM; sheets adopted by the document or a
  shadow root (`adoptedStyleSheets`) become `<style>` elements at the end of that root; a
  disabled sheet stays off.
- **Shadow DOM**: open shadow roots become declarative shadow DOM
  (`<template shadowrootmode="open">`), frozen like the rest. Closed roots cannot be read.
- **Canvas**: each canvas becomes an `<img>` of its bitmap. A canvas tainted by a
  cross-origin image cannot be read; it stays empty and is reported. So is a WebGL canvas
  that reads back blank; the extension reports every blank canvas, because telling a WebGL
  one apart would stop the open page from starting WebGL on it later.
- **Open popovers and modal dialogs**: shown as the page showed them, in front of everything
  else, with a backdrop if they had one. No script reopens them: a mark, an inline style and an
  element for the backdrop do it, and rules for `:popover-open` and `:modal` apply to the mark
  too. One inside an element with a `z-index`, a `transform` or an
  `overflow` of its own can still end up behind
  other content, cut off or in another place, and so can a popover placed by anchor positioning. Of three or
  more open over each other, only the top one is sure to keep its place. The backdrop is the last
  child of the element around it, which a rule for `:last-child` there can notice.
- **State**: typed values, checked boxes, selected options, open `<details>`, and the
  scroll position of scrolled boxes, restored without script through
  `scroll-initial-target` where the browser supports it. What a person typed in an `<input>` or
  `<textarea>`, and the choice made in a `<select>`, is never written into the archive's
  HTML when the field is a password or file input, or when its `autocomplete` names a
  password, a one-time code or a payment card (`cc-*`). The same holds when its `name`,
  its `id` or its label (a `<label>`, `aria-label`, `aria-labelledby` or `placeholder`)
  contains `passw`, `pwd`, `cvc`, `cvv`, `passcode`, `security code` or `card num`
  (`cardNumber`, `card-number`), or has `pin`, `ccnum`, `otp`, `totp`, `hotp` or `otpcode`
  as a word of its own (`userPin`, `cc-number`, `login_otp`, `OTPInput`; not `spin`,
  `shipping` or `footprint`); `otp` also counts right after `sms`, `mfa`, `email` or `login`
  and right before `code` or `sms` (`smsotp`, `MFAOTP`, `loginOTPSMSCode`; not `otpemail`). The
  elements `aria-labelledby` names are read together, in the order it names them. A page
  whose script replaces the browser's own DOM methods, or JavaScript's built-in ones, can hide
  a label or another of these hints. Whatever the field is called, a typed value that is a card number is not written: 13 to 19 digits, spaces and dashes aside,
  that pass the Luhn check. Any other field is written, whatever a person typed in it: a
  password shown as plain text by a "show password" button in a field with none of these
  hints cannot be told from an ordinary one, and a lowercase compound such as `pincode`
  is not split. A custom element (a hyphen in its name) with one of these hints, or
  with a card number in its `value` attribute, loses that attribute too, in the archive and the MHTML copy,
  but the pictures draw it as it is, and a field inside it is judged by its own hints only.
  A secret `value` inside an ordinary `<template>` element of the live page stays in the HTML of a
  capture (`pa save`, **Re-capture**, the extension's download). `import`, and a save from the extension to `pa serve`, take it out.
  The `value` a page gives a checkbox, a radio button or a
  button is the page's own and is kept. The screenshot, the PDF and the stills of videos show the same fields as
  dots, the way a password field looks: they are restyled while each picture is made and
  never emptied, so the page keeps what was typed. The dots win over any rule of the page,
  whatever it depends on (the width of the paper, a layer, a container). A date field, and a
  list whose options hold elements of their own, is drawn as an empty box that takes the
  same room instead. A list box (`multiple` or `size`) that holds a secret shows dots, but its
  chosen row stays highlighted, and the archive lists the options in order, so the two together
  give the choice away. A field, other than a password field, that is itself put
  in a slot of a closed shadow tree is left out of the picture, with whatever else shares a
  slot that passes it on to that tree. Where an open shadow tree shows such a field in a slot,
  the tree gets a style element in front while the picture is made, so its own rules that count
  elements, such as `:first-child`, can look different there. A file input is left as it is, so the
  name of a chosen file shows. A field inside a shadow tree that is closed or that the page hides from scripts is not reached, and one
  that such a tree places or keeps in a slot by script is only checked at the width of the window,
  not of the paper.
  After each picture the fields are checked again, for the PDF with the page's print
  styles: when one could not be restyled, when the page's script undid that, when the page
  drew a secret field anew or loaded
  one in a frame while the picture was made, or when a frame does not answer within five
  seconds, that picture is not kept and the capture says so. A frame that reloads before the picture is made is
  tried again within those five seconds. A page that stops answering
  altogether costs that picture in the same way, and so does a PDF that takes more than a minute
  or a screenshot that takes more than thirty seconds. The check sees the page as it is after the picture: a field or a style that
  is there only while the picture is made, such as one a print handler adds and takes
  away again, is not caught. None of this covers text the page itself, by script or by style, copies out of a
  field into the page. The MHTML copy is the browser's own serialization of the page's markup,
  so what was typed in a field is in it only where the page's script copied it into the markup. While it is made, the
  `value` attribute of every field the rule above matches, the text inside such a
  `<textarea>`, and the copy of the chosen option that such a `<select>` shows (`<selectedcontent>`),
  are taken out of the page, in every frame and open shadow tree, and put back
  afterwards where the page has not filled them again, also when the copy fails; a card number counts here when the markup holds
  it, whatever the field shows. What was typed stays in the field and no input or change event
  fires, but a field nobody typed in is empty for that moment, and the page's script can notice.
  What it changes in answer can show in this copy and in the pictures, which are made after it: when it
  takes away the hint that made a field match, or draws the field anew without it, the pictures can show that
  field's value. A `<textarea>` nobody typed in can be back at its top line in the pictures.
  Then the fields are checked again: when one holds a value in the markup, because the script put it
  back or drew the field anew, or when a frame does not answer within five seconds or the
  copy takes more than a minute, the MHTML copy is not kept and the capture says so. It can still
  hold a secret in a field inside a shadow tree that is closed or that the page hides from scripts, a `<template>` element or an HTML comment, which are not
  reached, in a field the script drew anew without the hint that made the first one match, which option of a secret list the markup marks as `selected`, text the page itself copies
  out of a field, and a value that was back in the markup only while the copy was made.
- **When the copies differ from the archive**: the MHTML copy, the screenshot and the PDF are made from the live page
  after the archive is read. A copy is left out, with a warning, when the page has by then opened another page, reloaded or
  stopped answering for five seconds. When only a frame that takes up room on the page has opened another page or reloaded, the copies are
  kept and a warning names the frame, as they may show its new page. A page that changes itself in place, such as a
  carousel, a feed or a frame it takes out, can look different in them with no warning.
- **Frames**: every frame is captured recursively (same and cross origin) and written into
  its `<iframe>` as `srcdoc`, up to 5 levels deep; deeper frames are left empty and reported.
  A frame whose own HTML breaks off before `pa save` has finished the archive is kept as far as it came, with a warning.
  A frame that does not answer within five seconds is left empty and reported too, such as a `loading="lazy"` one the page
  never came to load, and one whose copy takes more than a minute.
  The `srcdoc` of a frame left empty is kept in an attribute that shows nothing, without the values of
  secret fields; one they cannot be taken out of is dropped, with a warning.
- **A page that stops answering**: when a script on the page runs without end, the capture stops after
  about a minute with an error, and nothing is saved. If that happens only while a picture, the PDF or the
  MHTML copy is made, that copy and any later one of these is left out with a warning, and the rest is saved.
  A page whose elements change at the very moment they are copied is not saved either; the error says to try again.
  A looping frame that the browser runs apart from the page is left empty if it loops when the page
  is read, and costs only these copies.
- **Fonts**: only `@font-face` rules the page actually loaded are kept, each with the one
  source file it loaded.

Warnings (resources over a size cap, resources that failed, tainted canvases, frames left
empty, an archive over 50 MB) are summarized in the archive's `page-archiver:warnings` meta.

## The library

`pa save <url>` with neither `-o` nor `-d` saves into the library: `~/Archive/pages`, or
`$PA_LIBRARY`, or `--library <dir>` on any library command.

```
~/Archive/pages/
  library.db                                   the search index (rebuilt from the folders)
  2026/10/tides-of-the-inner-basin-0a1b2c3d4e5f/
    archive.html  reader.html  archive.mhtml  shot.png  shot.pdf  meta.json
```

Each capture is a folder `YYYY/MM/<slug>-<id>/` (the UTC month it was taken). The folders
are the record: `library.db` (SQLite, an FTS5 index over title, byline, site and the reader
copy's text, or the page's visible text when it has no reader copy) holds nothing they do
not, so deleting it loses nothing: `pa reindex` (or the next command) builds it again.
An index that SQLite cannot read or reports as corrupt is renamed to
`library.db.bad-<time>-<number>`, with any `-journal`, `-wal` or `-shm` file beside it, and a new
one is built. `<time>` is when the damaged file was made. The renamed file still holds the text of
the pages; it is yours to delete. A `library.db` that belongs to another program, or that is too
damaged to tell whose it is, is refused: choose another folder, or move it away yourself, together
with any `-journal`, `-wal` or `-shm` file beside it, then run the command again. One of those left
without its `library.db` is refused too, since a new index could destroy it; if you deleted the
index, delete it as well. `library.db.lock` is a small file that holds no data; it keeps two
commands from doing that rename at once.

`pa reindex` builds the new index in a temporary file and then copies it into `library.db`, so you can
read and save meanwhile, apart from a short wait at the end. The disk needs room for about three more
copies of the index meanwhile. If it is killed before that copy is in, the old index is still there; if it is
killed after, the new one is, and the next command clears what is left of the old. A folder whose `meta.json` cannot
be used (it is damaged, a field the list uses has the wrong type, or its URL is one that no save takes, such as one with
a password) is left out of the index; its files are not touched. `pa reindex` names each such folder with
the reason and exits 1. A page left out only for such a URL, or for
an optional field such as `byline`, can be tagged and deleted while it is still listed; after that, and in every other
case, repair that file or move the folder out of the library. A `canonicalUrl` that has a user name or a password, or is
not an http or https URL, does not keep a page out: the page is listed without it, and `meta.json` stays as it is. The same goes for a
`canonicalUrl` with a login in an address inside it, as in `https://archive.example/2026/https://name:password@site.example/`. A page whose own
URL has such a login inside it is listed under that URL without the login. A login inside another address with no `https://` or other scheme before it is not seen. A page without a title takes
its URL as its title, also without such a login, and so does a file that the extension downloads. The files of every page, a new one too, keep the whole URL:
`meta.json`, `archive.html` and the source line of the reader copy. A page without a title that an earlier version saved also keeps the login in the heading of its reader copy and in the name of its folder,
which plain `pa list` and `pa search` do not show; `--json` prints it as `dir`, and `pa open` and every message that names the folder show it. An index built by an earlier version keeps such a login until `pa reindex` runs; run it before saving such a page again,
or the new save does not find the version before it and its tags. A command that has to build the index itself says on stderr how many it left out. The
index keeps that number: if the command was stopped before it said so, the next one does, and while such folders are still there a command says it
again once a day, counted from the last time it was said or `pa reindex` ran. It can say it sooner when the
index was locked, could not be written or was written by another command at that moment, so that the time was not kept.

A year, month or page folder can be a link to a folder on another disk. If the index is built while that disk is not
connected, by `pa reindex` or by a command that has to build it, the pages on the disk are missing from the list and the
search; their files are not touched. `pa reindex` names each such link and exits 1, and other commands name it on stderr,
about once a day. Connect the disk and run `pa reindex` to list the pages again. Such a link counts as one folder left out,
however many pages are behind it. If the disk goes away after the index was built, its pages stay in the list, and the number
of folders left out is kept until the disk is back. Only a link shows that a disk is away: one mounted right on a year or
month folder can leave an empty folder there, and an index built then drops its pages with no message.

If a delete or a save was cut off, and the disk of its year or month is away when the next command settles it, nothing is
lost: `pa reindex` names the link and what to do, and settles it once the disk is back. A cut-off save
that is not on the disk is listed at once. When the version before it is on that disk and no longer in
the index, it has the tags it began with, or those of a newer version listed since (both, if that one
is not known to be made from the version before it). A page that a cut-off delete left in the library's own folder
(`.deleting-...`) cannot be moved to another disk by itself: `pa reindex` says where to move it.
A page saved again unchanged is not saved twice, unless the copy already saved is damaged or its disk is away: then the new
one is kept as well. When that is found only after the new copy is written, and the folder of the new
copy is on another disk than the library, the copy stays as a version of its own, and the page that was there gets its new tags too.

A new page whose year or month is on a disk that is away is not saved, and the message names the link and what to do. If the
disk goes away once the page is written and before it is listed, the page is kept: connect the disk and run `pa reindex` to
list it.

What a delete, a tag change or a save takes out of the index is also overwritten in `library.db`, by the
time the command ends or `pa serve` answers. An index made by an earlier version is cleaned once, by
the next command that opens it while nothing else uses it, or by the next delete. While that cannot be done
(the disk has no room, or another program wrote meanwhile), what was removed can stay in the file, by the delete or tag
change that runs just then too; each command that opens the index tries again, and a delete or `pa reindex` says so on
stderr. A `pa serve` of an earlier version that still runs does not overwrite everything it
removes: stop it before you upgrade, or run `pa reindex` afterwards. What can still be found in the file after a delete:
the first letters of a few words, and, seldom and only after many saves and deletes, the title, URL, excerpt
and tags of a deleted page. If you switched `library.db` to a write-ahead log yourself, what
was removed while another program was reading, or by a save, stays in `library.db` or `library.db-wal` until the next
command that opens the index, delete, tag change or save finds nobody reading. `pa reindex` clears all of it when no other program has the index open. It does not reach a
`library.db.bad-…` file, a backup, or what the disk itself keeps of files that were overwritten.

Saving a URL the library already holds adds a new version beside the old one; captures of
one URL (its fragment ignored) are numbered 1, 2, … in capture order (when two were captured
in the same millisecond, a file imported with the warning that it was edited or cut short comes before a whole one, then by id), and each new capture's `meta.json` names the one before it in `versionOf`. `list` and `search` show each page's
newest version; `--all` shows every version.

```
pa list [--all] [--site <site>] [--tag <tag>]... [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit <n>] [--json]
pa search <words>... [--raw] [the same filters]
pa tag <id> [<tag>...] [--remove <tag>]...
pa open <id> [--reader] [--print]
pa reindex
pa import <file.html>... [--url <url>] [--tag <tag>]...
```

- `search`: every word must match; `word*` matches a prefix, `"two words"` a phrase,
  `OR` between words either one, and `NOT` between two words leaves out pages with the second
  (a `NOT` with no word on each side is refused; there is no `-word`). It leaves out only the
  word or phrase right after it: `cats NOT dogs zebra` finds pages with cats and zebra and without
  dogs. In text written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer,
  Burmese) any run of characters is found, one character too: `東京` finds 私は東京に住んでいます. A letter
  counts together with its vowel and tone signs: `กิน` is found, its bare `ก` is not. A word with readings
  over it (ruby) is found by its characters and by its reading, `漢字` and `かんじ`.
  Korean is written with spaces, so there `서울*` finds 서울에서 and `서울` does not. `--raw` passes SQLite
  FTS5 query syntax through, where each such character is a word of its own, also for `NEAR`; one that is not valid FTS5 exits 2. Each hit
  shows a snippet with the matched words in `[brackets]`; the title weighs most, then
  byline and site, then the text. Exit status 1 when nothing matches.
- `--tag` keeps the pages that have every tag given.
- `--site` matches the site's name or the URL's host, either without regard to case.
- `--since` and `--until` take UTC days, both included.
- An `<id>` can be any unique prefix of 4 characters or more.
- `tag` writes the tags into the page's `meta.json` first, so they survive a reindex.
- `open` opens the archive (or `--reader`, the reader copy) in the default browser;
  `--print` prints its path instead.
- `save` and `import` refuse a URL with a user name or password in it, which the archive would
  keep, and do not print it. `save` also refuses a page that ends on such a URL, on the
  `pa serve` of the default port, or on the page of one on any port that holds its write token, and one that holds such a page in a
  frame; one that shows it in an `<object>`, an `<embed>` or a `<frame>` is saved without an MHTML copy. `import`
  refuses a file that holds such a page, in a frame, a `data:` URI or one inside another too; a `data:` page that a frame or an `<object>` shows is taken out.
  For a file saved from a URL with a user name or password, give `import` the URL without them (`--url`).
  `import` also takes a user name or password out of the http and https URLs of the page's own host in the file, links and text, share links that hold one included,
  and in links (`data-src`, `data-lazy-src`, `data-original`, `data-lazyload`, `data-href` and `data-url` count as links) and CSS
  also when a tab or a line break splits the URL, which a browser reads past;
  one written in another way (on its own, encoded twice, or without `http:` anywhere but in a
  link, a `srcset` or a URL in CSS) stays, and so does one in text that reads as a sentence. A page imported by an earlier version
  can still hold one: delete that page, then import its file again.
- `import` keeps the values of secret fields out of what it stores, by the rule under **State** above, read from the
  file's markup: in the page, in a frame's `srcdoc`, in one set aside, and in a `<template>` in any of them. A warning
  says how many fields held one, and never what it was. The file you import is not changed, so it still holds them.
  A value in an HTML comment, in markup held as text (`<noframes>`, a `data:` link), or one the page copied into
  its text, is not recognised. A page imported by an earlier version still holds its values. Importing its
  file again does not clean that copy: it is refused, or kept beside it as a new version.
- `save` and `import` refuse a page whose HTML still reads differently after ten rounds of cleaning,
  since a script hidden in it could run when the saved page is opened. Nothing is written.
- `save` and `import` refuse a page with more than 2,000 elements one inside the other, or more than 20 frames, and save
  nothing. They also refuse one with very many elements far down, such as 13 frames of 1,900 levels each. Elements no
  more than 100 levels deep do not count towards that.
  A page with more than 513 is saved without a reader copy, and a warning says so.
- `import` brings in archives page-archiver made, such as the extension's downloads, and pages
  saved by SingleFile: the URL and date from the page-archiver stamp or SingleFile's header
  comment (`--url` when the file has none), scripts and handlers removed, the file stamped,
  and a reader copy made. Relative links are made absolute by the file's own `<base>`, if it has one.
  A file page-archiver made that was edited or cut short since is imported with a warning, except a reader copy.
  Importing the same file twice is refused; its `--tag` tags are
  added to the page already there. If that page's `archive.html` was emptied or cut short since, the
  file is added as a page of its own. A file imported by a build that did not yet keep the file's own
  sha256 can be added again, as a new version, when this one writes its links or warnings in another way.
- `save -o` writes a temporary file beside the target and renames it into place once it is whole, so
  a save that fails leaves the earlier file as it was, and the folder must be one you can write to (a
  pipe or a device is written straight). A symlink stays, and the file it points to
  is replaced. A save that is killed can leave a `.page-archiver-….tmp` file there: delete it.
  It is refused, before the page is opened and again right before the file is put in place, when the
  file is inside a library page's folder or is a library's `library.db` (or its `-journal`, `-wal` or
  `-shm` file); elsewhere in a library's folder it is saved. A `YYYY/MM/name` folder in a library counts
  as a page's when it has a `meta.json`, or a page's id at the end of its name and a capture's files.
  Any other `YYYY/MM/name` folder counts as one, for `-o` and `-d`, when its `meta.json` is a capture's:
  it may be a page of a library whose index is gone. So a capture you saved with `-d` into a folder of
  your own named that way is not replaced by the next `-d`: the refusal says the folder looks like a
  library page's, and another name for it is what to choose.
- `save -d` on a folder that holds an earlier capture, of the same page or another one, replaces it
  once the new files are all written; a save that fails leaves the earlier one as it was. It is
  refused, before the page is opened, when the folder is inside a library, or is or goes through
  a link to a page's folder, or when it holds files
  with a capture's names (`archive.html`, `reader.html`, `archive.mhtml`, `shot.png`, `shot.pdf`,
  `meta.json`) that neither its `meta.json` nor one that a cut-off save left there shows to be a
  capture's. A `library.db` that is plainly another program's does not make its folder a library; one
  that may be a damaged or unreadable index does.
- Of two saves into one folder at once, one is kept whole and the other fails and says so.
- A `save -d` that is killed can leave a `.page-archiver-…` folder there; when no `meta.json` is left
  beside that folder, the earlier capture's files are in its `earlier` folder, apart from any that
  had not been moved yet. The next save there keeps that folder, puts the files it takes away in a
  second one, and names both in `warning:` lines: look in them, then delete them. A next save that is
  refused because the folder counts as a library page's names nothing.
- A page that answers with an HTTP error (400 and up), or moves on to one that does, never replaces an
  earlier save: `save -o` and `save -d` are refused when something is saved at that path already. A
  page that first answers with an error and at once moves on to a good page is saved.
- A save or import that is killed is settled by the next command: if all its files were written the
  page is listed, once, with the tags given with it and those the version before it has by then (a
  copy of a page already there only adds its tags to that page); if not, the page is not listed, and
  saving it again works as usual.

Exit status, for every command: 0 when it did what was asked, 1 when it failed at run time
(a page that could not be loaded, an `import` where any file failed, a `reindex` that skipped a
folder, a `search` with no hit, an `open --reader` of a page with no reader copy), 2 for a usage
error (an unknown command, a flag that does not fit or has an empty value, an unknown or ambiguous
page id, a search query FTS5 refuses). A `list` with no page to show says so and exits 0. A second
Ctrl-C ends `pa serve` with 130. `pa help`, `--help` and `-h` print the usage text.
`pa` prints text from a page with a space in place of each control character and
each character that overrides or isolates the direction of text. `--json` keeps it as
it is stored, and the errors `pa serve` logs for a request are printed without control characters.
`pa save` takes at most one of `-o`, `-d` and `--library`; `--tag` and the `--no-*` extras are
refused with `-o`. A page that answers HTTP 404 or 500 is still saved, with a `warning:` line
(a warning is not a failure), unless `-o` or `-d` names an earlier save. So is a page that is in the list when only the
library's own notes on the save (`.saving-…`) could not be erased: the warning names them, and `pa reindex` erases them once the cause is put right (stop `pa serve` first, if it runs). `pa serve --library <dir>` serves another library, `--port 0`
picks any free port, and a port in use fails with `port N is in use: pass another with --port`.
Environment: `PA_LIBRARY` (the library folder; set but empty it means `~/Archive/pages`, while
`--library ""` is refused), `PA_NO_OPEN=1` (no browser), and `PAGES_PORT` / `ASSETS_PORT` for the
tests' fixture server. `pa save`, `pa import` and `pa serve` create the
library's folder and `library.db`; the other commands fail when the folder holds no library. When it has no
`library.db`, no `meta.json` in a page folder that is there and a link to a disk that is away, they fail too, and name the link; so they do when the library folder is itself such a link.

## Reading the library in the browser

```
pa serve [--port <n>] [--no-open]
```

starts a small server on `http://127.0.0.1:47320/` (only on this machine's loopback address,
never on the network) and opens it in the default browser (`--no-open`, or `PA_NO_OPEN=1`,
does not). It prints a write token at start. The page lists the library newest first; type to
search (hits highlighted in a snippet), narrow by site, tag and capture date, or show every
version. Choosing a page shows it with an **Original / Reader** toggle, its tags (add and
remove), **Re-capture** (saves the URL again as the page's next version) and **Delete**
(removes that capture's folder, after a confirmation; in a year or month folder that is a link, the
one behind the link, unless that is on another disk or in another library; a page is not deleted while
its folder is behind a link that leads nowhere or that may not be read, nor while it is not found and
the library has such a link: connect the disk, repair or remove the link, or allow the reading). Its dates, and From and To, are days in
your own time zone; the date written inside a reader copy is the UTC day. Links to other pages
do not open inside a saved copy: clicking one loads the copy again, with a note, and one meant
for a new tab or the whole window does nothing. Links within the page work when the site wrote
them as `#…`. Ctrl-C stops the server; it first waits up to 10 seconds for a save that is
running, and says how many it cut off if any still are. Ctrl-C again stops it at once.

Archived pages are untrusted HTML, so they are never put into the app's own page: each is
served by its own route, `/archive/<id>/original` or `/archive/<id>/reader`, under

```
Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'; sandbox allow-scripts
```

and shown in an `<iframe sandbox="">` (no scripts, no forms, no popups, no same-origin
access). Either one alone keeps a script that slipped into an archive from running; the
tests check both. The policy's own `sandbox` covers an archive opened directly, outside the
reader: it runs with no origin (never the server's) and cannot submit a form or set a
`<base>` (its `allow-scripts` only keeps Chromium from drawing controls on every video; the
policy itself allows no script).

The API (JSON) under `/api`: `GET facets` and `GET pages/<id>`; `GET pages` and `GET search?q=`
take the list filters as query parameters (`site`, `tag`, `since`, `until`, `all=1`,
`limit`; `all=true` works as `all=1`; `since` and `until` also take an instant written
`YYYY-MM-DDTHH:MM:SS.sssZ`). `GET /assets/<file>` serves the UI's bundle,
and `/archive/<id>/<view>` answers HEAD as well as GET. The writes, `POST save` (`{"url", "tags"}` captures the URL;
`{"url", "html", "tags"}` adds an archive made elsewhere, the extension's, sanitized again,
and answers 409 when those bytes are in the library already, its tags added to that page), `POST pages/<id>/recapture`,
`POST pages/<id>/tags` (`{"add", "remove"}`) and `DELETE pages/<id>` (the whole id), need
`Authorization: Bearer <token>`; the reader UI is handed the token in its page. A save or
re-capture is refused with 400 for a URL with a user name or password in it, and for a page of
this server, also when the page asked for ends on one of the two. A re-capture asks for the URL in the page's
`meta.json`; when that file cannot be read, names another page or has another address than the list, it asks for the listed one, and a warning says so.

A tag change or a delete that has waited 10 seconds for another process to finish with the
library's index answers 503, and nothing was changed: try it again. A save or re-capture that
waited as long to be listed is on disk but not in the list: it answers 500, and `pa reindex`
adds it. A save of a page that is in the library already answers 409, and says so if its tags
could not be added, or were added but not listed; if that page is deleted while the save waits, the save is kept, and can wait
as long again to be listed. When the index cannot even be read after the wait, that save answers
503, and nothing was stored.

Restart `pa serve` after an update, before any other `pa` command: a page saved by one still
running the old version may not be found by its text until `pa reindex`. Do not use two versions of
`pa` on one library: the newer one rebuilds the search index of the older, and the older one
refuses an index of the newer ("library.db was made by a newer version of pa") until it is updated.
`pa serve` then answers 409 with that reason and what to do, and the reader shows it. When the index is replaced
after a save or tag change is on disk, or partway through a delete, the answer (500, or 409 for the tags of a page saved
already) says what was done and gives that reason, not the advice to run `pa reindex`, which is refused too.
A version from before this rule does not refuse: it rebuilds the index as it knows it, so stop it
or update it, then run `pa reindex`. After a restart of `pa serve`, reload a reader tab that was open before it:
its token is no longer good.
An unexpected error answers 500 with a fixed message (and the browser's short reason, such as an
`ERR_…` code, when a page could not be loaded): the error itself is printed by `pa serve`. Most
saves, tag changes and deletes that the library refuses with nothing changed (409), or that leave
something half done (500), answer with what happened and what to do next instead, usually
`pa reindex`, or to connect the disk when the folder of a save cannot be reached; so does a page whose folder in the list is not one of the library's, or holds another page (409): the reader shows that answer in place of the copy. An
answer names no folder, the output of `pa serve` does when there is one to repair or move.
Requests that name any host other than `127.0.0.1:<port>` are refused, `localhost:<port>` included: open
the reader at `http://127.0.0.1:<port>/`.

## Saving from Chrome

`npm run build` writes the extension to `packages/extension/dist/unpacked`. Load it once in
Chrome: `chrome://extensions`, turn on **Developer mode**, **Load unpacked**, choose that
folder.

With `pa serve` running, click the extension's button on any http(s) page, add tags if you
like and press **Save page** or Enter, or right-click the page and choose **Save page to archive**. The
extension serializes the page as your browser has it (signed in, past a paywall you pay for,
after you have scrolled or opened what you wanted) in every frame, fetches its styles, images
and fonts from the extension's service worker (with your cookies for the page's own site only,
and never from your machine or local network unless the page itself is there), builds the same
self-contained archive `pa save` does, and posts it to the server, which sanitizes it again and
adds it to the library. The popup then says **Saved** and **Open in library** opens the reader.
Each save pairs with the server by reading the write token from its page, so a token only ever
goes to the server that gave it; the server address is a setting in the popup (default
`http://127.0.0.1:47320/`; **Set** says whether it was stored). Tags are split at commas, so a
tag may hold spaces.

You can close the popup or go on to another page while a save runs. The button's badge shows
`…`, then `✓` (saved), `↓` (downloaded instead) or `!` (not saved, or perhaps not), and the popup
says the rest when you open it again. Of a save's warnings it gives the number, and the text of one
that names a file or folder left in the library. Once the tab shows another page, or is closed, the popup
tells only what you may have to act on: a page that was not saved, one that was downloaded instead,
tags that were not saved, or a file or folder left in the library. The badge is no list of these, and a blank one does not mean that all
went well: Chrome clears a tab's badge when the tab loads a new page, and the extension draws it
again when the tab's address changes, with or without a load, when a tab closes, and when a save or
the popup gives it cause to. A running save shows `…`; else a page that was not saved shows `!`;
else the page now shown keeps its own mark; else `•` stands for the other three. News of a tab that is
already closed shows on the tabs of normal windows that have no mark of their own, and news of a closed private tab
never reaches the badge: the popup is where to look. A private window's pages are told in private windows only. A page the
tab left before it was read is not saved. When a save is cut off after the page was sent, the popup
says **Perhaps not saved** and where to look, in the library or the download folder, before you
save it again.

When the server is not running, the extension downloads the archive instead, as
`page-archiver/<host>-<title>-<time>.html` in the download folder; `pa import` adds it to the
library later. The file does not hold the tags you gave, and the popup names them; a download that
Chrome could not finish is reported as not saved. A page whose URL holds a user name or password, or one of the library server
itself, is neither saved nor downloaded, whether the server runs or not: the popup says why. The
same goes for a page whose address the server refuses. The extension never sends a page anywhere but the server address you set.

## Layout

```
packages/
  serializer/   runs inside a page; bundled to one IIFE (esbuild)
  core/         drives Chromium, assembles the archive
  library/      the archive folder and its search index
  cli/          the `pa` command
  server/       local HTTP API and reader UI (127.0.0.1)
  extension/    Chrome MV3 extension
fixtures/       test pages (one port) and their assets (a second port, cross origin)
test/e2e/       Playwright: capture a fixture, open it offline, compare
test/oracle/    the same fixtures through SingleFile, for comparison
test/smoke/     real pages from test/smoke-urls.txt, captured and opened offline
Documentation/  Architecture.md (how a capture works), Testing.md, Review.md, TryIt.md
```

## Commands

[![CI](https://github.com/allenjung18/page-archiver/actions/workflows/ci.yml/badge.svg)](https://github.com/allenjung18/page-archiver/actions/workflows/ci.yml)
CI runs lint, typecheck, unit tests and the offline e2e on every push and pull request.

```
npm ci
npx playwright install chromium   # once
npm run lint
npm run typecheck                 # tsc for the packages and for tests and fixtures
npm test                          # unit tests (vitest)
npm run build                     # tsc for every package, the serializer IIFE, the reader UI (Vite), then a type check of tests and fixtures
npm run test:e2e                  # build, then Playwright (starts the fixture server itself)
npm run fixtures                  # fixture server by hand: pages on :47310, assets on :47311
npm run oracle                    # every fixture through page-archiver and SingleFile, compared
npm run smoke                     # the real pages in test/smoke-urls.txt (uses the network)
```

Set `PAGES_PORT` / `ASSETS_PORT` to move the fixture server.

## The offline test

`test/e2e/offline.spec.ts` captures each fixture page in `fixtures/pages/` (one per hard
case: CSS-in-JS, adopted sheets, `srcset`, lazy images, web fonts, `@import`, shadow DOM,
canvas, same- and cross-origin iframes, a sticky cookie wall, a client-rendered SPA, form
state, video and audio, fetch hints and touch icons), then opens the archive in a fresh
browser context that is offline, with a route that aborts every request except the
document, served under a CSP that allows only inline styles and `data:` URIs. It asserts
zero blocked requests, zero CSP violations, and a full-page screenshot within 1% of the
live page. `test/e2e/extras.spec.ts` saves two articles with `-d`, validates `meta.json`
against its schema, opens the reader copy under the same offline CSP, parses the MHTML
file's MIME parts and opens it in Chromium offline. `test/e2e/offline-harness.spec.ts` proves the harness sees a request, a
violation and a script when an archive has one. `test/e2e/library.spec.ts` builds a library of
every fixture page in the test's output folder (every page in `fixtures/pages/` saved with
`pa save`, plus the SingleFile-style saves in `fixtures/import/` brought in with `pa
import`), searches it for words that appear in one article only, deletes `library.db`,
reindexes and checks the same searches return the same results, and saves a page twice to
check version 1 is kept beside version 2.

## The SingleFile oracle

`npm run oracle` captures every fixture with page-archiver and with
[SingleFile](https://github.com/gildas-lormeau/single-file-cli) (`single-file-cli`, pinned,
run through `npx` as a separate program and never linked or bundled), puts both through the
same offline assertion, and writes a pass/size table to `test-results/oracle.md`. It is a
comparison, not a gate: the run fails only when page-archiver fails.

## The real-site smoke run

Fixtures prove the hard cases one at a time; real pages combine them with ads, consent
managers and a few hundred requests. `npm run smoke` captures every page listed in
`test/smoke-urls.txt` from the live web and opens each archive offline: it fails a page on any
request or CSP violation the archive makes, exactly as the offline test does, or when the page's
expected text is missing, which tells a saved article from a bot wall. A resource the site
refused (an HTTP error) is set aside, so it is not a request. `test-results/smoke.md` gets a
table of results, sizes,
live-versus-offline pixel differences and warnings. It is never part of `npm test` or
`npm run test:e2e`.

The committed list is ten public pages of different shapes, none of them a recorded miss (an
HTTP error on a page's own resource is set aside, so it no longer fails a page); replace it with
the pages you save. A page known not to save gets `| miss: <reason>` on its line instead of a workaround.
Every bug the smoke run found has a test that reproduces it offline; [Documentation/Testing.md](Documentation/Testing.md)
has the details, and [Documentation/Review.md](Documentation/Review.md) lists what is still open.
