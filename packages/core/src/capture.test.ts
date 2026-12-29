import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Snapshot } from "@page-archiver/serializer";
import { buildFrame, capture, fetchForPage, writeCapture, type BuildContext } from "./capture.ts";
import { serializeDocument } from "./dom.ts";
import { FRAME_ATTRIBUTE, type FrameCapture } from "./frames.ts";
import { importHtml } from "./import.ts";
import type { Resolver } from "./resources.ts";

function node(html: string, url: string, depth: number, children: Array<[string, FrameCapture | null]> = []): FrameCapture {
  const snap: Snapshot = { html, baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
  return { snap, url, depth, children: new Map(children) };
}

function context(): { ctx: BuildContext; warnings: string[] } {
  const warnings: string[] = [];
  const resolver = { get: async () => null } as unknown as Resolver;
  const ctx: BuildContext = {
    resolver,
    fetched: () => false,
    warn: (m) => warnings.push(m),
    built: { removed: { elements: 0, attributes: 0 }, frames: 0, fontFacesDropped: 0 },
  };
  return { ctx, warnings };
}

const M = FRAME_ATTRIBUTE;

describe("buildFrame: child frames", () => {
  it("writes a captured iframe as srcdoc, and warns for an iframe the page never loaded", async () => {
    const top = node(
      `<!doctype html><body><iframe ${M}="f1" src="http://a.test/in.html" loading="lazy"></iframe><iframe src="http://a.test/never.html"></iframe></body>`,
      "http://a.test/",
      0,
      [["f1", node(`<!doctype html><body><p>inner</p></body>`, "http://a.test/in.html", 1)]],
    );
    const { ctx, warnings } = context();
    const html = serializeDocument(await buildFrame(top, ctx));
    expect(html).toContain(`srcdoc="<!DOCTYPE html>`);
    expect(html).toContain(`<body><p>inner</p></body></html>"></iframe>`);
    expect(html).not.toContain("in.html");
    expect(html).not.toContain(M);
    expect(warnings).toEqual(["iframe http://a.test/never.html: not loaded by the page; left empty"]);
    expect(ctx.built.frames).toBe(1);
  });

  it("warns for a <frame> even when its document was captured, and for none twice when a child failed", async () => {
    const top = node(
      `<!doctype html><frameset cols="50%,50%"><frame ${M}="f1" src="http://a.test/left.html"><frame ${M}="f2" src="http://a.test/right.html"></frameset>`,
      "http://a.test/",
      0,
      [
        ["f1", node(`<!doctype html><body>left</body>`, "http://a.test/left.html", 1)],
        ["f2", null],
      ],
    );
    const { ctx, warnings } = context();
    const html = serializeDocument(await buildFrame(top, ctx));
    expect(warnings).toEqual(["frame http://a.test/left.html: <frame> is not supported; left empty"]);
    expect(html).not.toContain("left.html");
    expect(html).not.toContain(M);
  });

  it("sets aside the srcdoc of an iframe that was not captured, so its resources are not fetched from disk", async () => {
    const top = node(
      `<!doctype html><body><iframe ${M}="f1" srcdoc="<img src='http://a.test/deep.png'>"></iframe>` +
        `<iframe srcdoc="<img src='http://a.test/lost.png'>"></iframe>` +
        `<iframe src="http://a.test/never.html" srcdoc="<img src='http://a.test/both.png'>"></iframe></body>`,
      "http://a.test/",
      0,
      [["f1", null]],
    );
    const { ctx, warnings } = context();
    const html = serializeDocument(await buildFrame(top, ctx));
    expect(warnings).toEqual([
      "iframe srcdoc: not captured; left empty, its srcdoc set aside",
      "iframe http://a.test/never.html: not loaded by the page; left empty, its srcdoc set aside",
    ]);
    expect(html).not.toMatch(/\ssrcdoc=/);
    expect(html).not.toMatch(/<iframe[^>]*\ssrc=/);
    expect(html.split("data-page-archiver-unfetched-srcdoc=").length - 1).toBe(3);
    expect(html).toContain(`<iframe data-page-archiver-unfetched-srcdoc="<html><head></head><body><img src=&quot;http://a.test/deep.png&quot;></body></html>"></iframe>`);
  });

  it("does not leave the frame marker on an <object> or <embed>", async () => {
    const top = node(`<!doctype html><body><object ${M}="f1" type="image/svg+xml"></object><embed ${M}="f2"></body>`, "http://a.test/", 0, [
      ["f1", node(`<!doctype html><body>o</body>`, "http://a.test/o.svg", 1)],
      ["f2", null],
    ]);
    const { ctx } = context();
    expect(serializeDocument(await buildFrame(top, ctx))).not.toContain(M);
  });
});

describe("fetchForPage", () => {
  type Answer = { status: number; headers?: Record<string, string>; body?: string };
  function requester(answers: Record<string, Answer>) {
    const asked: string[] = [];
    const request = {
      get: async (url: string) => {
        asked.push(url);
        const a = answers[url] ?? { status: 404 };
        return { status: () => a.status, headers: () => a.headers ?? {}, body: async () => Buffer.from(a.body ?? ""), dispose: async () => undefined };
      },
    } as unknown as Parameters<typeof fetchForPage>[0];
    return { request, asked };
  }
  const page = { pageUrl: "https://news.example/a", server: "http://127.0.0.1:47320/" };

  it("refuses a private-network host and the library server before asking for them", async () => {
    const { request, asked } = requester({});
    await expect(fetchForPage(request, "http://127.0.0.1:47320/", page)).rejects.toThrow(/^refused: a loopback address other than the page's own host$/);
    await expect(fetchForPage(request, "http://169.254.169.254/latest/meta-data/", page)).rejects.toThrow(/^refused: a link-local address/);
    await expect(fetchForPage(request, "http://localhost:47320/", { pageUrl: "http://127.0.0.1:47310/p.html", server: page.server })).rejects.toThrow(
      /^refused: a loopback address other than the page's own host$/,
    );
    await expect(fetchForPage(request, "http://127.0.0.1:47320/", { pageUrl: "http://127.0.0.1:47310/p.html", server: page.server })).rejects.toThrow(
      /^refused: the page-archiver server \(http:\/\/127\.0\.0\.1:47320\), not the page itself$/,
    );
    expect(asked).toEqual([]);
  });

  it("follows a redirect only to a host it may fetch, checking each hop first", async () => {
    const { request, asked } = requester({
      "https://cdn.example/a.png": { status: 302, headers: { location: "/b.png" } },
      "https://cdn.example/b.png": { status: 200, headers: { "content-type": "image/png" }, body: "png" },
      "https://cdn.example/evil.png": { status: 301, headers: { location: "http://bob:s3cret@192.168.1.1/admin" } },
    });
    await expect(fetchForPage(request, "https://cdn.example/a.png", page)).resolves.toMatchObject({ status: 200, mime: "image/png" });
    await expect(fetchForPage(request, "https://cdn.example/evil.png", page)).rejects.toThrow(/^refused: redirected to http:\/\/192\.168\.1\.1\/admin, a private network address/);
    expect(asked).toEqual(["https://cdn.example/a.png", "https://cdn.example/b.png", "https://cdn.example/evil.png"]);
  });

  it("gives up on an endless redirect", async () => {
    const { request } = requester({ "https://loop.example/": { status: 302, headers: { location: "/" } } });
    await expect(fetchForPage(request, "https://loop.example/", page)).rejects.toThrow(/^more than 20 redirects$/);
  });
});

describe("capture", () => {
  it("refuses a URL it may not save before it starts a browser", async () => {
    const browser = { newContext: () => Promise.reject(new Error("a browser was started")) } as never;
    for (const url of ["https://bob:s3cret@a.test/", "ftp://a.test/s3cret", "http://localhost:47320/s3cret"]) {
      await expect(capture(url, { browser, server: "http://127.0.0.1:47320/" })).rejects.toThrow(/^(?!.*s3cret)(?!a browser)/);
    }
  });
});

describe("writeCapture", () => {
  it("leaves no meta.json when it stops before that file is whole", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-write-"));
    const archive = importHtml("<!doctype html><title>Kelp</title><p>Kelp.</p>", { url: "https://blog.example/kelp", reader: false });
    const probe = await open(join(dir, "probe"), "w");
    const spy = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, "sync").mockResolvedValueOnce().mockRejectedValueOnce(new Error("no space left"));
    await probe.close();
    try {
      await expect(writeCapture(dir, archive)).rejects.toThrow("no space left");
      expect(existsSync(join(dir, "archive.html"))).toBe(true);
      expect(existsSync(join(dir, "meta.json"))).toBe(false);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const unwritable = 1 as never;

  it.each([
    ["archive", { html: unwritable }],
    ["reader", { reader: { html: unwritable } as never }],
    ["mhtml", { mhtml: unwritable }],
    ["png", { png: unwritable }],
    ["pdf", { pdf: unwritable }],
  ])("leaves no meta.json when the %s file cannot be written", async (_, broken) => {
    const dir = mkdtempSync(join(tmpdir(), "pa-write-"));
    const archive = importHtml("<!doctype html><title>Kelp</title><p>The shelf is where the urchins gather.</p>", { url: "https://blog.example/kelp" });
    try {
      await expect(writeCapture(dir, { ...archive, ...broken })).rejects.toThrow();
      expect(existsSync(join(dir, "meta.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts every file on the disk before it is done, meta.json last", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-write-"));
    const archive = importHtml("<!doctype html><title>Kelp</title><p>The shelf is where the urchins gather.</p>", { url: "https://blog.example/kelp" });
    const probe = await open(join(dir, "probe"), "w");
    const handle = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const flushed: Array<{ ino: number; size: number }> = [];
    const sync = handle.sync;
    const spy = vi.spyOn(handle, "sync").mockImplementation(async function (this: typeof probe) {
      const { ino, size } = await this.stat();
      flushed.push({ ino, size });
      return sync.call(this);
    });
    try {
      const files = await writeCapture(dir, { ...archive, reader: { html: "reader" } as never, mhtml: "mhtml", png: Buffer.from("png"), pdf: Buffer.from("pdf") });
      const written = [files.archive, files.reader!, files.mhtml!, files.png!, files.pdf!, files.meta].map((file) => {
        const { ino, size } = statSync(file);
        return { ino, size };
      });
      expect(flushed).toEqual(written);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
