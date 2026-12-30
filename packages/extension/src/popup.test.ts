// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describe as describeResult, parseTags } from "./popup.ts";
import type { SaveResult, Status } from "./protocol.ts";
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
    ["downloaded", { ...downloaded, warnings: ["a"] }, "Downloaded x.html instead: the library server is not running (1 warning)"],
    ["tags on a download", { ...downloaded, lostTags: ["a"] }, "Downloaded x.html instead: the library server is not running. The file does not hold the tags: a"],
    ["failed", failed, "Not saved: boom"],
    ["unsure", { ...failed, unsure: true }, "Perhaps not saved: boom. Look in the library before you save it again"],
    ["another page", { ...saved, url: "https://t.test/two" }, "https://t.test/two: Saved ✓"],
  ])("says what happened: %s", (_, result, text) => {
    expect(describeResult(result, `${URL_}#part`)).toBe(text);
  });
});

describe("the popup's page", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function open(answer: (message: { type: string; wait?: boolean }) => Promise<unknown>, url = URL_) {
    vi.resetModules();
    document.body.innerHTML = /<main>.*<\/main>/s.exec(readFileSync(join(import.meta.dirname, "../static/popup.html"), "utf8"))![0];
    vi.stubGlobal("chrome", {
      runtime: { id: "extid", sendMessage: answer },
      tabs: { query: async () => [{ id: 1, url, title: "One" }] },
      storage: { local: memoryStore() },
    });
    await import("./popup.ts");
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("#server")!.value).not.toBe(""));
    const text = () => document.querySelector("#status")!.textContent;
    return { text, save: () => document.querySelector<HTMLButtonElement>("#save")!.click() };
  }

  const none: Status = { page: null, others: [] };

  it("shows a save still running, then its end, with an earlier page's failure", async () => {
    let end: (s: Status) => void = () => undefined;
    const p = await open(async (m) => (m.wait ? new Promise((r) => (end = r)) : { page: { kind: "saving", url: URL_, doubt: "", since: 1 }, others: [{ ...failed, url: "https://t.test/two", since: 1 }] }));
    await vi.waitFor(() => expect(p.text()).toBe("https://t.test/two: Not saved: boom — Saving…"));
    end({ page: { ...saved, since: 1 }, others: [] });
    await vi.waitFor(() => expect(p.text()).toBe("https://t.test/two: Not saved: boom — Saved ✓"));
  });

  it("tells of another page's failure even when Save was pressed first", async () => {
    let earlier: (s: Status) => void = () => undefined;
    const p = await open((m) => (m.type === "page-archiver:status" ? new Promise((r) => (earlier = r)) : Promise.resolve(saved)));
    p.save();
    await vi.waitFor(() => expect(p.text()).toBe("Saved ✓"));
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
      return asked ? { page: { ...failed, error: "cut off", unsure: true, since: Date.now() + offset }, others: [] } : none;
    });
    p.save();
    await vi.waitFor(() => expect(p.text()).toBe(text));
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
});
