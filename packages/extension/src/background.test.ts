import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromOwnPage, install, KEEP_ALIVE_MS, MENU_ID, SAVE_TIMEOUT_MS } from "./background.ts";
import { saveTab, type Env } from "./save.ts";
import type { Chrome, Port } from "./chrome.ts";
import { resultKey, type SaveResult, type Status } from "./protocol.ts";
import { memoryStore } from "./testing.ts";

const saved = (url: string): SaveResult => ({ kind: "saved", url, title: "T", pageId: "p", libraryUrl: "http://127.0.0.1:47320/", warnings: [] });

vi.mock("./save.ts", () => ({ saveTab: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(saveTab).mockReset().mockImplementation(async (_env, tab, tags) => (tags(), saved(tab.url!)));
});
afterEach(() => void vi.useRealTimers());

const POPUP = { id: "extid", url: "chrome-extension://extid/popup.html?tab=3" };

function fakeChrome(tabs: Record<number, string>, session = memoryStore()) {
  const listeners: Record<string, Array<(...a: never[]) => unknown>> = {};
  const on = (name: string) => ({ addListener: (f: (...a: never[]) => unknown) => (listeners[name] ??= []).push(f) });
  const menus: unknown[] = [];
  const badges = new Map<number | undefined, string>();
  const c = {
    runtime: { id: "extid", onInstalled: on("installed"), onMessage: on("message"), onConnect: on("connect"), getPlatformInfo: vi.fn(async () => ({})) },
    contextMenus: { create: (p: unknown) => menus.push(p), removeAll: (cb: () => void) => cb(), onClicked: on("clicked") },
    action: { setBadgeText: async (p: { tabId?: number; text: string }) => void badges.set(p.tabId, p.text), setBadgeBackgroundColor: async () => undefined },
    storage: { local: memoryStore(), session },
    tabs: {
      get: async (id: number) => {
        if (!tabs[id]) throw new Error(`No tab with id: ${id}.`);
        return { id, url: tabs[id] };
      },
    },
    scripting: { executeScript: vi.fn(async () => []) },
  } as unknown as Chrome;
  const fire = (name: string, ...args: unknown[]) => (listeners[name] ?? []).map((f) => (f as (...a: unknown[]) => unknown)(...args));
  const ask = <T>(message: unknown) => new Promise<T>((resolve) => void fire("message", message, POPUP, resolve));
  const status = (tabId: number, wait = false) => ask<Status>({ type: "page-archiver:status", tabId, wait });
  return { c, fire, ask, status, menus, badges, session, tabs, save: install(c, c as unknown as Env) };
}

function held() {
  const calls: Array<{ env: Env; tags: () => string[]; end: (r: SaveResult) => void }> = [];
  vi.mocked(saveTab).mockImplementation((env, _tab, tags) => new Promise((end) => calls.push({ env, tags, end })));
  return calls;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

const ONE = "https://t.test/one";
const TWO = "https://t.test/two";

describe("the service worker", () => {
  it("adds the context menu item on install, and saves the tab it is clicked in", async () => {
    const f = fakeChrome({ 9: ONE, 10: TWO });
    f.fire("installed");
    expect(f.menus).toEqual([{ id: MENU_ID, title: "Save page to archive", contexts: ["page"] }]);
    f.fire("clicked", { menuItemId: MENU_ID }, { id: 9 });
    f.fire("clicked", { menuItemId: "something-else" }, { id: 10 });
    await settle();
    expect(f.session.data[resultKey(9, ONE)]).toMatchObject({ kind: "saved", url: ONE });
    expect([...f.badges]).toEqual([[9, "✓"]]);
  });

  it("answers the popup's save request, and nobody else's", async () => {
    const f = fakeChrome({ 3: ONE });
    const msg = { type: "page-archiver:save", tabId: 3, tags: ["x"] };
    expect(await f.ask(msg)).toEqual(saved(ONE));
    for (const sender of [{ id: "extid", url: "https://evil.test/", tab: { id: 1 } }, { id: "other", url: "chrome-extension://other/x.html" }]) {
      expect(f.fire("message", msg, sender, () => undefined)).toEqual([undefined]);
      expect(f.fire("message", { type: "page-archiver:status", tabId: 3, wait: false }, sender, () => undefined)).toEqual([undefined]);
    }
    expect(f.fire("message", { ...msg, tabId: "3" }, POPUP, () => undefined)).toEqual([undefined]);
  });

  it("fromOwnPage wants the extension's id and one of its own pages", () => {
    const c = { runtime: { id: "extid" } } as Chrome;
    expect(fromOwnPage(c, { id: "extid", url: "chrome-extension://extid/popup.html" })).toBe(true);
    expect(fromOwnPage(c, { id: "extid", url: "chrome-extension://extidx/popup.html" })).toBe(false);
    expect(fromOwnPage(c, { id: "extid" })).toBe(false);
  });

  it.each([
    ["no request sent", "", "the save did not finish in 5 minutes", undefined],
    ["its post sent", "it may be there", "the save did not finish in 5 minutes; it may be there", true],
  ])("gives up after five minutes on a save that never settles, with %s, so a later click starts again", async (_, doubt, error, unsure) => {
    const f = fakeChrome({ 4: ONE });
    const calls = held();
    let first: SaveResult | undefined;
    void f.save(4, []).then((r) => (first = r));
    await settle();
    if (doubt) await calls[0]!.env.doubt!(doubt);
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS - 100);
    expect(first, "the bound is five minutes, not less").toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    const failed = { kind: "failed", url: ONE, error, ...(unsure ? { unsure } : {}) };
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
    ["before its post", "", "Chrome stopped the extension during the save"],
    ["after its post", "it may be there", "Chrome stopped the extension during the save; it may be there"],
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
    expect((await after.status(4)).page).toMatchObject({ kind: "failed", url: ONE, error, since });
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

  it("shows a tab's ✓ whatever happened in another tab, and answers for a tab since closed", async () => {
    const f = fakeChrome({ 1: ONE, 2: TWO });
    vi.mocked(saveTab).mockResolvedValueOnce({ kind: "failed", url: TWO, error: "boom" });
    await f.save(2, []);
    await f.save(1, []);
    expect(f.badges.get(1)).toBe("✓");
    delete f.tabs[2];
    expect((await f.status(2)).others).toMatchObject([{ url: TWO, error: "boom" }]);
  });

  it("does not put a page's ✓ on the next page of the tab", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    void f.save(1, []);
    await settle();
    f.tabs[1] = TWO;
    calls[0]!.end(saved(ONE));
    await settle();
    expect(f.badges.get(1)).toBe("");
  });

  it("tells of a page that failed after the tab left it or closed, once, and keeps the ! until then", async () => {
    const f = fakeChrome({ 1: ONE, 2: "https://t.test/closing", 3: "https://t.test/other" });
    const calls = held();
    const fail = (url: string): SaveResult => ({ kind: "failed", url, error: "boom" });
    void f.save(1, []);
    void f.save(2, []);
    void f.save(3, []);
    await settle();
    f.tabs[1] = TWO;
    const closing = f.tabs[2]!;
    delete f.tabs[2];
    void f.save(1, []);
    await settle();
    for (const [i, url] of [ONE, closing, f.tabs[3]!].entries()) calls[i]!.end(fail(url));
    await settle();
    calls[3]!.end(saved(TWO));
    await settle();
    expect([f.badges.get(1), f.badges.get(undefined)]).toEqual(["!", "!"]);
    const told = await f.status(1);
    expect(told.page).toMatchObject(saved(TWO));
    expect(told.others.map((r) => r.url).sort(), "not the failure of a tab still open").toEqual([closing, ONE]);
    expect([f.badges.get(1), f.badges.get(undefined)]).toEqual(["✓", ""]);
    expect((await f.status(1)).others).toEqual([]);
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
});
