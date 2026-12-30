# Open items

Known problems and limits that are not fixed, each with the reason. When one is fixed, delete its
entry; the fix, its test and Architecture.md carry it from there. Numbers are never reused: a gap
is a closed item, whose text is in this file's git history (`git log -p -- Documentation/Review.md`).

**No open item makes an archive break the offline promise.**

## Worth fixing

| # | What | Why it is still open |
|---|---|---|
| 50 | `hostClass` (`packages/core/src/hosts.ts`) does not refuse 100.64.0.0/10 (shared address space: Tailscale and carrier NAT hosts, often a reader's own network) or 198.18.0.0/15 | a choice about which networks count as the reader's own |
| 51 | the consent selectors `button[title='Accept all']` and `'Reject all'` (`packages/core/src/consent.ts`), meant for Sourcepoint, are tried in every frame, the top document too, so a page's own button of that name is clicked, with `--profile` as the signed-in reader | read from the code, not run; limiting them to Sourcepoint's frames needs a frame URL rule |
| 53 | a capture folder without `meta.json`, left by a save that was killed, is never cleaned up; each reindex reports it | removing it is a delete the library would do on its own, with no id to check |
| 54 | the per-resource cap is checked after the whole body is read (`res.body()`, `arrayBuffer()`), unless the browser recorded a `content-length` over it, so a huge or endless response is held in memory until the 30 s timeout | read from the code; streaming with a running byte count changes both fetch paths |
| 55 | one run saw some of four `pa save` of one URL at once fail after about 50 ms with `saved to <dir>, but not indexed (database is locked)`, although the index write takes its lock first (`BEGIN IMMEDIATE`) and waits 10 s for it | the cause is not known: not seen again in more than 300 saves, eight at a time. A write that reads before it locks fails just like that, so an old build in `dist/` may explain it; that was not checked |

## Accepted limits

| # | What | Why it stays |
|---|---|---|
| 9 | a page with many ad frames nested deeper than `MAX_FRAME_DEPTH` gives a warning for each, though they are invisible | the warnings are true; a rule for "invisible" frames could lose real content silently |
| 10 | "network not idle after 15 s" on pages whose ad and analytics traffic never stops | the capture goes ahead after `IDLE_CAP_MS`, as designed, and the archives are complete |
| 11 | "scrolled 60 screens and stopped" on pages that keep loading comments | `MAX_SCROLL_STEPS` is the guard against endless pages; the article itself is all there |
| 12 | a page saved from Chrome gets no poster frames | an extension has no element screenshot; `chrome.tabs.captureVisibleTab` would need to scroll the reader's tab. The video keeps the page's own poster |
| 13 | the pages in `test/smoke-urls.txt` were chosen for coverage, not by the person who uses the archive | replace them with your own and run `npm run smoke` |
| 20 | an image in an `<object>` or `<embed>` becomes an `<img>`, so the page's `img` rules apply to it and its `object`/`embed` rules do not, which can move the text below it | an `<img>` is the only way to keep the picture: a `data:` URL in an `<object>` is a document, which the sanitizer removes for the script it can carry |
