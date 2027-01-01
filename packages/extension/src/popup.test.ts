// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describe as describeResult, parseTags } from "./popup.ts";
import type { SaveResult, Seen, Status } from "./protocol.ts";
import { memoryStore } from "./testing.ts";

const URL_ = "https://t.test/one";
const saved: SaveResult = { kind: "saved", url: URL_, title: "t", pageId: "p", libraryUrl: "l", warnings: [] };
const downloaded: SaveResult = { kind: "downloaded", url: URL_, title: "t", filename: "page-archiver/x.html", downloadId: 1, reason: "the library server is not running", warnings: [] };
const failed: SaveResult = { kind: "failed", url: URL_, error: "boom" };

const LEFT_MARK = "the page is saved and in the list, but .saving-a-1 could not be erased (EACCES: permission denied): once that is put right, pa reindex erases what is left (stop pa serve first, if it runs)";
const LEFT_FOLDER = "/lib/2026/05/x/.work was left after a save that was cut off and can hold files of an earlier capture: look in it, then delete it";

describe("the popup", () => {
  it("reads tags split by commas, without empties or repeats", () => {
    expect(parseTags(" machine learning, long-read ,,ideas, ideas ")).toEqual(["machine learning", "long-read", "ideas"]);
    expect(parseTags("   ")).toEqual([]);
  });

  it.each<[string, SaveResult, string]>([
    ["saved", saved, "Saved ✓"],
    ["one warning", { ...saved, warnings: ["a"] }, "Saved ✓ (1 warning)"],
    ["two warnings", { ...saved, warnings: ["a", "b"] }, "Saved ✓ (2 warnings)"],
    ["tags too late", { ...saved, lostTags: ["a", "to read"] }, "Saved ✓. Tags not saved: a, to read. Add them in the library"],
    ["downloaded", { ...downloaded, filename: "C:\\down\\x.html", warnings: ["a"] }, "Downloaded x.html instead: the library server is not running (1 warning)"],
    ["tags on a download", { ...downloaded, lostTags: ["a"] }, "Downloaded x.html instead: the library server is not running. The file does not hold the tags: a"],
    ["failed", failed, "Not saved: boom"],
    ["unsure", { ...failed, look: "the download folder" }, "Perhaps not saved: boom. Look in the download folder before you save it again"],
    ["another page", { ...saved, url: "https://t.test/two" }, "https://t.test/two: Saved ✓"],
    ["another page, with a login in an address inside its URL", { ...saved, url: "https://t.test/https://reader:s3cret@blog.example/" }, "https://t.test/https://blog.example/: Saved ✓"],
    ["a mark left on the disk", { ...saved, warnings: ["a", LEFT_MARK] }, `Saved ✓ (2 warnings). ${LEFT_MARK}`],
    ["a folder left on the disk, and tags too late", { ...saved, warnings: [LEFT_FOLDER], lostTags: ["t"] }, `Saved ✓ (1 warning). Tags not saved: t. Add them in the library. ${LEFT_FOLDER}`],
    ["control characters in what is left", { ...saved, warnings: [LEFT_FOLDER.replace("/lib/", "/l\u0000i\nb\u202e<b>\u2028\u2029/")] }, `Saved ✓ (1 warning). ${LEFT_FOLDER.replace("/lib/", "/l i b <b> /")}`],
  ])("says what happened: %s", (_, result, text) => {
    expect(describeResult(result, `${URL_}#part`)).toBe(text);
  });
});

