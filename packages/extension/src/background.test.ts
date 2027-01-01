import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromOwnPage, KEEP_ALIVE_MS, MENU_ID, SAVE_TIMEOUT_MS } from "./background.ts";
import { fakeChrome, held, ONE, POPUP, saved, settle, TWO } from "./background-testing.ts";
import type { Chrome, Port } from "./chrome.ts";
import { resultKey, type SaveResult, type Status } from "./protocol.ts";
import { saveTab } from "./save.ts";

vi.mock("./save.ts", () => ({ saveTab: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(saveTab).mockReset().mockImplementation(async (_env, tab, tags) => (tags(), saved(tab.url!)));
});
afterEach(() => void vi.useRealTimers());

describe("the service worker", () => {
  it("adds the context menu item on install, and saves the tab it is clicked in", async () => {
    const f = fakeChrome({ 9: ONE, 10: TWO });
    await f.c.storage.local.set({ token: "from an earlier version", server: "s" });
    f.fire("installed");
    expect(f.c.storage.local).toMatchObject({ data: { server: "s" } });
    expect(await f.c.storage.local.get("token")).toEqual({});
    expect(f.menus).toEqual([{ id: MENU_ID, title: "Save page to archive", contexts: ["page"] }]);
    f.fire("clicked", { menuItemId: MENU_ID }, { id: 9, url: ONE });
    f.fire("clicked", { menuItemId: "something-else" }, { id: 10, url: TWO });
    await settle();
    expect(f.session.data[resultKey(9, ONE)]).toMatchObject({ kind: "saved", url: ONE });
    expect([...f.badges]).toEqual([[9, "✓"]]);
  });

  it("answers the popup's save request, and nobody else's", async () => {
    const f = fakeChrome({ 3: ONE });
    const msg = { type: "page-archiver:save", tabId: 3, url: ONE, tags: ["x"] };
    expect(await f.ask(msg)).toEqual(saved(ONE));
    for (const sender of [{ id: "extid", url: "https://evil.test/", tab: { id: 1 } }, { id: "other", url: "chrome-extension://other/x.html" }]) {
      expect(f.fire("message", msg, sender, () => undefined)).toEqual([undefined]);
      expect(f.fire("message", { type: "page-archiver:status", tabId: 3, wait: false }, sender, () => undefined)).toEqual([undefined]);
    }
    for (const wrong of [{ tabId: "3" }, { url: undefined }]) expect(f.fire("message", { ...msg, ...wrong }, POPUP, () => undefined)).toEqual([undefined]);
  });

  it("fromOwnPage wants the extension's id and one of its own pages", () => {
    const c = { runtime: { id: "extid" } } as Chrome;
    expect(fromOwnPage(c, { id: "extid", url: "chrome-extension://extid/popup.html" })).toBe(true);
    expect(fromOwnPage(c, { id: "extid", url: "chrome-extension://extidx/popup.html" })).toBe(false);
    expect(fromOwnPage(c, { id: "extid" })).toBe(false);
  });

  it.each([
    ["no request sent", null, "the save did not finish in 5 minutes"],
    ["its post sent", { text: "it may be there", look: "the library" }, "the save did not finish in 5 minutes; it may be there"],
  ])("gives up after five minutes on a save that never settles, with %s, so a later click starts again", async (_, doubt, error) => {
    const f = fakeChrome({ 4: ONE });
    const calls = held();
    let first: SaveResult | undefined;
    void f.save(4, []).then((r) => (first = r));
    await settle();
    if (doubt) await calls[0]!.env.doubt!(doubt);
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS - 100);
    expect(first, "the bound is five minutes, not less").toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    const failed = { kind: "failed", url: ONE, error, ...(doubt ? { look: doubt.look } : {}) };
    expect(first).toEqual(failed);
    expect((await f.status(4)).page).toMatchObject(failed);
    expect(calls[0]!.env.signal?.aborted, "the given-up save is told to stop").toBe(true);
    expect(f.badges.get(4)).toBe("!");
    void f.save(4, []);
    await settle();
    expect(calls, "a later click ran a save of its own").toHaveLength(2);
  });

  it("keeps Chrome from stopping it while a save runs, and only then", async () => {
    const f = fakeChrome({ 4: ONE });
    const calls = held();
    void f.save(4, []);
    await vi.advanceTimersByTimeAsync(3 * KEEP_ALIVE_MS);
    expect(KEEP_ALIVE_MS, "Chrome stops an idle worker after 30 s").toBeLessThan(30_000);
    expect(f.c.runtime.getPlatformInfo).toHaveBeenCalledTimes(3);
    calls[0]!.end(saved(ONE));
    await vi.advanceTimersByTimeAsync(3 * KEEP_ALIVE_MS);
    expect(f.c.runtime.getPlatformInfo).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["before its post", null, "Chrome stopped the extension during the save"],
    ["after its post", { text: "it may be there", look: "the library" }, "Chrome stopped the extension during the save; it may be there"],
  ])("a worker started again reports the save that was cut off %s", async (_, doubt, error) => {
    const before = fakeChrome({ 4: ONE });
    const calls = held();
    void before.save(4, []);
    await settle();
    expect((await before.status(4)).page).toMatchObject({ kind: "saving", url: ONE });
    if (doubt) await calls[0]!.env.doubt!(doubt);
    const since = Date.now();
    await before.session.set({ [resultKey(5, TWO)]: { ...saved(TWO), since } });
    await vi.advanceTimersByTimeAsync(1000);
    const after = fakeChrome({ 4: ONE, 5: TWO }, before.session);
    await settle();
    expect((await after.status(5)).page).toEqual({ ...saved(TWO), since });
    expect(after.badges.get(4)).toBe("!");
    expect((await after.status(4)).page).toEqual({ kind: "failed", url: ONE, error, since, ...(doubt ? { look: doubt.look } : {}) });
  });

  it("has the page wake it when it is stopped, and lets go of the page when the save ends", async () => {
    const f = fakeChrome({ 4: ONE });
    const calls = held();
    void f.save(4, []);
    await settle();
    const [{ func, args, target }] = vi.mocked(f.c.scripting.executeScript).mock.calls[0] as unknown as [{ func: (n: string) => void; args: [string]; target: unknown }];
    expect(target).toEqual({ tabId: 4 });
    let stopped = () => undefined as void;
    const sendMessage = vi.fn(async () => undefined);
    const port = { name: "", disconnect: vi.fn(), onDisconnect: { addListener: (l: () => void) => (stopped = l) } };
    vi.stubGlobal("chrome", { runtime: { sendMessage, connect: ({ name }: { name: string }) => (f.fire("connect", Object.assign(port, { name }) satisfies Port), port) } });
    func(...args);
    vi.unstubAllGlobals();
    expect([port.disconnect.mock.calls.length, sendMessage.mock.calls.length]).toEqual([0, 0]);
    calls[0]!.end(saved(ONE));
    await settle();
    expect(port.disconnect).toHaveBeenCalledTimes(1);
    stopped();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    f.fire("connect", port);
    expect(port.disconnect, "a page that connects after the save ended").toHaveBeenCalledTimes(2);
  });

  it("saves a second page of the tab on its own while the first is still being saved", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    const first = f.save(1, []);
    await settle();
    expect(f.badges.get(1)).toBe("…");
    f.tabs[1] = TWO;
    const second = f.save(1, ["keep"]);
    await settle();
    expect(calls.map((c) => c.tags())).toEqual([[], ["keep"]]);
    calls[0]!.end(saved(ONE));
    expect(await first).toEqual(saved(ONE));
    expect(f.badges.get(1), "the second page is still being saved").toBe("…");
    calls[1]!.end(saved(TWO));
    expect(await second).toEqual(saved(TWO));
    expect(f.badges.get(1)).toBe("✓");
  });

  it("adds tags to a save still under way, and names those that come after it was sent", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    const menu = f.save(1, []);
    await settle();
    void f.save(1, ["in time"]);
    const popup = f.save(1, ["in time"]);
    await settle();
    expect(calls[0]!.tags()).toEqual(["in time"]);
    await vi.advanceTimersByTimeAsync(1000);
    const asked = Date.now();
    const late = f.save(1, ["late", "in time"]);
    await settle();
    calls[0]!.end(saved(ONE));
    expect(calls).toHaveLength(1);
    expect(await Promise.all([menu, popup, late])).toEqual([saved(ONE), saved(ONE), { ...saved(ONE), lostTags: ["late"] }]);
    expect((await f.status(1)).page).toMatchObject({ kind: "saved", lostTags: ["late"], since: asked });
  });

  it("names the tags a download cannot hold", async () => {
    const f = fakeChrome({ 1: ONE });
    const down: SaveResult = { kind: "downloaded", url: ONE, title: "T", filename: "x.html", downloadId: 1, reason: "r", warnings: [] };
    vi.mocked(saveTab).mockImplementation(async (_e, _t, tags) => (tags(), down));
    expect(await f.save(1, ["a"])).toEqual({ ...down, lostTags: ["a"] });
  });

  it("answers a popup that waits when the running save ends", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    void f.save(1, []);
    await settle();
    let answer: Status | undefined;
    void f.status(1, true).then((s) => (answer = s));
    await settle();
    expect(answer).toBeUndefined();
    calls[0]!.end(saved(ONE));
    await settle();
    expect(answer?.page).toMatchObject(saved(ONE));
  });

  it("lets no request in before it has reported the saves an earlier worker left", async () => {
    const f0 = fakeChrome({ 1: ONE });
    held();
    void f0.save(1);
    await settle();
    let release: () => void = () => undefined;
    const get = f0.session.get.bind(f0.session);
    vi.spyOn(f0.session, "get").mockImplementationOnce(async (keys) => (await new Promise<void>((r) => (release = r)), get(keys)));
    vi.mocked(saveTab).mockClear();
    const f = fakeChrome({ 1: ONE }, f0.session);
    const page = f.status(1);
    void f.save(1);
    await settle();
    expect(saveTab).not.toHaveBeenCalled();
    release();
    expect((await page).page).toMatchObject({ kind: "failed", error: "Chrome stopped the extension during the save" });
    await settle();
    expect(saveTab).toHaveBeenCalledTimes(1);
    expect((await f.status(1)).page).toMatchObject({ kind: "saving" });
  });

  it("records when a later click joined a save, before the save ends", async () => {
    const f = fakeChrome({ 1: ONE });
    held();
    void f.save(1);
    await vi.advanceTimersByTimeAsync(1000);
    void f.save(1);
    await settle();
    expect((await f.status(1)).page).toMatchObject({ kind: "saving", since: Date.now() });
  });

  it("answers a popup that waits with the page it waited for, though the tab moved on", async () => {
    const f = fakeChrome({ 1: ONE, 2: TWO });
    const calls = held();
    void f.save(1);
    await settle();
    void f.save(2);
    await settle();
    const answer = f.status(1, true);
    await settle();
    f.tabs[1] = TWO;
    calls[0]!.end(saved(ONE));
    expect((await answer).page).toMatchObject(saved(ONE));
  });

  it.each<[string, string | undefined, string]>([
    ["shows another page by then", TWO, `the tab moved on to ${TWO} before the page was read; reopen this popup to save that page`],
    ["shows by then a page with a login in an address inside its URL", `${TWO}/https://reader:s3cret@blog.example/`, `the tab moved on to ${TWO}/https://blog.example/ before the page was read; reopen this popup to save that page`],
    ["is closed by then", undefined, "the tab was closed before the page was read"],
  ])("refuses, on the badge too, a page whose tab %s", async (_, url, error) => {
    const f = fakeChrome({ 1: ONE, 2: TWO });
    if (url) f.tabs[1] = url.replace("://", "://bob:s3cret@");
    else delete f.tabs[1];
    f.fire("clicked", { menuItemId: MENU_ID }, { id: 1, url: ONE.replace("://", "://bob:s3cret@") });
    await settle();
    expect(saveTab).not.toHaveBeenCalled();
    expect((await f.status(url ? 1 : 2)).others).toMatchObject([{ kind: "failed", url: ONE, error }]);
    expect(f.badges.get(url ? 1 : undefined)).toBe("!");
  });

  it.each<[string, "menu" | "popup", string | undefined]>([
    ["from the menu, its tab closed", "menu", undefined],
    ["from the popup, its tab closed", "popup", undefined],
    ["from the menu, its tab moved on and then closed", "menu", TWO],
  ])("tells a private window's refused page in private windows only, asked %s", async (_, by, now) => {
    const f = fakeChrome({ 1: ONE, 2: TWO, 3: TWO }, undefined, [1, 3]);
    if (now) f.tabs[1] = now;
    else delete f.tabs[1];
    if (by === "menu") f.fire("clicked", { menuItemId: MENU_ID }, { id: 1, url: ONE, incognito: true });
    else await f.ask({ type: "page-archiver:save", tabId: 1, url: ONE, tags: [], incognito: true });
    await settle();
    delete f.tabs[1];
    expect((await f.status(2)).others).toEqual([]);
    expect((await f.status(3)).others).toMatchObject([{ kind: "failed", url: ONE }]);
    expect(f.badges.get(undefined) ?? "").toBe("");
  });

  it("adds a click's tags to the save of the page it was made for, though the tab moved on", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    void f.save(1);
    await settle();
    f.tabs[1] = TWO;
    void f.saveUrl(1, ONE, ["a"]);
    await settle();
    expect(calls.map((c) => c.tags())).toEqual([["a"]]);
  });
});
