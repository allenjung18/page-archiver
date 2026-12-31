import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { settle, trackNetwork, type NetworkTracker } from "./settle.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const em = new EventEmitter();
  const net = trackNetwork(em, () => Date.now());
  return { em, net };
}

describe("trackNetwork", () => {
  it("is idle after the quiet period with nothing in flight", async () => {
    const { net } = setup();
    let done: boolean | undefined;
    void net.waitForIdle(500, 15_000).then((v) => (done = v));
    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
  });

  it("waits for in-flight requests, then the quiet period after the last one", async () => {
    const { em, net } = setup();
    const a = {};
    em.emit("request", a);
    let done: boolean | undefined;
    void net.waitForIdle(500, 15_000).then((v) => (done = v));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toBeUndefined();
    expect(net.inflight()).toBe(1);
    em.emit("requestfinished", a);
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(101);
    expect(done).toBe(true);
  });

  it("a request that starts during the quiet period restarts it", async () => {
    const { em, net } = setup();
    let done: boolean | undefined;
    void net.waitForIdle(500, 15_000).then((v) => (done = v));
    await vi.advanceTimersByTimeAsync(300);
    const b = {};
    em.emit("request", b);
    em.emit("requestfailed", b);
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(201);
    expect(done).toBe(true);
  });

  it("gives up at the cap when a request never finishes", async () => {
    const { em, net } = setup();
    em.emit("request", {});
    let done: boolean | undefined;
    void net.waitForIdle(500, 15_000).then((v) => (done = v));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(false);
  });

  type Step = ["asks" | "ends" | "shows", string];
  it.each<[string, Step[], number]>([
    ["a frame's next document ends the wait for the one it replaced", [["asks", "https://a.example/1"], ["asks", "https://a.example/2#top"], ["shows", "https://a.example/2#part"]], 1],
    ["so does one that arrived whole before it showed", [["asks", "https://a.example/1"], ["asks", "https://a.example/2"], ["ends", "https://a.example/2"], ["shows", "https://a.example/2"]], 0],
    ["so does the same address asked for again", [["asks", "https://a.example/1"], ["asks", "https://a.example/1"], ["shows", "https://a.example/1"]], 1],
    ["so does a blank page", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["shows", "about:blank"]], 0],
    ["so does a blank page after the second of two", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["asks", "https://a.example/2"], ["shows", "https://a.example/2"], ["shows", "about:blank"]], 0],
    ["so does one after a document that took the address of a request before it", [["asks", "https://a.example/none"], ["ends", "https://a.example/none"], ["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["shows", "https://a.example/none"], ["shows", "about:blank"]], 0],
    ["a document still on its way is waited for when a blank page moves to a fragment", [["shows", "about:blank"], ["asks", "https://a.example/1"], ["shows", "about:blank#part"]], 1],
    ["so is one on its way when the blank page took the place of another", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["shows", "about:blank"], ["asks", "https://a.example/2"], ["shows", "about:blank#part"]], 1],
    ["so is one asked for after the document that moves to a fragment", [["asks", "https://a.example/1"], ["asks", "https://a.example/2"], ["shows", "https://a.example/1#part"]], 2],
    ["a document that has just shown is waited for", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"]], 1],
    ["so is one that moves to a fragment", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["shows", "https://a.example/1#part"]], 1],
    ["so is one that changes its own address", [["asks", "https://a.example/1"], ["shows", "https://a.example/1"], ["shows", "https://a.example/new"]], 1],
  ])("%s", (_, steps, left) => {
    const { em, net } = setup();
    const other = { isNavigationRequest: () => true, url: () => "https://a.example/1", frame: () => ({ url: () => "" }) };
    let at = "";
    const frame = { url: () => at };
    const image = { isNavigationRequest: () => false, url: () => "https://a.example/1.png", frame: () => frame };
    em.emit("request", other);
    em.emit("request", image);
    const asked: { url: () => string }[] = [];
    for (const [what, url] of steps) {
      if (what === "asks") {
        asked.push({ isNavigationRequest: () => true, url: () => url, frame: () => frame } as { url: () => string });
        em.emit("request", asked.at(-1));
      } else if (what === "ends") em.emit("requestfinished", asked.findLast((r) => r.url() === url));
      else {
        at = url;
        em.emit("framenavigated", frame);
      }
    }
    expect(net.inflight() - 2, "beside another frame's document and an image of its own").toBe(left);
  });

  it("a frame taken off the page ends the wait for its document", () => {
    const { em, net } = setup();
    const frame = { url: () => "https://a.example/1" };
    em.emit("request", { isNavigationRequest: () => true, url: frame.url, frame: () => frame });
    em.emit("framedetached", frame);
    expect(net.inflight()).toBe(0);
  });

  it("a finish it never saw start does not restart the quiet period", async () => {
    const { em, net } = setup();
    let done: boolean | undefined;
    void net.waitForIdle(500, 15_000).then((v) => (done = v));
    await vi.advanceTimersByTimeAsync(300);
    em.emit("requestfinished", {});
    em.emit("requestfailed", {});
    await vi.advanceTimersByTimeAsync(201);
    expect(done, "idle 500 ms after the start, not 500 ms after the stray finish").toBe(true);
  });

  it("ignores a finish it never saw start, and stops counting after dispose", () => {
    const { em, net } = setup();
    em.emit("requestfinished", {});
    expect(net.inflight()).toBe(0);
    net.dispose();
    em.emit("request", {});
    expect(net.inflight()).toBe(0);
    expect(em.eventNames(), "no listener is left").toEqual([]);
  });
});

