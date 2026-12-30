// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createContentApi, FRAME_ATTRIBUTE, frameElements, MESSAGE_KEY } from "./content.ts";

const frame = (id: string) => Object.assign(document.createElement("frame"), { id });

afterEach(() => {
  document.body.innerHTML = "";
});

describe("the content script", () => {
  it("finds frames in the document and in open shadow roots", () => {
    document.body.innerHTML = `<div id="host"></div>`;
    document.body.prepend(frame("one"));
    const root = document.getElementById("host")!.attachShadow({ mode: "open" });
    root.append(frame("two"));
    expect(frameElements(document).map((f) => f.id)).toEqual(["one", "two"]);
  });

  it("marks each child frame, posts it its id, and takes the marks off again", () => {
    const f = frame("f");
    f.setAttribute("src", "/inner.html");
    document.body.append(f);
    const posted: unknown[] = [];
    Object.defineProperty(f, "contentWindow", { value: { postMessage: (m: unknown) => posted.push(m) } });
    const api = createContentApi(window);
    const marked = api.mark("n1");
    expect(marked).toHaveLength(1);
    expect(marked[0]!.src).toBe("/inner.html");
    expect(f.getAttribute(FRAME_ATTRIBUTE)).toBe(marked[0]!.id);
    expect(posted).toEqual([{ [MESSAGE_KEY]: marked[0]!.id, nonce: "n1" }]);
    const second = api.mark("n2");
    api.unmark("n1");
    expect(f.getAttribute(FRAME_ATTRIBUTE), "a save that ends late leaves the next one's marks").toBe(second[0]!.id);
    api.unmark("n2");
    expect(f.hasAttribute(FRAME_ATTRIBUTE)).toBe(false);
  });

  it("takes its id only from its parent, and only for the nonce asked about", () => {
    const parent = {} as Window;
    const win = new EventTarget() as unknown as Window;
    Object.assign(win, { parent });
    const api = createContentApi(win);
    const send = (data: unknown, source: unknown) => win.dispatchEvent(Object.assign(new Event("message"), { data, source }));
    send({ [MESSAGE_KEY]: "evil", nonce: "n1" }, {} as Window);
    expect(api.frameId("n1")).toBeNull();
    send({ [MESSAGE_KEY]: "good", nonce: "n1" }, parent);
    expect(api.frameId("n1")).toBe("good");
    expect(api.frameId("n2")).toBeNull();
  });

  it("gives the page's address with the password that location leaves out", async () => {
    vi.stubGlobal("PageArchiverSerializer", { snapshot: () => ({ html: "<html></html>", url: "https://site.test/" }) });
    onTestFinished(() => void vi.unstubAllGlobals());
    const address = "https://ada:HUNTER2@site.test/";
    const win = Object.assign(new EventTarget(), {
      document: Object.create({ URL: address, fonts: undefined }),
      performance: { getEntriesByType: () => [] },
    }) as unknown as Window;
    expect((await createContentApi(win).snapshot("n1")).snap.url).toBe(address);
  });

  it("snapshots a frame whose web font never finishes loading, after a bound, with a warning", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("PageArchiverSerializer", { snapshot: () => ({ html: "<html></html>", baseUrl: "", url: "", title: "", manifest: [], fonts: [], warnings: [] }) });
      const win = Object.assign(new EventTarget(), {
        parent: null,
        document: Object.assign(Object.create({ fonts: { ready: new Promise(() => undefined) } }), { fonts: "an image named fonts" }),
        performance: { getEntriesByType: () => [] },
      }) as unknown as Window;
      let report: Awaited<ReturnType<ReturnType<typeof createContentApi>["snapshot"]>> | undefined;
      void createContentApi(win).snapshot("n1").then((r) => (report = r));
      await vi.advanceTimersByTimeAsync(4_900);
      expect(report, "the fonts wait is bounded, not skipped").toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(report?.snap.warnings, "snapshot() still waiting on document.fonts.ready").toEqual(["web fonts not ready after 5 s; captured anyway"]);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
