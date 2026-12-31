import { EventEmitter } from "node:events";
import type { Frame } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_AGAIN_MS, FRAME_DEADLINE_MS, SNAPSHOT_DEADLINE_MS } from "./answers.ts";
import { createRecorder, type ResponseLike, type ResponseSource } from "./recorder.ts";
import { createResolver } from "./resources.ts";

interface FakeOpts {
  status?: number;
  type?: string;
  body?: Buffer | Error;
  length?: number;
  from?: string[];
}

function response(url: string, o: FakeOpts = {}): ResponseLike {
  const body = o.body ?? Buffer.from(`body of ${url}`);
  const chain = (o.from ?? []).reduceRight<{ url(): string; redirectedFrom(): unknown } | null>(
    (prev, u) => ({ url: () => u, redirectedFrom: () => prev }),
    null,
  );
  const request = { redirectedFrom: () => chain as never };
  const headers: Record<string, string> = { "content-type": o.type ?? "image/png" };
  if (o.length !== undefined) headers["content-length"] = String(o.length);
  return {
    url: () => url,
    status: () => o.status ?? 200,
    headers: () => headers,
    body: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
    request: () => request,
  };
}

function fakePage() {
  const em = new EventEmitter();
  const page: ResponseSource = {
    on: (e, fn) => em.on(e, fn as never),
    off: (e, fn) => em.off(e, fn as never),
  };
  const start = (r: ResponseLike) => em.emit("response", r);
  const finish = (r: ResponseLike) => em.emit("requestfinished", r.request());
  const fail = (r: ResponseLike) => em.emit("requestfailed", r.request());
  return { page, start, finish, fail, emit: (r: ResponseLike) => (start(r), finish(r)) };
}

