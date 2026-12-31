import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeChrome, held, ONE, saved, settle, TWO } from "./background-testing.ts";
import { resultKey, type SaveResult } from "./protocol.ts";
import { saveTab } from "./save.ts";
import { memoryStore } from "./testing.ts";

vi.mock("./save.ts", () => ({ saveTab: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(saveTab).mockReset().mockImplementation(async (_env, tab, tags) => (tags(), saved(tab.url!)));
});
afterEach(() => void vi.useRealTimers());

describe("what the badge shows and a popup is told", () => {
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
    expect(f.badges.get(1)).toBeUndefined();
  });

  it("tells of a page that failed after the tab left it or closed, and keeps the ! until a popup has shown it", async () => {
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
    expect((await f.status(1)).others, "no popup has shown them yet").toHaveLength(2);
    await f.see(1, [...told.others, { url: f.tabs[3]!, since: Date.now() }]);
    expect([f.badges.get(1), f.badges.get(undefined), f.badges.get(3)]).toEqual(["✓", "", "!"]);
    expect((await f.status(1)).others).toEqual([]);
    delete f.tabs[3];
    expect((await f.status(1)).others, "only its own tab's popup could have shown it").toHaveLength(1);
  });

  it("ends at the badge of the page the tab shows, whatever ended before or after it", async () => {
    const f = fakeChrome({ 1: ONE });
    vi.mocked(saveTab).mockResolvedValueOnce({ kind: "failed", url: ONE, error: "boom" });
    await f.save(1);
    f.tabs[1] = TWO;
    await f.save(1);
    expect(f.badges.get(1), "the failure is not told yet").toBe("!");
    await f.see(1, (await f.status(1)).others);
    expect(f.badges.get(1)).toBe("✓");
    f.tabs[1] = ONE;
    const calls = held();
    void f.save(1);
    await settle();
    f.tabs[1] = "https://t.test/three";
    void f.save(1);
    await settle();
    calls[1]!.end(saved(f.tabs[1]));
    await settle();
    expect(f.badges.get(1)).toBe("…");
    calls[0]!.end(saved(ONE));
    await settle();
    expect(f.badges.get(1)).toBe("✓");
  });

  it("does not repeat a failure its own popup showed when the tab moves on, but tells of a newer one", async () => {
    const f = fakeChrome({ 1: ONE });
    vi.mocked(saveTab).mockResolvedValue({ kind: "failed", url: ONE, error: "boom" });
    await f.save(1);
    await f.see(1, [{ url: ONE, since: Date.now() }]);
    expect(f.badges.get(1), "the page still shows how it ended").toBe("!");
    f.tabs[1] = TWO;
    expect((await f.status(1)).others).toEqual([]);
    f.tabs[1] = ONE;
    expect((await f.status(1)).others, "the page itself is not another page").toEqual([]);
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(1000);
    await f.save(1);
    expect((await f.status(1)).others).toEqual([]);
    await f.see(1, [{ url: ONE, since: before }, { url: TWO, since: Date.now() }]);
    f.tabs[1] = TWO;
    expect((await f.status(1)).others).toHaveLength(1);
  });

  it.each<[string, SaveResult, string[], number, string | undefined]>([
    ["a download", { kind: "downloaded", url: ONE, title: "T", filename: "x.html", downloadId: 1, reason: "r", warnings: [] }, [], 1, "•"],
    ["tags that came too late", saved(ONE), ["late"], 1, "•"],
    ["a file left on the disk", { ...saved(ONE), warnings: ["/l/.work was left after a save that was cut off and can hold files"] } as SaveResult, [], 1, "•"],
    ["another warning", { ...saved(ONE), warnings: ["a font was not ready"] } as SaveResult, [], 0, undefined],
    ["a plain save", saved(ONE), [], 0, undefined],
  ])("after the tab left a page that ended with %s", async (_, end, late, told, badge) => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    void f.save(1);
    await settle();
    calls[0]!.tags();
    void f.save(1, late);
    await settle();
    f.tabs[1] = TWO;
    calls[0]!.end(end);
    await settle();
    expect((await f.status(1)).others).toHaveLength(told);
    expect(f.badges.get(1)).toBe(badge);
  });

  it("shows the page's own end before another page's download, and a failure before both", async () => {
    const f = fakeChrome({ 1: ONE });
    const down: SaveResult = { kind: "downloaded", url: ONE, title: "T", filename: "x.html", downloadId: 1, reason: "r", warnings: [] };
    vi.mocked(saveTab).mockResolvedValueOnce(down);
    await f.save(1);
    f.tabs[1] = TWO;
    vi.mocked(saveTab).mockResolvedValueOnce({ kind: "failed", url: TWO, error: "boom" });
    await f.save(1);
    f.tabs[1] = "https://t.test/three";
    await f.save(1);
    expect(f.badges.get(1)).toBe("!");
    await f.see(1, [{ url: TWO, since: Date.now() }]);
    expect(f.badges.get(1)).toBe("✓");
  });

  it("marks a closed tab's download on every tab without calling those pages downloaded", async () => {
    const f = fakeChrome({ 1: ONE, 2: TWO });
    const calls = held();
    void f.save(1);
    await settle();
    delete f.tabs[1];
    calls[0]!.end({ kind: "downloaded", url: ONE, title: "T", filename: "x.html", downloadId: 1, reason: "r", warnings: [] });
    await settle();
    expect(f.badges.get(undefined)).toBe("•");
    await f.see(2, [{ url: ONE, since: Date.now() }]);
    expect(f.badges.get(undefined)).toBe("");
  });

  it("does not take the end of one save as shown when another of that address was", async () => {
    const f = fakeChrome({ 1: ONE, 2: ONE, 3: ONE }, memoryStore(), [3]);
    const calls = held();
    for (const id of [1, 3]) void f.save(id);
    await settle();
    delete f.tabs[1];
    delete f.tabs[3];
    calls[1]!.end({ kind: "failed", url: ONE, error: "private" });
    await settle();
    await f.see(2, [{ url: ONE, since: Date.now() }]);
    calls[0]!.end({ kind: "failed", url: ONE, error: "boom" });
    await settle();
    expect(f.badges.get(undefined)).toBe("!");
    f.tabs[4] = TWO;
    expect((await f.status(4)).others).toMatchObject([{ error: "boom" }]);
    f.tabs[3] = TWO;
    expect((await f.status(3)).others).toMatchObject([{ error: "private" }]);
  });

  it.each<[string, number[], string | undefined]>([
    ["a tab", [], "!"],
    ["a private tab", [1], ""],
  ])("when %s with a failed save closes, puts on the badge of no tab only what a normal window may be told", async (_, privateTabs, badge) => {
    const record = { kind: "failed", url: ONE, error: "boom", since: 1, ...(privateTabs.length ? { incognito: true } : {}) };
    const f = fakeChrome({ 1: ONE }, memoryStore({ [resultKey(1, ONE)]: record }), privateTabs);
    await settle();
    delete f.tabs[1];
    f.fire("removed", 1);
    await settle();
    expect(f.badges.get(undefined)).toBe(badge);
  });

  it.each<[string, (f: ReturnType<typeof fakeChrome>) => unknown]>([
    ["is opened", (f) => ((f.tabs[2] = TWO), f.fire("created", { id: 2, incognito: true }))],
    ["changes its address", (f) => f.fire("updated", 2, { url: TWO }, { incognito: true })],
    ["is loaded again, which makes Chrome forget what the tab was given", (f) => (f.badges.delete(2), f.fire("updated", 2, { status: "complete" }, { incognito: true }))],
  ])("shows none of a normal window's news on a private tab that %s", async (_, happens) => {
    const tabs: Record<number, string> = {};
    const f = fakeChrome(tabs, memoryStore({ [resultKey(1, ONE)]: { kind: "failed", url: ONE, error: "boom", since: 1 } }), [2]);
    await settle();
    tabs[2] = TWO;
    happens(f);
    await settle();
    expect([f.badges.get(undefined), f.badges.get(2)]).toEqual(["!", ""]);
  });

  it("shows none of a normal window's news on a private tab that was open before the worker started", async () => {
    const f = fakeChrome({ 2: TWO }, memoryStore({ [resultKey(1, ONE)]: { kind: "failed", url: ONE, error: "boom", since: 1 } }), [2]);
    await settle();
    expect([f.badges.get(undefined), f.badges.get(2)]).toEqual(["!", ""]);
  });

  it.each<[string, object, string | undefined]>([
    ["changes its address", { status: "loading", url: TWO }, undefined],
    ["only finishes loading", { status: "complete" }, "✓"],
  ])("when a tab %s, its mark follows the page it shows", async (_, change, badge) => {
    const f = fakeChrome({ 1: ONE }, memoryStore({ [resultKey(1, ONE)]: { ...saved(ONE), since: 1 } }));
    await settle();
    expect(f.badges.get(1)).toBe("✓");
    f.tabs[1] = TWO;
    f.fire("updated", 1, change);
    await settle();
    expect(f.badges.get(1)).toBe(badge);
  });

  it.each<[string, Record<string, unknown>, string | undefined]>([
    ["had a mark is left, the tab takes the colour of a failure, which news may bring later", { [resultKey(1, ONE)]: { ...saved(ONE), since: 1 } }, "#b3261e"],
    ["never had one is left, the tab takes no colour of its own", {}, undefined],
  ])("when a page that %s", async (_, records, color) => {
    const f = fakeChrome({ 1: ONE }, memoryStore(records));
    await settle();
    f.tabs[1] = TWO;
    f.fire("updated", 1, { url: TWO });
    await settle();
    expect([f.badges.get(1), f.colors.get(1)]).toEqual([undefined, color]);
  });

  it("does not draw a running save in the colour a failure left on the tab", async () => {
    const f = fakeChrome({ 1: ONE }, memoryStore({ [resultKey(1, ONE)]: { ...saved(ONE), since: 1 } }));
    await settle();
    f.tabs[1] = TWO;
    f.fire("updated", 1, { url: TWO });
    await settle();
    held();
    void f.save(1);
    await settle();
    expect([f.badges.get(1), f.colors.get(1)]).toEqual(["…", "#5f6368"]);
  });

  it("keeps a user name and a password out of what it records and answers", async () => {
    const url = "https://bob:s3cret@t.test/one";
    const f = fakeChrome({ 1: url });
    vi.mocked(saveTab).mockResolvedValue({ kind: "failed", url, error: "no" });
    expect(await f.save(1)).toEqual({ kind: "failed", url: ONE, error: "no" });
    expect((await f.status(1)).page).toMatchObject({ url: ONE });
    expect(JSON.stringify(f.session.data)).not.toContain("s3cret");
  });

  it("tells of a closed private tab's page only in a private window", async () => {
    const f = fakeChrome({ 1: ONE, 2: TWO, 3: TWO }, memoryStore(), [1, 3]);
    const calls = held();
    void f.save(1);
    await settle();
    delete f.tabs[1];
    calls[0]!.end({ kind: "failed", url: ONE, error: "boom" });
    await settle();
    expect(f.badges.get(undefined)).toBe("");
    expect((await f.status(2)).others).toEqual([]);
    expect((await f.status(3)).others).toHaveLength(1);
  });

  it("forgets the pages that need no telling once their tab has left them", async () => {
    const f = fakeChrome({ 1: ONE, 2: ONE, 3: ONE });
    for (const id of [1, 2, 3]) await f.save(id);
    await f.see(1, [{ url: ONE, since: Date.now() }]);
    delete f.tabs[3];
    f.tabs[1] = TWO;
    vi.mocked(saveTab).mockResolvedValueOnce({ kind: "failed", url: TWO, error: "boom" });
    await f.save(1);
    f.tabs[1] = "https://t.test/three";
    await f.save(1);
    expect(Object.keys(f.session.data).sort()).toEqual([resultKey(1, f.tabs[1]), resultKey(1, TWO), resultKey(2, ONE)].sort());
  });

  it("leaves no record that says a finished save is running when its end cannot be written", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    const done = f.save(1);
    await settle();
    vi.spyOn(f.session, "set").mockRejectedValue(new Error("quota"));
    await expect(calls[0]!.env.doubt!({ text: "t", look: "l" }), "so nothing is sent without a record").rejects.toThrow("quota");
    calls[0]!.end(saved(ONE));
    expect(await done).toEqual(saved(ONE));
    expect(f.session.data).toEqual({});
    expect([f.badges.get(1), f.colors.get(1)], "not left grey, which news shown here later would take").toEqual([undefined, "#b3261e"]);
  });

  it("draws a badge last from the records written last", async () => {
    const f = fakeChrome({ 1: ONE });
    const calls = held();
    void f.save(1);
    await settle();
    const get = f.session.get.bind(f.session);
    vi.spyOn(f.session, "get").mockImplementationOnce(get).mockImplementationOnce(async (keys) => {
      const old = await get(keys);
      await new Promise((r) => setTimeout(r, 5));
      return old;
    });
    await f.see(1, []);
    expect(f.badges.get(1)).toBe("…");
    calls[0]!.end(saved(ONE));
    await vi.advanceTimersByTimeAsync(10);
    expect(f.badges.get(1)).toBe("✓");
  });
});
