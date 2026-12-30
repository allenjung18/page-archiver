# Open items

Known problems and limits that are not fixed, each with the reason. When one is fixed, delete its
entry; the fix, its test and Architecture.md carry it from there. Numbers are never reused: a gap
is a closed item, whose text is in this file's git history (`git log -p -- Documentation/Review.md`).

Only items 61 and 63 can make an opened archive ask the network for something, and only when it is
opened from disk: `pa serve` sends a policy that refuses it.

## Worth fixing

| # | What | Why it is still open |
|---|---|---|
| 50 | `hostClass` (`packages/core/src/hosts.ts`) does not refuse 100.64.0.0/10 (shared address space: Tailscale and carrier NAT hosts, often a reader's own network) or 198.18.0.0/15 | a choice about which networks count as the reader's own |
| 51 | the consent selectors `button[title='Accept all']` and `'Reject all'` (`packages/core/src/consent.ts`), meant for Sourcepoint, are tried in every frame, the top document too, so a page's own button of that name is clicked, with `--profile` as the signed-in reader | read from the code, not run; limiting them to Sourcepoint's frames needs a frame URL rule |
| 53 | a capture folder without `meta.json`, left by a save that was killed, is never cleaned up; each reindex reports it | removing it is a delete the library would do on its own, with no id to check |
| 54 | the per-resource cap is checked after the whole body is read (`res.body()`, `arrayBuffer()`), unless the browser recorded a `content-length` over it, so a huge or endless response is held in memory; each request the capture makes itself stops after 30 s (one resource can take several: up to `MAX_REDIRECTS` redirects are followed), but a response the browser recorded is waited for 60 s and then fetched again, so one that honestly takes longer, and more than 30 s the second time, is lost with a warning | read from the code; streaming with a running byte count changes both fetch paths |
| 55 | one run saw some of four `pa save` of one URL at once fail after about 50 ms with `saved to <dir>, but not indexed (database is locked)`, although the index write takes its lock first (`BEGIN IMMEDIATE`) and waits 10 s for it | the cause is not known: not seen again in more than 300 saves, eight at a time. A write that reads before it locks fails just like that, so an old build in `dist/` may explain it; that was not checked |
| 58 | a download still being sent when `pa serve` stops is cut off after `CLOSE_WAIT_MS` (10 s) | a longer wait keeps the server from stopping |
| 60 | the extension follows a redirect before it checks where it led (`fetchResource`, `packages/extension/src/save.ts`), so a page can have it send a request to a private address, though the answer is not used; core checks each step | a browser `fetch` does not show the steps of a redirect |
| 65 | a process killed between the two steps of `writeAtomic` (`packages/library/src/marks.ts`) while it writes a page's `meta.json` leaves `meta.json.tmp-<pid>` in the page's folder, and nothing removes it (`eraseOrphans` looks only in the library's root) | harmless: the old `meta.json` is whole and the file is never read |
| 66 | tags given with a page that is listed already are lost when the index is busy as they are put on the listed page, if no `.saving-*.json` file holds them: an import that finds the page before it writes a folder (`importText`), and `add` (`openLibrary`, `packages/library/src/library.ts`) | the error says that the tags were not added, so they can be given again; only tests call `add` |
| 67 | when the write transaction of `listSaved` (`packages/library/src/saves.ts`) fails after it renamed a refused copy's folder, and putting the folder back fails too, that second error hides the first | seen only with injected faults |
| 68 | `listSaved` puts that folder back once the failed transaction has freed the write lock, so the process that made the save can meanwhile find no folder, take the save for done and erase its `.saving-*` files; the next reindex then lists the folder as a second copy | seen only with injected faults: another process must settle the save while its owner finishes, and fail to commit |
| 70 | a page that answers but whose own `requestAnimationFrame`, `setTimeout` or `Promise` never calls back (replaced by its script, say) holds a capture open for ever in the scroll or the wait for fonts (`settle`, `packages/core/src/settle.ts`), or in the wait for a video that never loads (`videosReady`, `posters.ts`) | `whileAnswering` asks only whether the page answers; these steps need a limit of their own that a long, honest scroll does not reach |
| 74 | a field in the shadow tree of a custom element marked as secret is written if it has no hint itself, and a custom element's own `label` attribute is not read as a label (`holdsSecretValue`, `packages/serializer/src/secret.ts`) | both widen what is taken for secret on every page, and need real components to try it on |
| 75 | a custom element that reacts to its `value` attribute sees it go and come back while the MHTML copy is made (`clearSecretValues`), so it can show its first value in the pictures made after that | a component's inner state cannot be read and put back from outside |
| 76 | an element named `querySelectorAll` still breaks `frameElements` (`packages/extension/src/content.ts`), and one named `createElement` breaks `guardSlots` (`packages/serializer/src/mask.ts`) when a slotted field is secret | read from the code, not run |

## Accepted limits

| # | What | Why it stays |
|---|---|---|
| 9 | a page with many ad frames nested deeper than `MAX_FRAME_DEPTH` gives a warning for each, though they are invisible | the warnings are true; a rule for "invisible" frames could lose real content silently |
| 10 | "network not idle after 15 s" on pages whose ad and analytics traffic never stops | the capture goes ahead after `IDLE_CAP_MS`, as designed, and the archives are complete |
| 11 | "scrolled 60 screens and stopped" on pages that keep loading comments | `MAX_SCROLL_STEPS` is the guard against endless pages; the article itself is all there |
| 12 | a page saved from Chrome gets no poster frames | an extension has no element screenshot; `chrome.tabs.captureVisibleTab` would need to scroll the reader's tab. The video keeps the page's own poster |
| 13 | the pages in `test/smoke-urls.txt` were chosen for coverage, not by the person who uses the archive | replace them with your own and run `npm run smoke` |
| 20 | an image in an `<object>` or `<embed>` becomes an `<img>`, so the page's `img` rules apply to it and its `object`/`embed` rules do not, which can move the text below it | an `<img>` is the only way to keep the picture: a `data:` URL in an `<object>` is a document, which the sanitizer removes for the script it can carry |
| 56 | of two overlapping saves of one URL, when the later capture is listed first, its `versionOf` does not name the earlier one | version numbers are worked out when read, and are right; naming it would rewrite another save's `meta.json` |
| 61 | a string a CSS substitution may bring into an `image-set()`, whose image got no answer, or one that is not an image, while the page was saved (or, in an extension save, was not in the page's resource timing), stays a live URL; an archive opened from disk fetches it if that value ever applies | nothing tells an image's address from other text there; Architecture.md, "Set aside", has the cases |
| 62 | a public host name that resolves to a private address is fetched | `refusal` reads the URL, not the address; Architecture.md, "Limits, as built" |
| 63 | `pa import` (and `POST /api/save` with an `html` body) keeps the URLs its file has, so an imported file that was not self-contained can still fetch when opened from disk | an import has no live page to take the missing parts from; SingleFile saves are self-contained |
| 64 | what the browser itself loads for a page, or is redirected to, is recorded without `refusal`, so an answer from a private address goes into the archive | the reader's browser would have loaded it too; whether Chromium blocks such a request from a public page was not tried |
| 71 | a page so large that its snapshot, or one honest script of its own, keeps it from answering for `PAGE_DEADLINE_MS` (60 s) at a stretch is not saved, with the error of a script without end | from outside, a page at work that long and one that loops look the same |
| 72 | a `save -o` that is killed leaves a `.page-archiver-….tmp` file beside the target, and nothing removes or names it (`writeWhole`, `packages/core/src/output.ts`) | README says to delete it; the folder is the reader's own, so a later save does not look for files to erase there |
| 77 | a secret `value` inside an ordinary `<template>` stays in the archive, and the pictures show the chosen row of a secret list box | the README says so; the first is markup the page never shows |
| 78 | the MHTML, PNG and PDF can show another view than the archive when the page rewrites itself in place, or a frame in it opens another page, after the archive was read | only a new main page is told apart (`holdPage`); most pages have a frame or a script that changes something, and dropping the copies for each would cost ordinary pages theirs |
| 79 | a frame whose own HTML broke off is archived as far as it came, with no warning | a frame is read from the page, not from its response, so nothing asks how that response ended |
| 80 | an image, font or other file that loaded whole, was asked for again by the page and broke off that time, is lost when the fetch after it fails too (there is a warning) | the recorder holds the last good answer for each URL, and does not know yet that it will break off (`onResponse`, `recorder.ts`) |
| 81 | a response still under way when the archive asks for its body, which then breaks off, may make the browser request it once more, past `refusal`; the answer is not used | only a response that broke off before that is known in time (`get`, `recorder.ts`); from reading Playwright, not reproduced |
| 82 | a page that is exactly `MAX_SCROLL_STEPS` screens long when the scrolling stops, and grows after it, gets no "scrolled 60 screens" warning | its height is compared once, as the scrolling ends (`settle.ts`) |
| 83 | a file that an earlier build imported is added again, as a new version, when this build writes its links or warnings in another way | an import is matched by the hash of the page as stored, not of the file it came from (`import.ts`) |