describe("recorder", () => {
  it("returns the recorded body, status and type, ignoring the fragment", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/x.png", { type: "image/png" }));
    const got = await rec.get("http://a.test/x.png#frag");
    expect(got).toMatchObject({ kind: "hit", status: 200, mime: "image/png" });
    expect(got.kind === "hit" && got.bytes.toString()).toBe("body of http://a.test/x.png");
  });

  it("says whether a URL was recorded successfully, without reading a body", () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/f.woff2", { body: new Error("never read") }));
    emit(response("http://a.test/missing.woff", { status: 404 }));
    emit(response("http://a.test/final.woff2", { from: ["http://a.test/start.woff2"] }));
    expect(rec.has("http://a.test/f.woff2#x")).toBe(true);
    expect(rec.has("http://a.test/missing.woff")).toBe(false);
    expect(rec.has("http://a.test/start.woff2")).toBe(true);
    expect(rec.has("http://a.test/never")).toBe(false);
    expect(rec.saw("http://a.test/missing.woff")).toBe(true);
    expect(rec.saw("http://a.test/start.woff2#y")).toBe(true);
    expect(rec.saw("http://a.test/never")).toBe(false);
  });

  it("is a miss for a URL it never saw, and ignores data: and redirects", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("data:image/png;base64,AA"));
    emit(response("http://a.test/old", { status: 301 }));
    expect((await rec.get("http://a.test/nope")).kind).toBe("miss");
    expect(rec.urls()).toEqual([]);
  });

  it("follows a redirect chain to the final response", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/final.png", { from: ["http://a.test/one", "http://a.test/two"] }));
    expect((await rec.get("http://a.test/one")).kind).toBe("hit");
    expect((await rec.get("http://a.test/two")).kind).toBe("hit");
  });

  it("never lets an error replace a success, but a success replaces an error", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/a", { body: Buffer.from("good") }));
    emit(response("http://a.test/a", { status: 500 }));
    emit(response("http://a.test/b", { status: 404 }));
    expect(await rec.get("http://a.test/b"), "a lone error has no earlier answer to offer").toEqual({ kind: "unusable", url: "http://a.test/b", reason: "HTTP 404", refetch: false });
    emit(response("http://a.test/b", { body: Buffer.from("later") }));
    const a = await rec.get("http://a.test/a");
    const b = await rec.get("http://a.test/b");
    expect(a.kind === "hit" && a.bytes.toString()).toBe("good");
    expect(b.kind === "hit" && b.bytes.toString()).toBe("later");
  });

  it("refuses a resource over the per-resource cap, by header and by body", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page, { resourceCap: 10 });
    emit(response("http://a.test/big-header", { length: 11, body: Buffer.alloc(5) }));
    emit(response("http://a.test/big-body", { body: Buffer.alloc(11) }));
    emit(response("http://a.test/fits", { body: Buffer.alloc(10) }));
    expect(await rec.get("http://a.test/big-header")).toMatchObject({ kind: "unusable", refetch: false });
    expect(await rec.get("http://a.test/big-body")).toMatchObject({ kind: "unusable", refetch: false });
    expect((await rec.get("http://a.test/fits")).kind).toBe("hit");
  });

  it("stops handing out bodies at the total cap", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page, { totalCap: 15 });
    emit(response("http://a.test/1", { body: Buffer.alloc(10) }));
    emit(response("http://a.test/2", { body: Buffer.alloc(10) }));
    emit(response("http://a.test/3", { body: Buffer.alloc(5) }));
    expect((await rec.get("http://a.test/1")).kind).toBe("hit");
    expect(await rec.get("http://a.test/2")).toMatchObject({ kind: "unusable", reason: expect.stringContaining("total cap") });
    expect((await rec.get("http://a.test/3")).kind).toBe("hit");
    expect(rec.bytesRead()).toBe(15);
  });

  it("marks a body Chromium no longer holds as refetchable", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/gone", { body: new Error("No resource with given identifier") }));
    expect(await rec.get("http://a.test/gone")).toMatchObject({ kind: "unusable", refetch: true });
  });

  it("neither counts a response that broke off as fetched nor asks for its body", async () => {
    const { page, start, fail } = fakePage();
    const rec = createRecorder(page);
    const body = vi.fn(async () => Buffer.alloc(0));
    const cut = { ...response("http://a.test/cut.woff2"), body };
    start(cut);
    fail(cut);
    expect(rec.has("http://a.test/cut.woff2")).toBe(false);
    expect(await rec.get("http://a.test/cut.woff2")).toMatchObject({ kind: "unusable", refetch: true });
    expect(body).not.toHaveBeenCalled();
  });

  it("does not ask for the body of a response that breaks off while it is waited for", async () => {
    const { page, start, fail } = fakePage();
    const rec = createRecorder(page);
    const body = vi.fn(async () => Buffer.alloc(0));
    const cut = { ...response("http://a.test/cut"), body };
    start(cut);
    const got = rec.get("http://a.test/cut");
    fail(cut);
    expect(await got).toMatchObject({ kind: "unusable", reason: "body unavailable: the response broke off", refetch: true });
    expect(body).not.toHaveBeenCalled();
  });

  describe("a response that broke off after an earlier one for the same URL", () => {
    const URL = "http://a.test/font";
    const answer = (text: string, o: FakeOpts = {}) => response(o.from ? `http://a.test/${text}` : URL, { ...o, body: Buffer.from(text) });
    type Step = ["whole" | "cut" | "open", ResponseLike];
    const from = [URL];

    it.each<[string, Step[], string | undefined]>([
      ["keeps the whole one", [["whole", answer("first")], ["cut", answer("cut")]], "first"],
      ["keeps the last whole one", [["whole", answer("first")], ["whole", answer("second")], ["cut", answer("cut")]], "second"],
      ["looks past others that broke off", [["whole", answer("first")], ["cut", answer("cut")], ["cut", answer("cut")]], "first"],
      ["looks past one that has not ended", [["whole", answer("first")], ["open", answer("open")], ["cut", answer("cut")]], "first"],
      ["has nothing when none was whole", [["cut", answer("cut")], ["open", answer("open")], ["cut", answer("cut")]], undefined],
      ["has nothing when the earlier one was an error", [["whole", answer("no", { status: 404 })], ["cut", answer("cut")]], undefined],
      ["keeps one asked for without the redirect", [["whole", response("http://a.test/one", { body: Buffer.from("direct") })], ["cut", answer("one", { from })]], "direct"],
      ["keeps one from elsewhere when it was redirected there", [["whole", answer("one", { from })], ["cut", answer("two", { from })]], "one"],
    ])("%s", async (_, steps, kept) => {
      const { page, start, finish, fail } = fakePage();
      const rec = createRecorder(page);
      for (const [how, r] of steps) {
        start(r);
        if (how === "whole") finish(r);
        if (how === "cut") fail(r);
      }
      const got = await rec.get(URL);
      expect(got).toMatchObject({ kind: "unusable", refetch: true });
      const earlier = got.kind === "unusable" ? await got.earlier?.() : undefined;
      expect(earlier?.kind === "hit" ? earlier.bytes.toString() : undefined).toBe(kept);
      expect(rec.has(URL)).toBe(kept !== undefined);
    });
  });

  it.each<[string, "finish" | "fail", string | undefined]>([
    ["is still offered when the repeat broke off", "fail", "whole"],
    ["is not when the repeat loaded whole", "finish", undefined],
  ])("an earlier whole answer to a repeat over the size limit %s", async (_, how, kept) => {
    const { page, start, emit, ...ends } = fakePage();
    const rec = createRecorder(page, { resourceCap: 10 });
    emit(response("http://a.test/x", { body: Buffer.from("whole") }));
    const repeat = response("http://a.test/x", { length: 11 });
    start(repeat);
    ends[how](repeat);
    const got = await rec.get("http://a.test/x");
    expect(got).toMatchObject({ kind: "unusable", refetch: false });
    const earlier = got.kind === "unusable" ? await got.earlier?.() : undefined;
    expect(earlier?.kind === "hit" ? earlier.bytes.toString() : undefined).toBe(kept);
  });

  it.each([
    ["while its body is waited for", true],
    ["while it is fetched again", false],
  ])("uses a whole answer that lands %s", async (_, waiting) => {
    const { page, emit, start, fail } = fakePage();
    const rec = createRecorder(page);
    const cut = response("http://a.test/x");
    const retry = () => emit(response("http://a.test/x", { body: Buffer.from("retry") }));
    start(cut);
    const got = rec.get("http://a.test/x");
    if (waiting) retry();
    fail(cut);
    const found = await got;
    if (!waiting) retry();
    expect(found.kind === "unusable" && (await found.earlier?.())).toMatchObject({ kind: "hit", bytes: Buffer.from("retry") });
  });

  it("gives a body to each of two lookups that wait for it", async () => {
    const { page, start, finish } = fakePage();
    const rec = createRecorder(page);
    const r = response("http://a.test/x");
    start(r);
    const both = [rec.get("http://a.test/x"), rec.get("http://a.test/x#part")];
    finish(r);
    expect((await Promise.all(both)).map((found) => found.kind)).toEqual(["hit", "hit"]);
  });

  describe("whether a frame's own HTML broke off", () => {
    const frame = { page: () => ({ mainFrame: () => null }) } as unknown as Frame;
    const from = (navigates: boolean, errorText = "", status = 200): ResponseLike => {
      const r = response("http://a.test/frame", { status });
      const request = { ...r.request(), isNavigationRequest: () => navigates, failure: () => ({ errorText }) };
      return { ...r, frame: () => frame, request: () => request };
    };

    it.each<[string, ["finish" | "fail" | "open", ResponseLike][], boolean]>([
      ["is so when its connection was cut", [["fail", from(true, "net::ERR_CONTENT_LENGTH_MISMATCH")]], true],
      ["is not so when it loaded whole", [["finish", from(true)]], false],
      ["is not so while it still loads", [["open", from(true)]], false],
      ["is not so when the page stopped it", [["fail", from(true, "net::ERR_ABORTED")]], false],
      ["is not so when a script's request for the same address was cut", [["finish", from(true)], ["fail", from(false)]], false],
      ["is not so when it was loaded again, whole", [["fail", from(true)], ["finish", from(true)]], false],
      ["is so when its own address then answered 204", [["fail", from(true)], ["fail", from(true, "net::ERR_ABORTED", 204)]], true],
      ["is so when its own address then answered 205", [["fail", from(true)], ["fail", from(true, "net::ERR_ABORTED", 205)]], true],
      ["is so when its own address then answered with two downloads", [["fail", from(true)], ["fail", from(true, "net::ERR_ABORTED")], ["fail", from(true, "net::ERR_ABORTED")]], true],
    ])("%s", (_, answers, expected) => {
      const { page, start, finish, fail } = fakePage();
      const rec = createRecorder(page);
      for (const [how, r] of answers) {
        start(r);
        if (how !== "open") ({ finish, fail })[how](r);
      }
      expect(rec.documentBreaks(frame, "http://a.test/frame#part")()).toBe(expected);
      expect(rec.documentBreaks(frame, "about:srcdoc")()).toBe(false);
    });

    it("is so when two downloads answered before either was reported stopped", () => {
      const { page, start, fail } = fakePage();
      const rec = createRecorder(page);
      let stopped = "";
      const download = (): ResponseLike => {
        const r = from(true);
        const request = { ...r.request(), failure: () => ({ errorText: stopped }) };
        return { ...r, request: () => request };
      };
      const cut = from(true);
      start(cut);
      fail(cut);
      const downloads = [download(), download()];
      downloads.forEach(start);
      stopped = "net::ERR_ABORTED";
      downloads.forEach(fail);
      expect(rec.documentBreaks(frame, "http://a.test/frame")()).toBe(true);
    });
  });

  it("keeps a good answer a redirect led to when the same redirect then leads to an error", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/one", { from: ["http://a.test/start"] }));
    emit(response("http://a.test/two", { from: ["http://a.test/start"], status: 500 }));
    expect(await rec.get("http://a.test/start")).toMatchObject({ kind: "hit", bytes: Buffer.from("body of http://a.test/one") });
  });

  describe("reading a body that is not there yet", () => {
    const LATE_MS = 9 * FRAME_DEADLINE_MS;
    const main = {};
    const never = () => new Promise<never>(() => undefined);
    const gone = async () => { throw new Error("Frame was detached"); };
    const refetched = { kind: "unusable", refetch: true };
    const child = (evaluate: () => Promise<unknown>) => ({ evaluate, page: () => ({ mainFrame: () => main }) });
    Object.assign(main, child(never));

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it.each([
      ["waits while its frame answers", () => child(async () => 0), true, LATE_MS, { kind: "hit" }],
      ["fetches it again when its frame has gone silent", () => child(never), false, 2 * FRAME_DEADLINE_MS, refetched],
      ["fetches it again when its frame was removed", () => child(gone), false, SNAPSHOT_DEADLINE_MS, refetched],
      ["fetches it again when it never ends", () => main, false, SNAPSHOT_DEADLINE_MS, refetched],
      ["leaves the page's own frame to the page's limit", () => main, true, LATE_MS, { kind: "hit" }],
      ["waits when it has no frame", () => { throw new Error("Service Worker requests do not have an associated frame."); }, true, LATE_MS, { kind: "hit" }],
    ])("%s", async (_, frame, ends, waitMs, expected) => {
      const { page, start, finish } = fakePage();
      const rec = createRecorder(page);
      const held = { ...response("http://a.test/held"), frame: frame as NonNullable<ResponseLike["frame"]> };
      start(held);
      if (ends) setTimeout(() => finish(held), LATE_MS);
      const got = rec.get("http://a.test/held");
      const settled = vi.fn();
      void got.then(settled);
      await vi.advanceTimersByTimeAsync(waitMs);
      expect(settled).toHaveBeenCalled();
      expect(await got).toMatchObject(expected);
    });

    it("stops waiting, and asking its frame, once the recorder is stopped", async () => {
      const { page, start } = fakePage();
      const rec = createRecorder(page);
      const held = { ...response("http://a.test/held"), frame: () => child(async () => 0) } as unknown as ResponseLike;
      start(held);
      const got = rec.get("http://a.test/held");
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
      rec.stop();
      expect(await got).toMatchObject(refetched);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("stops recording after stop()", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    rec.stop();
    emit(response("http://a.test/late"));
    expect((await rec.get("http://a.test/late")).kind).toBe("miss");
  });
});

describe("resolver", () => {
  it("uses the recorder, falls back to a fetch on a miss, and warns on failure", async () => {
    const { page, emit } = fakePage();
    const rec = createRecorder(page);
    emit(response("http://a.test/rec.png"));
    emit(response("http://a.test/404.png", { status: 404 }));
    const fetched: string[] = [];
    const res = createResolver({
      recorder: rec,
      fallback: async (url) => {
        fetched.push(url);
        if (url.endsWith("down.png")) throw new Error("ECONNREFUSED");
        return { status: 200, mime: "image/gif", bytes: Buffer.from("GIF89a") };
      },
    });
    expect((await res.get("http://a.test/rec.png"))?.bytes.toString()).toBe("body of http://a.test/rec.png");
    expect((await res.get("http://a.test/miss.png"))?.mime).toBe("image/gif");
    expect(await res.get("http://a.test/404.png")).toBeNull();
    expect(await res.get("http://a.test/down.png")).toBeNull();
    expect(fetched).toEqual(["http://a.test/miss.png", "http://a.test/down.png"]);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings.join("\n")).toMatch(/404\.png: HTTP 404; set aside/);
    expect(res.warnings.join("\n")).toMatch(/down\.png: fetch failed \(ECONNREFUSED\)/);
  });

  it("reads a URL once however often it is asked for", async () => {
    let calls = 0;
    const res = createResolver({
      recorder: { get: async (url) => (calls++, { kind: "hit", url, status: 200, mime: "image/png", bytes: Buffer.from("x") }) },
    });
    await Promise.all([res.get("http://a.test/x"), res.get("http://a.test/x"), res.get("http://a.test/x")]);
    expect(calls).toBe(1);
    expect(res.stats).toMatchObject({ recorded: 1, reused: 2 });
  });

  it("applies the total cap across recorded and fetched bytes", async () => {
    const res = createResolver({
      recorder: { get: async (url) => ({ kind: "miss", url }) },
      fallback: async () => ({ status: 200, mime: "image/png", bytes: Buffer.alloc(6) }),
      totalCap: 10,
    });
    expect(await res.get("http://a.test/1")).not.toBeNull();
    expect(await res.get("http://a.test/2")).toBeNull();
    expect(res.warnings[0]).toMatch(/total cap/);
  });
});