describe("settle", () => {
  const page = { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => Promise.resolve(fn(arg)) } as unknown as Page;
  const network: NetworkTracker = { inflight: () => 0, waitForIdle: async () => true, dispose: () => undefined };

  const decode = vi.fn(async () => undefined);
  function stubDocument(own: object): void {
    const proto = Object.defineProperties({ images: [{ decode }] }, Object.getOwnPropertyDescriptors(own));
    const document = new Proxy(Object.create(proto) as object, {
      get: (_target, name) => {
        throw new Error(`plain read of document.${String(name)}, which a page element of that name can shadow`);
      },
    });
    vi.stubGlobal("document", document);
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 16));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("goes ahead with a warning when a web font starts loading and never answers", async () => {
    vi.stubGlobal("window", { innerHeight: 800, scrollTo: () => undefined });
    stubDocument({ documentElement: { scrollHeight: 800 }, fonts: { ready: new Promise(() => undefined) } });
    let warnings: string[] | undefined;
    void settle(page, network, { dismissDefaults: false }).then((w) => (warnings = w));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(warnings, "the fonts wait is bounded, not skipped").toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings, "settle still waiting on document.fonts.ready").toEqual(["web fonts not ready after 5 s; captured anyway"]);
  });

  it("scrolls to the end of a page that replaces its root element on the way, and has none for a moment", async () => {
    decode.mockClear();
    const scrolled: number[] = [];
    const reads: number[] = [];
    let gone = false;
    vi.stubGlobal("window", { innerHeight: 800, scrollTo: ({ top }: { top: number }) => scrolled.push(gone ? -1 : top) });
    stubDocument({
      get documentElement() {
        const readAfter = scrolled.length;
        reads[readAfter] = (reads[readAfter] ?? 0) + 1;
        gone = readAfter % 2 === 0 && reads[readAfter] < 5;
        if (gone) return null;
        return { get scrollHeight() { return scrolled.length > readAfter ? 0 : 4_000; } };
      },
      fonts: { ready: Promise.resolve() },
    });
    const done = settle(page, network, { dismissDefaults: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toEqual([]);
    expect(scrolled).toEqual([0, 800, 1_600, 2_400, 3_200, 4_000, 0]);
    expect(decode).toHaveBeenCalledOnce();
  });

  it.each([
    ["says nothing of a page that ends on the last step", 48_000, []],
    ["warns about a page that goes on past the last step", 48_001, ["scrolled 60 screens and stopped (endless page?)"]],
  ])("%s", async (_, scrollHeight, expected) => {
    vi.stubGlobal("window", { innerHeight: 800, scrollTo: () => undefined });
    stubDocument({ documentElement: { scrollHeight }, fonts: { ready: Promise.resolve() } });
    const done = settle(page, network, { dismissDefaults: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toEqual(expected);
  });

  it("gives up on a page whose root element never comes back", async () => {
    vi.stubGlobal("window", { innerHeight: 800, scrollTo: () => undefined });
    stubDocument({ documentElement: null, fonts: { ready: Promise.resolve() } });
    let failed = false;
    settle(page, network, { dismissDefaults: false }).catch(() => (failed = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(failed).toBe(true);
  });
});
