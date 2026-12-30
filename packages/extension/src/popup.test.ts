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
  ])("says what happened: %s", (_, result, text) => {
    expect(describeResult(result, `${URL_}#part`)).toBe(text);
  });
});

describe("the popup's page", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Asked = { type: string; wait?: boolean; seen?: Seen[] };

  async function open(answer: (message: Asked) => Promise<unknown>, url = URL_) {
    const seen: Seen[] = [];
    vi.resetModules();
    document.body.innerHTML = /<main>.*<\/main>/s.exec(readFileSync(join(import.meta.dirname, "../static/popup.html"), "utf8"))![0];
    vi.stubGlobal("chrome", {
      runtime: { id: "extid", sendMessage: async (m: Asked) => (m.type === "page-archiver:seen" ? void seen.push(...m.seen!) : answer(m)) },
      tabs: { query: async () => [{ id: 1, url, title: "One" }] },
      storage: { local: memoryStore() },
    });
    await import("./popup.ts");
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("#server")!.value).not.toBe(""));
    const text = () => document.querySelector("#status")!.textContent;
    const button = document.querySelector<HTMLButtonElement>("#save")!;
    return { text, seen, button, save: () => button.click() };
  }

  const none: Status = { page: null, others: [] };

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
});