describe("the popup's page", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Asked = { type: string; wait?: boolean; seen?: Seen[] };

  async function open(answer: (message: Asked) => Promise<unknown>, url = URL_, opts: { incognito?: boolean; title?: string; store?: ReturnType<typeof memoryStore> } = {}) {
    const store = opts.store ?? memoryStore();
    const seen: Seen[] = [];
    vi.resetModules();
    document.body.innerHTML = /<main>.*<\/main>/s.exec(readFileSync(join(import.meta.dirname, "../static/popup.html"), "utf8"))![0];
    vi.stubGlobal("chrome", {
      runtime: { id: "extid", sendMessage: async (m: Asked) => (m.type === "page-archiver:seen" ? void seen.push(...m.seen!) : answer(m)) },
      tabs: { query: async () => [{ id: 1, url, title: opts.title ?? "One", incognito: opts.incognito }] },
      storage: { local: store },
    });
    await import("./popup.ts");
    if (!opts.store) await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("#server")!.value).not.toBe(""));
    const text = () => document.querySelector("#status")!.textContent;
    const button = document.querySelector<HTMLButtonElement>("#save")!;
    return { text, seen, button, store, save: () => button.click() };
  }

  const none: Status = { page: null, others: [] };

  const NESTED = "https://b\u00fccher.example/2026/https://r\u00e9ader:s3cret@blog.example/a%20b%26";
  const HREF = new URL(NESTED).href;
  const LISTED = HREF.replace("r%C3%A9ader:s3cret@", "");
  const LONG = `/${"b".repeat(5000)}`;
  const SLASHES = "%2F".repeat(2000);

  it.each([
    ["the browser's short form of the URL", HREF, NESTED.replace("https://", "").replace("%20", " "), LISTED],
    ["the whole URL", HREF, HREF, LISTED],
    ["a long URL with its middle cut out", HREF + LONG, `${HREF}${LONG.slice(0, 2000)}…${LONG.slice(0, 1900)}`, LISTED + LONG],
    ["a long encoded URL with its middle cut out", HREF + SLASHES, `${HREF}${SLASHES.slice(0, 1950)}…${SLASHES.slice(0, 1900)}`, LISTED + SLASHES],
    ["the source of a page", `view-source:${HREF}`, `view-source:${HREF.replace("https://", "")}`, `view-source:${LISTED}`],
    ["no title", HREF, "", LISTED],
    ["the page's own title", HREF, "Kelp", "Kelp"],
    ["the page's own title that starts as its URL does", HREF, HREF.replace("a%20b", "kelp"), HREF.replace("a%20b", "kelp")],
    ["the page's own title with such an address in it", HREF, `Copy of ${HREF}`, `Copy of ${HREF}`],
    ["the browser's short form of a URL with no login", "https://t.test/a", "t.test/a", "t.test/a"],
  ])("names the page without a login in an address inside its URL, for %s", async (_, url, title, shown) => {
    await open(async () => none, url, { title });
    const page = document.querySelector<HTMLElement>("#page")!;
    expect(page.textContent).toBe(shown);
    expect(page.title).not.toContain("s3cret");
  });

  it("shows a save still running, then its end, with an earlier page's failure", async () => {
    let end: (s: Status) => void = () => undefined;
    const p = await open(async (m) => (m.wait ? new Promise((r) => (end = r)) : { page: { kind: "saving", url: URL_, since: 1 }, others: [{ ...failed, url: "https://t.test/two", since: 1 }] }));
    await vi.waitFor(() => expect(p.text()).toBe("https://t.test/two: Not saved: boom — Saving…"));
    expect(p.seen, "a save still running has no end to have been shown").toEqual([{ url: "https://t.test/two", since: 1 }]);
    end({ page: { ...saved, since: 2 }, others: [] });
    await vi.waitFor(() => expect(p.text()).toBe("https://t.test/two: Not saved: boom — Saved ✓"));
    expect(p.seen[1]).toEqual({ url: URL_, since: 2 });
  });

  it("does not stay at Saving… when the save it waits for left no record", async () => {
    let end: (s: Status) => void = () => undefined;
    const p = await open(async (m) => (m.wait ? new Promise((r) => (end = r)) : { page: { kind: "saving", url: URL_, since: 1 }, others: [] }));
    await vi.waitFor(() => expect(p.text()).toBe("Saving…"));
    end(none);
    await vi.waitFor(() => expect(p.text()).toBe(""));
  });

  it("tells of another page's failure even when Save was pressed first", async () => {
    let earlier: (s: Status) => void = () => undefined;
    const asked: Asked[] = [];
    const p = await open((m) => (asked.push(m), m.type === "page-archiver:status" ? new Promise((r) => (earlier = r)) : Promise.resolve(saved)));
    p.save();
    expect(asked.at(-1)).toEqual({ type: "page-archiver:save", tabId: 1, url: URL_, tags: [] });
    expect(p.button.disabled).toBe(true);
    await vi.waitFor(() => expect(p.text()).toBe("Saved ✓"));
    await vi.waitFor(() => expect(p.button.disabled).toBe(false));
    expect(p.seen).toEqual([{ url: URL_, since: expect.any(Number) }]);
    expect(Math.abs(Date.now() - p.seen[0]!.since)).toBeLessThan(10_000);
    earlier({ page: null, others: [{ ...failed, url: "https://t.test/two", since: 1 }] });
    await vi.waitFor(() => expect(p.text()).toBe("https://t.test/two: Not saved: boom — Saved ✓"));
  });

  it("never shows an earlier save's end over the one just asked for", async () => {
    let earlier: (s: Status) => void = () => undefined;
    const p = await open((m) => new Promise((r) => (m.type === "page-archiver:status" ? (earlier = r) : undefined)));
    p.save();
    earlier({ page: { ...saved, since: 1 }, others: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(p.text()).toBe("Saving…");
    expect(p.seen).toEqual([]);
  });

  it("tells of an earlier page's failure on a page that cannot be saved", async () => {
    const p = await open(async () => ({ page: null, others: [{ ...failed, since: 1 }] }), "chrome://newtab/");
    await vi.waitFor(() => expect(p.text()).toBe(`${URL_}: Not saved: boom — Only http and https pages can be saved.`));
  });

  it.each<[string, number, string]>([
    ["this save's", 60_000, "Perhaps not saved: cut off. Look in the library before you save it again"],
    ["only an earlier save's", -60_000, "Not saved: channel closed"],
  ])("when the worker is stopped during a save, reads the record if it is %s", async (_, offset, text) => {
    let asked = false;
    const p = await open(async (m) => {
      if (m.type === "page-archiver:save") {
        asked = true;
        throw new Error("channel closed");
      }
      if (!asked) return none;
      if (!m.wait) return { page: { kind: "saving", url: URL_, since: Date.now() + 60_000 }, others: [] };
      return { page: { ...failed, error: "cut off", look: "the library", since: Date.now() + offset }, others: [{ ...failed, url: "https://t.test/two", since: Date.now() + 60_000 }] };
    });
    p.save();
    await vi.waitFor(() => expect(p.text()).toBe(`https://t.test/two: Not saved: boom — ${text}`));
  });

  it("when the worker is stopped without an answer and the tab has moved on, still finds the save's record", async () => {
    let asked = false;
    const p = await open(async (m) => {
      if (m.type === "page-archiver:save") return void (asked = true);
      return asked ? { page: null, others: [{ ...failed, error: "cut off", since: Date.now() + 60_000 }] } : none;
    });
    p.save();
    await vi.waitFor(() => expect(p.text()).toBe("Not saved: cut off"));
  });

  it.each<[string, (m: Asked) => Promise<unknown>]>([
    ["cannot be asked either", async () => Promise.reject(new Error("gone"))],
    ["says the save still runs", async () => ({ page: { kind: "saving", url: URL_, since: Date.now() + 60_000 }, others: [] })],
  ])("says the worker did not answer when it %s", async (_, status) => {
    const p = await open(async (m) => (m.type === "page-archiver:save" ? undefined : status(m)));
    p.save();
    await vi.waitFor(() => expect(p.text()).toBe("Not saved: the extension's service worker did not answer"));
    expect(p.button.disabled).toBe(false);
  });

  const asks = () => {
    const saves: Asked[] = [];
    let end: (r: SaveResult) => void = () => undefined;
    const answer = (m: Asked) => (m.type === "page-archiver:save" ? (saves.push(m), new Promise<SaveResult>((r) => (end = r))) : Promise.resolve(none));
    return { saves, answer, end: () => end(saved) };
  };

  it("cannot be asked to save before it is ready to", async () => {
    const store = memoryStore();
    let read: () => void = () => undefined;
    const get = store.get.bind(store);
    store.get = async (keys) => (await new Promise<void>((r) => (read = r)), get(keys));
    const a = asks();
    const p = await open(a.answer, URL_, { store });
    await new Promise((r) => setTimeout(r, 20));
    expect(p.button.disabled).toBe(true);
    read();
    await vi.waitFor(() => expect(p.button.disabled).toBe(false));
    p.save();
    expect(a.saves).toHaveLength(1);
  });

  it.each<[string, KeyboardEventInit, number]>([
    ["Enter", { key: "Enter" }, 1],
    ["Enter that ends a composition", { key: "Enter", isComposing: true }, 0],
    ["another key", { key: "a" }, 0],
  ])("in the tags field, %s saves %s time(s)", async (_, init, count) => {
    const a = asks();
    await open(a.answer);
    const tags = document.querySelector<HTMLInputElement>("#tags")!;
    tags.value = "a, b";
    tags.dispatchEvent(new KeyboardEvent("keydown", init));
    tags.dispatchEvent(new KeyboardEvent("keydown", init));
    expect(a.saves).toHaveLength(count);
    if (count) expect(a.saves[0]).toMatchObject({ tags: ["a", "b"] });
  });

  it("says it is busy only while its save runs", async () => {
    const a = asks();
    const p = await open(a.answer);
    const busy = () => p.button.getAttribute("aria-busy") === "true";
    expect(busy()).toBe(false);
    p.save();
    expect(busy()).toBe(true);
    a.end();
    await vi.waitFor(() => expect(busy()).toBe(false));
  });

  it("says that a save is asked for from a private window", async () => {
    const a = asks();
    const p = await open(a.answer, URL_, { incognito: true });
    p.save();
    expect(a.saves[0]).toMatchObject({ incognito: true });
  });

  const field = () => document.querySelector<HTMLInputElement>("#server")!;
  const said = () => document.querySelector("#server-status")!;
  const submitIsStopped = () => !document.querySelector("#server-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  const type = (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event("input"));
  };

  it.each<[string, string, boolean, string, string]>([
    ["Set with a typed address", "http://127.0.0.1:1", true, "http://127.0.0.1:1/", "http://127.0.0.1:1/"],
    ["a typed address and no Set", "http://127.0.0.1:2", false, "http://127.0.0.1:2", "http://127.0.0.1:9/"],
    ["Set with nothing typed", "", true, "http://127.0.0.1:9/", "http://127.0.0.1:9/"],
  ])("before the stored server is read, %s is neither lost nor sent by the form itself", async (_, typed, press, shown, kept) => {
    const store = memoryStore({ server: "http://127.0.0.1:9/" });
    let read: () => void = () => undefined;
    const get = store.get.bind(store);
    store.get = async (keys) => {
      const before = await get(keys);
      await new Promise<void>((r) => (read = r));
      return before;
    };
    const p = await open(async () => none, URL_, { store });
    await new Promise((r) => setTimeout(r, 20));
    if (typed) type(typed);
    if (press) expect(submitIsStopped()).toBe(true);
    read();
    await vi.waitFor(() => expect(p.button.disabled).toBe(false));
    expect(field().value).toBe(shown);
    expect(field().validity.customError).toBe(false);
    expect(store.data["server"]).toBe(kept);
  });

  it.each<[string, string, Error | undefined, string, string | undefined]>([
    ["was set", "http://127.0.0.1:1/", undefined, "Set ✓", "saved"],
    ["could not be stored", "http://127.0.0.1:1/", new Error("quota exceeded"), "Not set: quota exceeded", "failed"],
    ["is refused", "localhost:1", undefined, "", undefined],
  ])("says when the server address %s, beside the save's own message", async (_, address, error, message, kind) => {
    const p = await open(async () => ({ page: { ...failed, since: 1 }, others: [] }));
    await vi.waitFor(() => expect(p.text()).toBe("Not saved: boom"));
    if (error) p.store.set = async () => Promise.reject(error);
    type(address);
    submitIsStopped();
    await vi.waitFor(() => expect(said().textContent).toBe(message));
    expect(said().getAttribute("role")).toBe("status");
    expect((said() as HTMLElement).dataset["kind"]).toBe(kind);
    expect(p.text()).toBe("Not saved: boom");
    submitIsStopped();
    expect(said().textContent, "emptied first, so the same message is announced again").toBe("");
    await vi.waitFor(() => expect(said().textContent).toBe(message));
    type("http://127.0.0.1:3/");
    expect(said().textContent).toBe("");
  });
});
