import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { expect, test, type Browser, type Route } from "@playwright/test";
import { PNG } from "pngjs";
import { ARCHIVE_FILE, capture, parseMhtml, readStamp, verifyStamp, type Archive } from "@page-archiver/core";
import { serializerBundle } from "../../packages/core/src/capture.ts";
import { capturePosterFrames } from "../../packages/core/src/posters.ts";
import { printPdf, screenshotPng, STALLED, UNANSWERED, UNCLEARED, UNHIDDEN, withSecretsCleared, withSecretsHidden } from "../../packages/core/src/extras/shot.ts";
import { fixturePages } from "../../fixtures/server.ts";
import { diffScreenshots } from "./compare.ts";
import { ASSETS_ORIGIN, fixtureUrl, VIEWPORT } from "./env.ts";
import { LIVE_BROKEN, LIVE_DISMISS, screenshotLive } from "./live.ts";
import { openOffline } from "./offline.ts";

const MAX_DIFF = 0.01;

interface Fixture {
  warnings?: RegExp[];
  summary?: string[];
  fetched?: number;
  check?: (html: string, archive: Archive) => void;
  withoutCsp?: boolean;
  maxDiff?: number;
}

const count = (hay: string, needle: string | RegExp) => hay.split(needle).length - 1;

const FIXTURES: Record<string, Fixture> = {
  "plain-article": {},
  "news-article": {},
  "lazy-images": {},
  "import-chain": {
    warnings: [/css\/shared\/type\.css: @import \S+\/css\/chain\/main\.css is a cycle; dropped$/],
  },
  spa: {},
  "css-in-js": {
    check(html) {
      expect(html).toContain(".sc-d4e5f6 h1");
      expect(html).toContain(".css-1x2y3z img");
      expect(html).not.toContain(".css-stale");
      expect(html).toMatch(/<style id="switched-off" media="not all">/);
    },
  },
  "adopted-sheets": {
    check(html) {
      expect(count(html, "data-page-archiver-adopted"), "document (2) and shadow roots (2) adopted sheets").toBe(4);
      expect(html).toMatch(/<style data-page-archiver-adopted="" media="print">/);
      expect(count(html, '<template shadowrootmode="open">')).toBe(2);
    },
  },
  srcset: {
    check(html) {
      expect(html).not.toMatch(/srcset=|<source|<picture/);
      expect(count(html, "data:image/png;base64,")).toBe(4);
    },
  },
  "web-fonts": {
    check(html, archive) {
      expect(count(html, /@font-face\s*\{/)).toBe(1);
      expect(count(html, "data:font/woff2;base64,")).toBe(1);
      expect(html).not.toContain("data:font/woff;base64,");
      expect(archive.stats.fontFacesDropped).toBe(3);
    },
  },
  "secret-field": {
    check(html) {
      expect(html, "the typed PIN is withheld").not.toContain("25-80");
    },
  },
  "shadow-dom": {
    check(html) {
      expect(count(html, '<template shadowrootmode="open">')).toBe(5);
      expect(html).toContain("$24.00");
    },
  },
  canvas: {
    warnings: [/^canvas #tainted is tainted by a cross-origin image and cannot be read; it is empty in the archive$/],
    check(html) {
      expect(count(html, "data-page-archiver-canvas")).toBe(2);
      expect(html).toMatch(/<img class="chart" id="bars" width="1280" height="640" src="data:image\/png;base64,/);
      expect(html).not.toContain("fallback text that is never shown");
      expect(count(html, "<canvas")).toBe(1);
    },
  },
  iframes: {
    check(html, archive) {
      expect(archive.stats.frames).toBe(5);
      expect(html).not.toMatch(/<iframe[^>]*\ssrc=/);
      expect(html).not.toContain("data-page-archiver-frame");
      expect(html).toContain("Rendered by the frame's own script.");
      expect(html).toContain("Same-origin frame, its text set by its own script.");
      expect(html).toContain("Built by the parent");
      expect(html).toContain("Two frames deep, on the other origin.");
    },
  },
  "cookie-wall": {
    check(html) {
      expect(html).not.toContain('id="onetrust-banner-sdk"');
      expect(html).toMatch(/<body[^>]* data-consent="rejected"/);
    },
  },
  media: {
    maxDiff: 0.02,
    warnings: [
      /^video http:\/\/127\.0\.0\.1:\d+\/media\/still\.webm: media not archived; the poster frame is kept$/,
      /^video http:\/\/127\.0\.0\.1:\d+\/media\/still\.webm: media not archived; the poster frame is kept$/,
      /^video http:\/\/127\.0\.0\.1:\d+\/media\/still\.webm: media not archived; the poster frame is kept$/,
      /^audio http:\/\/127\.0\.0\.1:\d+\/media\/silence\.ogg: media not archived; nothing of it is kept$/,
    ],
    summary: ["4 video or audio files not archived"],
    check(html) {
      expect(html).not.toMatch(/<(video|audio|source|track)\b[^>]*\ssrc=/);
      expect(count(html, "data-page-archiver-src=")).toBe(5);
      expect(html).not.toContain("data-page-archiver-poster");
      expect(count(html, /<video[^>]* poster="data:image\/png;base64,/)).toBe(3);
      expect(count(html, "aspect-ratio: 320 / 180")).toBe(2);
      expect(html).not.toContain("scroll-initial-target");
      expect(html).not.toContain("data-page-archiver-ratio");
    },
  },
  "link-hints": {
    fetched: 2,
    check(html) {
      expect(html).not.toContain("compression-dictionary");
      expect(html).not.toContain("dictionary.bin");
      expect(html).toMatch(/<link rel="apple-touch-icon-precomposed" sizes="57x57" href="data:image\/png;base64,/);
      expect(html).toMatch(/<link rel="apple-touch-icon" sizes="180x180" href="data:image\/png;base64,/);
    },
  },
  unfetched: {
    warnings: [
      /\/css\/gone\.css: HTTP 404; set aside$/,
      /\/css\/gone-import\.css: HTTP 404; set aside$/,
      /\/img\/gone-pixel\.gif: HTTP 404; set aside$/,
      /\/img\/gone-inline\.png: HTTP 404; set aside$/,
      /\/img\/gone\.svg: HTTP 404; set aside$/,
      /\/img\/gone-banner\.png: HTTP 404; set aside$/,
    ],
    summary: ["6 resources could not be loaded, set aside"],
    withoutCsp: true,
    check(html) {
      expect(count(html, "data-page-archiver-unfetched-")).toBe(3);
      expect(html).toMatch(/<link rel="stylesheet" data-page-archiver-unfetched-href="http:\/\/127\.0\.0\.1:\d+\/css\/gone\.css">/);
      expect(count(html, /url\((?:"|&quot;)data:,(?:"|&quot;)\) \/\* page-archiver unfetched: /)).toBe(2);
      expect(html).toMatch(/\/\* page-archiver unfetched @import: http:\/\/127\.0\.0\.1:\d+\/css\/gone-import\.css \*\//);
      expect(html, "no @import rule left to fetch").not.toMatch(/@import\s+(url\(|["'])/);
    },
  },
  "private-host": {
    warnings: [/^http:\/\/localhost:\d+\/img\/figure\.png: fetch failed \(refused: a loopback address other than the page's own host\); set aside$/],
    withoutCsp: true,
    check(html) {
      expect(html, "the hidden image is set aside, its address kept as a record").toMatch(/<img style="display:none" alt="" data-page-archiver-unfetched-src="http:\/\/localhost:\d+\/img\/figure\.png">/);
      expect(count(html, "<img src=\"data:image/png;base64,"), "only the hero image is inlined").toBe(1);
    },
  },
  "data-sheets": {
    warnings: [/^http:\/\/127\.0\.0\.1:\d+\/data-sheets\.html: CSS did not parse \(.*\); url\(\)s inlined, @import set aside$/],
    withoutCsp: true,
    check(html) {
      expect(html, "no data: sheet left to load").not.toMatch(/<link[^>]+href="data:/);
      expect(html).toMatch(/\.linked\{[^}]*url\("data:image\/png;base64,/);
      expect(html).toMatch(/\.imported\{[^}]*url\("data:image\/png;base64,/);
      expect(html).toMatch(/\/\* page-archiver unfetched @import: http:\/\/127\.0\.0\.1:\d+\/css\/article\.css \*\/\s*\.note \{ color: #6b6455; \}/);
      expect(html, "no @import rule left to fetch").not.toMatch(/@import\s+(url\(|["'])/);
    },
  },
  "attribution-src": {
    withoutCsp: true,
    check(html) {
      expect(html, "no attributionsrc left to send an attribution request").not.toMatch(/<(img|a)\b[^>]*\sattributionsrc/i);
      expect(html).toMatch(/<img src="data:image\/png;base64,[^"]*" width="640" height="240" alt="A blue gradient">/);
    },
  },
  "escaped-import": {
    warnings: [/^http:\/\/127\.0\.0\.1:\d+\/escaped-import\.html: CSS did not parse \(.*At-rule without name\); url\(\)s inlined, @import set aside$/],
    withoutCsp: true,
    check(html) {
      expect(html).toMatch(/\.escaped \{[^}]*url\("data:image\/png;base64,/);
      expect(count(html, /\/\* page-archiver unfetched @import: http:\/\/127\.0\.0\.1:\d+\/css\/article\.css \*\//)).toBe(2);
      expect(html).toMatch(/\.byline \{ letter-spacing: 0\.02em; \}/);
      expect(html, "no escaped @import left to fetch").not.toMatch(/@(\\69 ?mport|i\\6dport)\s+(url\(|")/);
    },
  },
  "escaped-url": {
    withoutCsp: true,
    check(html) {
      expect(html).toMatch(/\.a \{[^}]*url\("data:image\/png;base64,/);
      expect(html).toMatch(/background: #e8d8c0 url\(&quot;data:image\/png;base64,/);
      expect(html).toMatch(/\.sb \{[^}]*url\("data:image\/png;base64,/);
      expect(html).toMatch(/image-s\\65t\(url\("data:image\/png;base64,/);
      expect(count(html, "data:font/woff2;base64,")).toBe(1);
      expect(html).not.toContain("data:font/woff;base64,");
      expect(html).toContain('filter="url(#page-archiver-sprite-0-soft)"');
      expect(html).toMatch(/cursor="url\(&quot;data:image\/png;base64,[^"&]+&quot;\) 2 2, pointer"/);
      expect(html, "no escaped url() left to fetch").not.toMatch(/(\\75 ?rl|u\\72 ?l|\\55 RL)\(\s*(?:&quot;|["'])?(?:http|\/|\.\.)/);
      expect(html).not.toMatch(/\/(img|fonts)\/[\w-]+\.(png|woff2?)|fx\.svg/);
    },
  },
  "css-tokenizer-edges": {
    warnings: [
      /^http:\/\/127\.0\.0\.1:\d+\/css-tokenizer-edges\.html: CSS did not parse \(.*Unclosed bracket\); url\(\)s inlined, @import set aside$/,
      /^http:\/\/127\.0\.0\.1:\d+\/css-tokenizer-edges\.html: CSS did not parse \(.*Unclosed string\); url\(\)s inlined, @import set aside$/,
      /^http:\/\/127\.0\.0\.1:\d+\/css-tokenizer-edges\.html: CSS did not parse \(.*Unclosed string\); url\(\)s inlined, @import set aside$/,
    ],
    withoutCsp: true,
    check(html) {
      expect(count(html, /url\((?:&quot;|")data:image\/png;base64,/g)).toBe(15);
      expect(html, "no url() of the fixture left to fetch").not.toMatch(/\.png\?te-/);
    },
  },
  "var-image-set": {
    warnings: [/^http:\/\/127\.0\.0\.1:\d+\/img\/missing\.png\?vi-404: HTTP 404; set aside$/],
    withoutCsp: true,
    check(html) {
      for (const tag of ["vi-attr", "vi-style", "vi-root", "vi-sheet"]) expect(html, tag).not.toContain(tag);
      expect(count(html, /--[\w-]+:\s*(?:&quot;|"|')data:image\/png;base64,/g)).toBe(4);
      expect(html).toMatch(/--gone: "data:" \/\* page-archiver unfetched: http:\/\/127\.0\.0\.1:\d+\/img\/missing\.png\?vi-404 \*\//);
      expect(html).toContain('--label: "Kept as written"');
      expect(html).toContain('--self: "var-image-set.html"');
      expect(html).toContain('--face: "Georgia"');
      expect(html).toMatch(/--later: "http:\/\/127\.0\.0\.1:\d+\/img\/lazy-6\.png\?vi-hover"/);
    },
  },
  "substitution-image-set": {
    warnings: [/^http:\/\/127\.0\.0\.1:\d+\/substitution-image-set\.html: CSS did not parse \(<css input>:\d+:\d+: At-rule without name\); url\(\)s inlined, @import set aside$/, /^http:\/\/127\.0\.0\.1:\d+\/substitution-image-set\.html: CSS did not parse \(<css input>:\d+:\d+: Unclosed bracket\); url\(\)s inlined, @import set aside$/],
    withoutCsp: true,
    check(html) {
      const shapes = ["s1", "s2", "s15", "s4", "s6", "s7", "s7b", "s11", "s12", "s13", "s14", "h1", "h23", "ct-html", "ct-json"];
      for (const tag of shapes) expect(html, tag).not.toMatch(new RegExp(`ss-${tag}(?!-)`));
      expect(count(html, /(?:&quot;|"|')data:image\/png;base64,/g)).toBe(15);
      expect(html).toMatch(/else: "http:\/\/127\.0\.0\.1:\d+\/img\/lazy-4\.png\?ss-s4-else"/);
    },
  },
  "external-refs": {
    warnings: [
      /^object http:\/\/127\.0\.0\.1:\d+\/doc\/report\.pdf: application\/pdf is not an image; set aside$/,
      /\/sprites\/gone\.svg: HTTP 404; set aside$/,
    ],
    withoutCsp: true,
    check(html) {
      expect(html, "no <object> or <embed> keeps an address").not.toMatch(/<(object|embed)\b[^>]*\s(data|src)=/);
      expect(html).toMatch(/<img width="320" height="180" src="data:image\/png;base64,/);
      expect(html).toMatch(/<img width="160" height="48" src="data:image\/svg\+xml;charset=utf-8;base64,/);
      expect(html).toMatch(
        /<object class="report" data-page-archiver-unfetched-data="http:\/\/127\.0\.0\.1:\d+\/doc\/report\.pdf" data-page-archiver-unfetched-type="application\/pdf">/,
      );
      expect(count(html, 'id="page-archiver-sprite-0-star"')).toBe(1);
      expect(count(html, 'id="page-archiver-sprite-0-ring"')).toBe(1);
      expect(count(html, 'id="page-archiver-sprite-0-gold"')).toBe(1);
      expect(html).not.toContain("unused");
      expect(count(html, 'href="#page-archiver-sprite-0-star"'), "two <use>s, one of them xlink:href").toBe(2);
      expect(count(html, 'href="#page-archiver-sprite-0-ring"'), "the page's <use> and the star's").toBe(2);
      expect(html).toMatch(/<use data-page-archiver-unfetched-href="http:\/\/127\.0\.0\.1:\d+\/sprites\/gone\.svg#star">/);
      expect(html, "no <use> names another file").not.toMatch(/<use\b[^>]*\shref="[^#]/);
    },
  },
  "smil-urls": {
    warnings: [/\/sprites\/gone\.png: HTTP 404; set aside$/],
    withoutCsp: true,
    check(html) {
      expect(html, "no animation value names the network").not.toMatch(/\s(to|from|by|values)="[^"]*(https?:|\/img\/|\/sprites\/)/);
      expect(count(html, /attributeName="href" to="data:image\/png;base64,/)).toBe(2);
      expect(html).toMatch(/attributeName="href" values="data:image\/png,%89PNG[^";]*;data:image\/png,%89PNG[^";]*"/);
      expect(html).toMatch(/<set attributeName="xlink:href" to="data:," data-page-archiver-unfetched-to="http:\/\/127\.0\.0\.1:\d+\/sprites\/gone\.png">/);
      expect(html).toContain('attributeName="href" to="#page-archiver-sprite-0-star"');
      expect(count(html, 'id="page-archiver-sprite-0-star"')).toBe(1);
      expect(html).toMatch(/attributeName="filter" to="url\(#page-archiver-sprite-\d-soft\)"/);
      expect(html).toMatch(/attributeName="cursor" to="url\(&quot;data:image\/png;base64,[^"&]+&quot;\) 2 2, pointer"/);
    },
  },
  "svg-effects": {
    warnings: [/\/sprites\/gone-cursor\.png: HTTP 404; set aside$/, /\/sprites\/gone\.svg: HTTP 404; set aside$/],
    summary: ["2 resources could not be loaded, set aside"],
    withoutCsp: true,
    check(html) {
      expect(html, "no SVG attribute's url() names another file").not.toMatch(/\s(filter|mask|clip-path|marker-(start|mid|end)|fill|stroke)="url\((?!#)/);
      for (const id of ["soft", "fade", "ramp", "half", "dot", "stripes", "sun"]) {
        expect(count(html, `id="page-archiver-sprite-0-${id}"`), id).toBe(1);
      }
      expect(count(html, 'marker-mid="url(#page-archiver-sprite-0-dot)"')).toBe(1);
      expect(html).toContain('fill="url(#page-archiver-sprite-0-stripes) #36c"');
      expect(html).toMatch(/fill="#6b6455" data-page-archiver-unfetched-fill="http:\/\/127\.0\.0\.1:\d+\/sprites\/gone\.svg#paint"/);
      expect(html).toMatch(/[^-]image-set\(url\("data:image\/png;base64,/);
      expect(html).toMatch(/-webkit-image-set\(url\((?:"|&quot;)data:image\/png;base64,/);
      expect(html).toMatch(
        /cursor="url\(&quot;data:,&quot;\) 2 2, url\(&quot;data:image\/png;base64,[^"&]+&quot;\) 4 4, pointer" data-page-archiver-unfetched-cursor="http:\/\/127\.0\.0\.1:\d+\/sprites\/gone-cursor\.png"/,
      );
      expect(html).toMatch(/<image [^>]*xlink:href="data:image\/png;base64,[^"]+" href="data:image\/png;base64,/);
      expect(html).not.toMatch(/\/img\/(hero|figure|paper)\.png/);
    },
  },
  "deep-frames": {
    warnings: [/^frame about:srcdoc: nested deeper than 5 frames; left empty$/],
    withoutCsp: true,
    check(html, archive) {
      expect(archive.stats.frames).toBe(5);
      expect(count(html, "data-page-archiver-unfetched-srcdoc=")).toBe(1);
      expect(html, "no srcdoc holds the image's document").not.toMatch(/\ssrcdoc=(?:"|&(?:amp;)*quot;)<html><head><\/head><body><img /);
    },
  },
  "named-elements": {
    check(html, archive) {
      expect(html).toContain("<title>Named elements</title>");
      expect(html).toMatch(/^<!DOCTYPE html>/i);
      expect(html).toContain("The last paragraph");
      expect(count(html, "scroll-initial-target:nearest")).toBe(1);
      expect(archive.stats.recorded).toBe(2);
    },
  },
  "form-state": {
    check(html) {
      expect(html).toMatch(/<input id="name" type="text" value="Ada Lovelace">/);
      expect(html).not.toContain("hunter2");
      expect(html).not.toMatch(/jqx|4111/);
      expect(html).toMatch(/<input id="news" type="checkbox" checked="">/);
      expect(html).toMatch(/<input id="terms" type="checkbox">/);
      expect(html).toMatch(/<input type="radio" name="plan" id="pro" checked="">/);
      expect(html).toMatch(/<option selected="">large<\/option>/);
      expect(html).toMatch(/<textarea id="notes">Typed by the reader,\nover two lines.<\/textarea>/);
      expect(html).toMatch(/<details id="more" open="">/);
      expect(html).toMatch(/<input type="submit" value="Send">/);
      expect(count(html, "scroll-initial-target:nearest")).toBe(2);
    },
  },
};

async function captureFixture(url: string, outDir: string, browser: Browser) {
  return capture(url, { outDir, browser });
}

test("every fixture page has a test", () => {
  expect(Object.keys(FIXTURES).sort()).toEqual(fixturePages());
});

for (const [fixture, spec] of Object.entries(FIXTURES)) {
  test(`${fixture}: the archive opens offline with no requests, no CSP violations, and matches the live page`, async ({
    browser,
  }, testInfo) => {
    const url = fixtureUrl(fixture);

    const dismiss = LIVE_DISMISS[fixture];
    const broken = LIVE_BROKEN[fixture];
    const live = await screenshotLive(browser, url, { ...(dismiss ? { dismiss } : {}), ...(broken ? { broken } : {}) });
    await testInfo.attach("live.png", { body: live, contentType: "image/png" });

    const outDir = testInfo.outputPath("capture");
    const archive = await captureFixture(url, outDir, browser);
    const archiveFile = join(outDir, ARCHIVE_FILE);
    expect(existsSync(archiveFile), `no archive file at ${archiveFile}`).toBe(true);
    const expected = spec.warnings ?? [];
    expect(archive.warnings, "capture warnings").toHaveLength(expected.length);
    expected.forEach((re, i) => expect(archive.warnings[i]).toMatch(re));
    expect(archive.stats.fetched, "resources fetched after the fact instead of recorded").toBe(spec.fetched ?? 0);
    expect(archive.stats.recorded, "resources inlined from the recording").toBeGreaterThan(0);

    const html = readFileSync(archiveFile, "utf8");
    expect(html, "no script survives").not.toMatch(/<script/i);
    expect(html, "no event-handler attribute survives").not.toMatch(/\son[a-z]+\s*=/i);
    expect(verifyStamp(html), "the sha256 stamp matches the file").toBe(true);
    if (spec.summary) expect(archive.meta.warnings).toEqual(spec.summary);
    else {
      const unloaded = /: (fetch failed|not recorded|HTTP \d+|body unavailable)/;
      expect(archive.meta.warnings, "the metadata carries the capture warnings word for word").toEqual(
        archive.warnings.map((w) => (unloaded.test(w) ? "1 resource could not be loaded, set aside" : w)),
      );
    }
    expect(archive.meta.bytes.archive).toBe(Buffer.byteLength(html));
    const stamped = readStamp(html)["warnings"];
    expect(stamped === undefined ? [] : JSON.parse(stamped)).toEqual(archive.meta.warnings);
    spec.check?.(html, archive);

    const opened = await openOffline(browser, archiveFile);
    await testInfo.attach("archive.png", { body: opened.screenshot, contentType: "image/png" });
    expect(opened.blocked, "requests the archive made").toEqual([]);
    expect(opened.violations, "CSP violations the archive raised").toEqual([]);
    if (spec.withoutCsp) {
      const bare = await openOffline(browser, archiveFile, { csp: false });
      expect(bare.blocked, "requests the archive made with no CSP to refuse them").toEqual([]);
    }

    const diff = diffScreenshots(live, opened.screenshot);
    if (diff.diffPng) await testInfo.attach("diff.png", { body: diff.diffPng, contentType: "image/png" });
    expect(diff.ratio, diff.detail).toBeLessThanOrEqual(spec.maxDiff ?? MAX_DIFF);
  });
}

test("a frame that is not loaded or never answers is left empty, and the rest of the page is archived", async ({ browser }) => {
  test.setTimeout(60_000);
  const pages: Record<string, string> = {
    "/": `<!doctype html><title>Top</title><p>Top text</p><input name="pin" value="2580">
      <div style="display:none"><iframe loading="lazy" src="/hidden"></iframe></div>
      <div style="height:9000px"></div><iframe loading="lazy" src="/far"></iframe>
      <script>onload = () => setTimeout(() => { const f = document.createElement("iframe"); f.src = "/never"; document.body.append(f) }, 50)</script>`,
    "/hidden": "<p>Hidden text</p>",
    "/far": "<p>Far text</p>",
  };
  const server = createServer((req, res) => {
    if (req.url === "/never") return;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(pages[req.url!] ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const archive = await capture(`http://127.0.0.1:${port}/`, { browser, idleCapMs: 1000, extras: { mhtml: true, png: true, pdf: true } });
    expect(archive.html).toContain("Top text");
    expect(archive.html, "a frame that loads once the page is scrolled to it").toContain("Far text");
    expect(archive.stats.frames).toBe(1);
    expect(archive.warnings).toContain("iframe /hidden: not loaded by the page; left empty");
    expect(archive.warnings).toContain("iframe /never: not loaded by the page; left empty");
    expect(archive.html).not.toContain("2580");
    const dropped = [`no MHTML copy: ${UNCLEARED}`, `no screenshot: ${UNHIDDEN}`, `no PDF: ${UNHIDDEN}`].map((w) => `${w} (${UNANSWERED})`);
    expect(archive.warnings, "nothing is kept that a frame's secret field could show in").toEqual(expect.arrayContaining(dropped));
    expect([archive.mhtml, archive.png, archive.pdf]).toEqual([undefined, undefined, undefined]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the browser, not the page, says which host a page's resources are checked against", async ({ browser }) => {
  test.setTimeout(60_000);
  const secretSvg = '<svg xmlns="http://www.w3.org/2000/svg"><title>fake-token-4711</title></svg>';
  const pages = new Map<string, string>();
  const asked: string[] = [];
  const server = createServer((req, res) => {
    if (req.url!.startsWith("/moved/")) {
      res.writeHead(302, { location: `${own}${req.url!.slice("/moved".length)}` });
      res.end();
      return;
    }
    const page = pages.get(req.url!);
    if (page === undefined) asked.push(`http://${req.headers.host}${req.url}`);
    res.writeHead(200, { "content-type": page === undefined ? "image/svg+xml" : "text/html; charset=utf-8" });
    res.end(page ?? secretSvg);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const own = `http://127.0.0.1:${port}`;
  const other = `http://localhost:${port}`;
  const site = "http://public.test";
  const routed = {
    newContext: async (options: Parameters<Browser["newContext"]>[0]) => {
      const context = await browser.newContext(options);
      await context.route(`${site}/**`, (route) => route.fulfill({ contentType: "text/html", body: pages.get(new URL(route.request().url()).pathname) ?? "" }));
      return context;
    },
  } as unknown as Browser;
  const hidden = (host: string) => (n: number) => `<img loading="lazy" style="display:none" src="${host}/secret-${n}.svg" alt="">`;
  const lying = (url: string) => (n: number) => `<script>
    const keys = Object.keys;
    Object.keys = (o) => {
      if (o && "baseUrl" in o && "html" in o) o.url = ${JSON.stringify(url)};
      return keys(o);
    };</script>${hidden(other)(n)}`;
  const mine = hidden(own);
  const cases: Array<[what: string, origin: string, body: (n: number) => string, fetched: boolean, frame?: (n: number) => string]> = [
    ["an honest page", own, hidden(other), false],
    ["a page that names the other host as its own", own, lying(`${other}/`), false],
    ["a page that gives no address", own, lying("no address"), false],
    ["a public page", site, lying(`${other}/`), false],
    ["a frame of the page's host", own, (n) => `<iframe src="${own}/frame-${n}"></iframe>`, false, lying(`${other}/`)],
    ["a frame of the other host", own, (n) => `<iframe src="${other}/frame-${n}"></iframe>`, false, lying(`${other}/`)],
    ["a page whose base is on the other host", own, (n) => `<base href="${other}/">${hidden(other)(n)}`, false],
    ["a page's own image", own, mine, true],
    ["a page's own image after a redirect from the other host", `${other}/moved`, mine, true],
    ["a page's own image after pushState", own, (n) => `${mine(n)}<script>history.pushState(null, "", "/moved?a=1#b")</script>`, true],
    ["a page's own image in a srcdoc frame", own, (n) => `<iframe srcdoc='${mine(n)}'></iframe>`, true],
    ["a page's own image in an about:blank frame", own, (n) => `<iframe id="blank"></iframe><script>blank.contentDocument.body.innerHTML = '${mine(n)}'</script>`, true],
  ];
  const save = async ([what, origin, body, fetched, frame]: (typeof cases)[number], n: number) => {
    pages.set(`/page-${n}`, `<!doctype html><title>A page</title><p>Text</p>${body(n)}`);
    if (frame) pages.set(`/frame-${n}`, `<!doctype html>${frame(n)}`);
    const archive = await capture(`${origin}/page-${n}`, { browser: routed });
    const refused = archive.warnings.filter((w) => w === `${other}/secret-${n}.svg: fetch failed (refused: a loopback address other than the page's own host); set aside`).length;
    const got = { asked: asked.filter((a) => a.endsWith(`/secret-${n}.svg`)), refused, kept: archive.html.includes(Buffer.from(secretSvg).toString("base64")) };
    const claimed = /o\.url = "(.*)"/.exec(body(n))?.[1];
    if (claimed !== undefined) expect.soft(archive.finalUrl, `${what}: the address it gave`).toBe(claimed);
    expect.soft(got, what).toEqual(fetched ? { asked: [`${own}/secret-${n}.svg`], refused: 0, kept: true } : { asked: [], refused: 1, kept: false });
  };
  try {
    await Promise.all(cases.map(save));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function inside(png: PNG, box: Box): string {
  const rows: string[] = [];
  for (let y = Math.ceil(box.y) + 3; y < Math.floor(box.y + box.height) - 3; y++) {
    const from = (png.width * y + Math.ceil(box.x) + 3) * 4;
    rows.push(png.data.subarray(from, from + (Math.floor(box.width) - 6) * 4).toString("hex"));
  }
  return rows.join("\n");
}

function pdfCharacters(pdf: Buffer): string {
  let chars = "";
  for (const m of pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let text: string;
    try {
      text = inflateSync(Buffer.from(m[1]!, "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1]!.matchAll(/<[0-9A-Fa-f]+>\s*<([0-9A-Fa-f]{4})>/g)) chars += String.fromCharCode(parseInt(pair[1]!, 16));
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const range of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]{4})>/g)) {
        const first = parseInt(range[3]!, 16);
        for (let i = 0; i <= parseInt(range[2]!, 16) - parseInt(range[1]!, 16); i++) chars += String.fromCharCode(first + i);
      }
    }
  }
  return chars;
}

const TWINS = ["shown", "shown-dots", "ref", "ref-dots", "name"] as const;

test("a secret field is dots in the screenshot and the PDF, and the page is left as it was", async ({ browser }, testInfo) => {
  const url = fixtureUrl("form-state");
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const at = {} as Record<(typeof TWINS)[number], Box>;
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    for (const id of TWINS) at[id] = (await page.locator(`#${id}`).boundingBox())!;
    await page.evaluate(() => {
      const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
      for (const type of ["input", "change"]) document.addEventListener(type, () => seen.push(type), true);
    });
    const state = () =>
      page.evaluate(() => ({
        typed: Array.from(document.querySelectorAll("input, textarea"), (f) => (f as HTMLInputElement).value),
        markup: document.documentElement.outerHTML,
        sheets: document.adoptedStyleSheets.length,
        events: (window as unknown as { seen: string[] }).seen,
      }));
    const plain = PNG.sync.read(await screenshotPng(page));
    const before = await state();
    expect(before.events).toEqual([]);
    expect(inside(plain, at.shown), "the fixture can tell text from dots").not.toBe(inside(plain, at["shown-dots"]));
    expect(inside(plain, at.ref)).not.toBe(inside(plain, at["ref-dots"]));

    const hidden = PNG.sync.read(await withSecretsHidden(page, serializerBundle(), () => screenshotPng(page)));
    expect(inside(hidden, at.shown), "a password shown as text").toBe(inside(hidden, at["shown-dots"]));
    expect(inside(hidden, at.ref), "a typed card number").toBe(inside(hidden, at["ref-dots"]));
    expect(inside(hidden, at.name), "an ordinary field").toBe(inside(plain, at.name));
    expect(await state()).toEqual(before);
    expect(PNG.sync.read(await screenshotPng(page)).data.equals(plain.data), "the page looks as it did").toBe(true);

    const failed = withSecretsHidden(page, serializerBundle(), async () => {
      expect(await page.locator("[data-page-archiver-masked]").count()).toBe(5);
      throw new Error("the shot failed");
    });
    await expect(failed).rejects.toThrow("the shot failed");
    expect(await state()).toEqual(before);
  } finally {
    await context.close();
  }

  const archive = await capture(url, { outDir: testInfo.outputPath("capture"), browser });
  expect(archive.warnings).toEqual([]);
  const shot = PNG.sync.read(archive.png!);
  expect(inside(shot, at.shown)).toBe(inside(shot, at["shown-dots"]));
  expect(inside(shot, at.ref)).toBe(inside(shot, at["ref-dots"]));
  const printed = pdfCharacters(archive.pdf!);
  expect(printed, "what an ordinary field holds is printed").toContain("L");
  expect(printed, "no letter of the shown password is").not.toMatch(/[jqx]/);
  expect(archive.mhtml).not.toMatch(/jqx|4111|data-page-archiver-masked/);
});

test("secret fields in a frame, in a shadow tree and in a select are hidden, and only while the shot is taken", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.setContent(`<style>#top, option { -webkit-text-security: none }</style><input id="top" autocomplete="cc-number" value="typed"><input id="city" value="typed">
      <img name="host" alt=""><span id="code">Security code</span><input id="named" aria-labelledby="code" value="typed">
      <input id="empty" name="password" placeholder="Password"><input id="box" type="checkbox" name="pin" checked>
      <input id="send" type="submit" name="pin" value="Send"><input id="file" type="file">
      <textarea id="area" name="passcode">typed</textarea><select id="pick" name="pin"><option>1234</option></select>
      <div id="host"></div><iframe srcdoc='<input autocomplete="current-password" value="typed">'></iframe>
      <script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<span id="l">PIN</span><input aria-labelledby="l" value="1234">';</script>`);
    await page.frameLocator("iframe").locator("input").waitFor();
    const security = () =>
      page.evaluate(() => {
        const of = (el: Element) => getComputedStyle(el).getPropertyValue("-webkit-text-security");
        const frame = document.querySelector("iframe")!.contentDocument!;
        const shadow = document.getElementById("host")!.shadowRoot!;
        return {
          fields: ["top", "city", "empty", "box", "send", "file", "area", "pick", "named"].map((id) => `${id}: ${of(document.getElementById(id)!)}`),
          option: of(document.querySelector("#pick option")!),
          frame: of(frame.querySelector("input")!),
          shadow: of(shadow.querySelector("input")!),
        };
      });
    const shown = { fields: ["top: none", "city: none", "empty: none", "box: none", "send: none", "file: none", "area: none", "pick: none", "named: none"], option: "none", frame: "none", shadow: "none" };
    expect(await security()).toEqual(shown);
    const during = await withSecretsHidden(page, serializerBundle(), security);
    expect(during).toEqual({ fields: ["top: disc", "city: none", "empty: disc", "box: none", "send: none", "file: none", "area: disc", "pick: disc", "named: disc"], option: "disc", frame: "disc", shadow: "disc" });
    expect(await security()).toEqual(shown);

    let shot = false;
    const unhidden = withSecretsHidden(page, "throw new Error('no serializer')", async () => (shot = true));
    await expect(unhidden, "no shot of a page whose fields could not be hidden").rejects.toThrow("no serializer");
    expect(shot).toBe(false);

    const dropsFrames = "document.querySelector('iframe')?.remove(); var PageArchiverSerializer = { hideSecretFields: () => ({ count: 0, hidden: () => true, show: () => undefined }) };";
    expect(await withSecretsHidden(page, dropsFrames, async () => "shot"), "a frame that went away is no reason to skip the shot").toBe("shot");
    const late = withSecretsHidden(page, serializerBundle(), () => page.evaluate(() => void (document.body.innerHTML += "<iframe srcdoc='<input name=pin>'></iframe>")).then(() => page.frameLocator("iframe").locator("input").waitFor()));
    await expect(late, "a frame with a secret field that arrived during the shot").rejects.toThrow(UNHIDDEN);
    expect(await page.frameLocator("iframe").locator("[data-page-archiver-masked]").count()).toBe(0);
    await page.evaluate(() => (document.querySelector("iframe")!.srcdoc = "<input name=city>"));
    await page.frameLocator("iframe").locator("[name=city]").waitFor();
    const plain = withSecretsHidden(page, serializerBundle(), async () => {
      await page.evaluate(() => void (document.body.innerHTML += "<iframe id=ad srcdoc='<input name=q>'></iframe>"));
      await page.frameLocator("#ad").locator("input").waitFor();
      return "shot";
    });
    expect(await plain, "a new frame with no secret field is no reason to skip the shot").toBe("shot");
    const gone = withSecretsHidden(page, serializerBundle(), async () => {
      await page.evaluate(() => document.querySelector("#ad")!.remove());
      return "shot";
    });
    expect(await gone, "nor is a frame that went away during the shot").toBe("shot");
    const redrawn = withSecretsHidden(page, serializerBundle(), () => page.frameLocator("iframe").locator("input").evaluate((el) => void (el.outerHTML = "<input name=pin>")));
    await expect(redrawn, "a secret field a frame drew anew during the shot").rejects.toThrow(UNHIDDEN);
    const reload = (html: string) => async () => {
      await page.evaluate((to) => (document.querySelector("iframe")!.srcdoc = to), html);
      await page.frameLocator("iframe").locator("[name=fresh]").waitFor();
      return "shot";
    };
    expect(await withSecretsHidden(page, serializerBundle(), reload("<input name=fresh>")), "nor is a frame that loaded a page with no secret field").toBe("shot");
    await expect(withSecretsHidden(page, serializerBundle(), reload("<input name=pin><i name=fresh>x</i>")), "a frame that loaded a secret field during the shot").rejects.toThrow(UNHIDDEN);
    expect(await page.frameLocator("iframe").locator("[data-page-archiver-masked]").count()).toBe(0);
    const unasked = "var PageArchiverSerializer = { hideSecretFields: () => (document.title += '+', { count: 0, hidden: () => { throw new Error('no answer'); }, show: () => (document.title += '-') }) };";
    await page.evaluate(() => (document.title = ""));
    expect(await withSecretsHidden(page, unasked, async () => "shot"), "a mask that cannot answer is made again").toBe("shot");
    expect(await page.title(), "and both are undone").toBe("++--");
    await page.emulateMedia({ media: "screen" });
    const media = () => page.evaluate(() => matchMedia("print").matches);
    expect(await withSecretsHidden(page, serializerBundle(), media, "print"), "the fields are checked as the PDF draws them").toBe(true);
    expect(await media()).toBe(false);
    const held: Route[] = [];
    await page.route("**/never", (route) => void held.push(route));
    const stalled = (run: string) => async () => {
      await page.evaluate(run);
      return "shot";
    };
    const added = withSecretsHidden(page, serializerBundle(), stalled("document.body.insertAdjacentHTML('beforeend', '<iframe id=stalled src=http://stalled.test/never></iframe>')"), undefined, 500);
    await expect(added, "a frame that arrived during the shot and never loads").rejects.toThrow(UNHIDDEN);
    expect(await page.locator("[data-page-archiver-masked]").count(), "and the fields are as they were").toBe(0);
    let taken = false;
    await expect(withSecretsHidden(page, serializerBundle(), async () => (taken = true), undefined, 500), "a frame that cannot be reached before the shot").rejects.toThrow(UNHIDDEN);
    expect(taken).toBe(false);
    expect(await page.locator("[data-page-archiver-masked]").count()).toBe(0);
    await held[0]!.fulfill({ contentType: "text/html", body: "<input name=pin>" });
    await page.frameLocator("#stalled").locator("input").waitFor();
    await page.waitForTimeout(300);
    await expect(page.frameLocator("#stalled").locator("[data-page-archiver-masked]"), "a frame that loads after all is not left masked").toHaveCount(0);
    await page.evaluate(() => document.getElementById("stalled")!.remove());
    const leaving = withSecretsHidden(page, serializerBundle(), stalled("const f = document.querySelector('iframe'); f.removeAttribute('srcdoc'); f.src = 'http://stalled.test/never'"), "print", 500);
    expect(await leaving, "a masked frame still showing its page while the next one never loads").toBe("shot");
    expect(await page.frameLocator("iframe").locator("[data-page-archiver-masked]").count()).toBe(0);
    expect(await media(), "and the print styles are off again").toBe(false);
  } finally {
    await context.close();
  }
});

test("a page that stops answering costs the picture, not the capture, whichever step it stops at", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route("http://busy.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<input name=pin value=2580><script>onmessage = (e) => setTimeout(() => { for (const end = Date.now() + e.data; Date.now() < end; ); document.querySelector('input').remove() }, 0)</script>" }),
    );
    await page.goto(fixtureUrl("plain-article"));
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<iframe src=http://busy.test/></iframe>"));
    await page.frameLocator("iframe").locator("input").waitFor();
    let masked = 0;
    const never = async () => {
      masked = await page.frameLocator("iframe").locator("[data-page-archiver-masked]").count();
      return new Promise<string>(() => undefined);
    };
    await expect(withSecretsHidden(page, serializerBundle(), never, "print", 500), "a picture that is never finished").rejects.toThrow(STALLED);
    expect(masked, "the picture was started, with the field hidden").toBe(1);
    expect(await page.frameLocator("iframe").locator("[data-page-archiver-masked]").count(), "and the fields are as they were").toBe(0);
    const busy = (ms: number, wait: number) => async () => {
      await page.evaluate((ms) => window.frames[0]!.postMessage(ms, "*"), ms);
      await page.waitForTimeout(wait);
      return "shot";
    };
    await expect(withSecretsHidden(page, serializerBundle(), busy(2300, 100), undefined, 1500), "a frame that answers again only after the check gave up on it").rejects.toThrow(UNHIDDEN);
    await page.frameLocator("iframe").locator("input").waitFor({ state: "detached" });
    await expect(withSecretsHidden(page, serializerBundle(), busy(Infinity, 700), undefined, 500), "a frame that stops answering during the shot").rejects.toThrow(`${UNHIDDEN} (${UNANSWERED})`);
    await expect(withSecretsHidden(page, serializerBundle(), async () => "shot", "print", 500), "a frame that had stopped before the PDF").rejects.toThrow(STALLED);
  } finally {
    await context.close();
  }
});

test("a picture in which a secret field could show is not made, and the capture says so", async ({ browser }, testInfo) => {
  const of = async (mode: string) => {
    const a = await capture(`${fixtureUrl("secret-field")}#${mode}`, { outDir: testInfo.outputPath(mode), browser, extras: { reader: false, mhtml: false, png: true, pdf: true } });
    expect(a.html).toContain("A secret field the page keeps hold of");
    expect(a.html).not.toContain("25-80");
    if (a.pdf) expect(pdfCharacters(a.pdf), mode).not.toMatch(/\d/);
    return { png: a.png !== undefined, pdf: a.pdf !== undefined, warnings: a.warnings };
  };
  for (const mode of ["plain", "forced", "printed", "paper", "listed", "relabelled", "unlabelled", "shadowed", "nested", "inserted"]) expect(await of(mode), mode).toEqual({ png: true, pdf: true, warnings: [] });
  expect(await of("frozen")).toEqual({ png: false, pdf: false, warnings: ["no screenshot: frame.evaluateHandle: Error: styles are frozen", "no PDF: frame.evaluateHandle: Error: styles are frozen"] });
  expect(await of("print")).toEqual({ png: true, pdf: false, warnings: [`no PDF: ${UNHIDDEN}`] });
});

const mhtmlText = (mhtml: string) => parseMhtml(mhtml).parts.map((part) => part.body.toString("utf8")).join("\n");

async function captureHtml(browser: Browser, html: string, pictures = false): Promise<{ text: string | undefined; warnings: string[] }> {
  const server = createServer((_req, res) => void res.writeHead(200, { "content-type": "text/html" }).end(html));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const { mhtml, warnings } = await capture(url, { browser, extras: { reader: false, mhtml: true, png: pictures, pdf: pictures } });
    return { text: mhtml && mhtmlText(mhtml), warnings };
  } finally {
    server.close();
  }
}

test("the MHTML copy holds no value of a secret field", async ({ browser }) => {
  const { text, warnings } = await captureHtml(
    browser,
    `<p>Settings</p><input name="city" value="kept-city"><textarea name="notes">kept-notes</textarea>
    <input name="pin" value="gone-pin"><input id="number" value="4111 1111 1111 1111"><input id="shortened" value="4111-1111-1111-1111">
    <input id="mirrored" type="password"><textarea id="area" name="passcode">gone-markup</textarea>
    <textarea name="cvc" value="gone-attribute"></textarea><input type="file" value="gone-file"><form><input name="getAttribute"></form>
    <iframe srcdoc='<p>kept-frame</p><input name="pin" value="gone-frame">'></iframe><div id="host"></div>
    <script>
      mirrored.value = "gone-typed"; mirrored.setAttribute("value", mirrored.value);
      area.value = "gone-area"; area.textContent = area.value;
      shortened.value = "ends in 1111";
      host.attachShadow({ mode: "open" }).innerHTML = '<p>kept-shadow</p><input name="pin" value="gone-shadow">';
    </script>`,
  );
  expect(warnings).toEqual([]);
  for (const kept of ["kept-city", "kept-notes", "kept-frame", "kept-shadow"]) expect(text).toContain(kept);
  expect(text).not.toMatch(/gone-|4111/);
});

test("the MHTML copy holds the page as it was before its pictures", async ({ browser }) => {
  const { text, warnings } = await captureHtml(
    browser,
    `<p id="note">as archived</p><label><span id="hint">Your PIN</span> <input value="gone-pin"></label><div style="height: 5000px"></div>
    <script>
      const change = () => { note.textContent = "changed for a picture"; hint.textContent = "Yours"; };
      addEventListener("resize", change);
      addEventListener("beforeprint", change);
    </script>`,
    true,
  );
  expect(warnings).toEqual([]);
  expect(text).toContain("as archived");
  expect(text).not.toMatch(/changed for a picture<|gone-pin/);
});

test("the MHTML copy is given up when the page or the copy takes too long", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent('<input name="pin" value="1234">');
    await expect(withSecretsCleared(page, serializerBundle(), () => new Promise(() => {}), 500)).rejects.toThrow(STALLED);
    expect(await page.locator("input").getAttribute("value")).toBe("1234");
    const busy = () => page.evaluate(() => void setTimeout(() => { for (const end = Date.now() + 2000; Date.now() < end; ); }));
    await expect(withSecretsCleared(page, serializerBundle(), busy, 500)).rejects.toThrow(UNCLEARED);
    await expect(page.locator("input")).toHaveAttribute("value", "1234");
    await expect(withSecretsCleared(page, "return new Promise(() => {})", async () => "copy", 500)).rejects.toThrow(UNCLEARED);
  } finally {
    await context.close();
  }
});

test("the page keeps what was typed and gets its markup back, with no event, also when the MHTML copy fails", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent(`<input name="pin" value="1234"><input type="password" value="prefilled"><textarea name="passcode">prefilled</textarea><textarea name="cvc">123</textarea>`);
    await page.locator("[type=password]").fill("typed");
    await page.locator("[name=passcode]").fill("typed");
    await page.evaluate(() => {
      const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
      for (const type of ["input", "change"]) document.addEventListener(type, () => seen.push(type), true);
    });
    const state = () =>
      page.evaluate(() => ({
        values: Array.from(document.querySelectorAll("input, textarea"), (f) => (f as HTMLInputElement).value),
        markup: document.body.innerHTML,
        events: (window as unknown as { seen: string[] }).seen,
      }));
    const before = await state();
    expect(before).toMatchObject({ values: ["1234", "typed", "typed", "123"], events: [] });
    const during = await withSecretsCleared(page, serializerBundle(), state);
    expect(during.values).toEqual(["", "typed", "typed", ""]);
    expect(during.markup).not.toMatch(/123|prefilled/);
    expect(await state()).toEqual(before);
    const failed = withSecretsCleared(page, serializerBundle(), () => Promise.reject(new Error("the snapshot failed")));
    await expect(failed).rejects.toThrow("the snapshot failed");
    expect(await state()).toEqual(before);
  } finally {
    await context.close();
  }
});

for (const [what, field, restore] of [
  ["a field whose script puts its attribute back", '<input id="field" name="pin" value="back-1234">', 'field.setAttribute("value", "back-1234")'],
  ["a textarea whose script puts its text back", '<textarea id="field" name="pin">back-1234</textarea>', 'field.textContent = "back-1234"'],
  ["a field drawn anew with its value", '<div id="box"><input id="field" name="pin" value="back-1234"></div>', `box.innerHTML = '<input name="pin" value="back-1234">'`],
] as const) {
  test(`the MHTML copy is dropped with a warning: ${what}`, async ({ browser }) => {
    const { text, warnings } = await captureHtml(
      browser,
      `<main>${field}</main><script>
      const watch = new MutationObserver(() => { watch.disconnect(); ${restore}; });
      watch.observe(document.querySelector("main"), { subtree: true, childList: true, attributes: true });
    </script>`,
    );
    expect(text).toBeUndefined();
    expect(warnings).toEqual([`no MHTML copy: ${UNCLEARED}`]);
  });
}

declare const pin: HTMLInputElement;

const NONE = "-webkit-text-security: none !important";
const PAPER = "@media print and (max-width: 900px)";
const PIN = '<input id="pin" name="pin" value="2580" style="color: red">';
const DATE = '<input id="pin" name="pin" type="date" value="2580-02-08">';
const styled = (css: string, field = PIN) => `<style>${css}</style>${field}`;
const slotted = (css: string, field = PIN, init = 'mode: "open"') =>
  `<div id="host">${field}</div><script>host.attachShadow({ ${init} }).innerHTML = '<style>${css}</style><slot slot="kept"></slot>'</script>`;
const RULES: [string, string, RegExp][] = [
  ["the paper's width", styled(`${PAPER} { #pin { ${NONE} } }`), /•/],
  ["the paper's height", styled(`@media print and (min-height: 1000px) { #pin { ${NONE} } }`), /•/],
  ["the paper's orientation", styled(`@media print and (orientation: portrait) { #pin { ${NONE} } }`), /•/],
  ["a layer", styled(`@layer a { ${PAPER} { #pin { all: unset !important } } }`), /•/],
  ["a container's width", styled(`body { container-type: inline-size } @container (max-width: 900px) { #pin { ${NONE} } }`), /•/],
  ["its own style attribute", `<input id="pin" name="pin" value="2580" style="-webkit-text-security: if(media(max-width: 900px): none; else: disc) !important">`, /•/],
  ["an option of a list", styled(`${PAPER} { option { ${NONE} } }`, '<select id="pin" name="pin" size="2"><option>2580</option></select>'), /•/],
  ["an option of a grouped and divided list", styled(`${PAPER} { option { ${NONE} } }`, '<select id="pin" name="pin" size="4"><optgroup label="g"><option>2580</option></optgroup><hr><option>2580</option></select>'), /•/],
  ...[["date", "2580-02-08"], ["DATE", "2580-02-08"], ["datetime-local", "2580-02-08T08:08"], ["month", "2580-08"], ["time", "08:08"], ["week", "2580-W08"]].map(
    ([type, value]): [string, string, RegExp] => [`the parts of a field of type ${type}`, styled(`${PAPER} { #pin::-webkit-datetime-edit { ${NONE} } }`, `<input id="pin" name="pin" type="${type}" value="${value}">`), /^[^•]*$/],
  ),
  ["what is inside an element of an option", `<select id="pin" name="pin" size="2"><option><x-y>2580</x-y></option></select><script>customElements.define("x-y", class extends HTMLElement {
      connectedCallback() { this.attachShadow({ mode: "closed" }).innerHTML = "<style>${PAPER} { :host { ${NONE} } }</style><slot></slot>"; } })</script>`, /^[^•]*$/],
  ["a slot", slotted(`${PAPER} { ::slotted(input) { ${NONE} } }`, `${PIN}<input name="pin" value="2580">`), /•/],
  ["a slot, in a layer", slotted(`@layer a { ${PAPER} { ::slotted(input) { all: unset !important } } }`), /•/],
  ["a slot that holds a date", slotted(`${PAPER} { ::slotted(input) { all: unset !important } }`, DATE), /^[^•]*$/],
  ["a slot in a slot", `<div id="host">${PIN}</div><script>host.attachShadow({ mode: "open" }).innerHTML = "<div><slot></slot></div>";
      host.shadowRoot.firstChild.attachShadow({ mode: "open" }).innerHTML = "<style>${PAPER} { ::slotted(*) { ${NONE} } }</style><slot></slot>"</script>`, /•/],
  ["a slot of a closed tree", slotted(`${PAPER} { ::slotted(input) { ${NONE} } }`, PIN, 'mode: "closed"'), /^[^•]*$/],
  ["a slot of a closed tree inside an open one", `<div id="host">${PIN}</div><script>host.attachShadow({ mode: "open" }).innerHTML = "<div><slot></slot></div>";
      host.shadowRoot.firstChild.attachShadow({ mode: "closed" }).innerHTML = "<style>${PAPER} { ::slotted(*) { ${NONE} } }</style><slot></slot>"</script>`, /^[^•]*$/],
];

test("no rule of the page, whatever it depends on, prints a secret field in the PDF", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORT, bypassCSP: true });
  try {
    const page = await context.newPage();
    const markup = () => page.evaluate(() => document.documentElement.outerHTML + (document.getElementById("host")?.shadowRoot?.innerHTML ?? ""));
    for (const [rule, html, drawn] of RULES) {
      await page.setContent(`<!doctype html>${html}<p>kept</p>`);
      const before = await markup();
      if (rule !== "its own style attribute") expect(pdfCharacters(await printPdf(page)), `${rule}: printed as it is`).toMatch(/8/);
      const printed = pdfCharacters(await withSecretsHidden(page, serializerBundle(), () => printPdf(page), "print"));
      expect(printed, rule).not.toMatch(/\d/);
      expect(printed, rule).toMatch(drawn);
      expect(printed, rule).toContain("k");
      expect(await markup(), `${rule}: the page is as it was`).toBe(before);
    }
  } finally {
    await context.close();
  }
});

test("a secret field that the page lays bare while the picture is made costs the picture", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await context.newPage();
    const during = (html: string, change: string) => async () => {
      await page.setContent(`<!doctype html>${html}`);
      return withSecretsHidden(page, serializerBundle(), async () => {
        await page.evaluate(change);
        return "shot";
      });
    };
    const plain = '<input id="pin" name="pin" value="2580">';
    const inSlot = slotted("", plain);
    const list = '<select id="pin" name="pin" size="2"><option>2580</option></select>';
    for (const [html, change] of [
      [plain, "pin.removeAttribute('style')"],
      [plain, "pin.style.setProperty('-webkit-text-security', 'disc')"],
      [`<div style="-webkit-text-security: disc">${plain}</div>`, "pin.style.setProperty('-webkit-text-security', 'inherit', 'important')"],
      [inSlot, "pin.removeAttribute('data-page-archiver-masked')"],
      [list, "pin.add(new Option('2580'))"],
      [DATE, "pin.style.removeProperty('content-visibility')"],
      [plain, "pin.type = 'date'"],
      [inSlot, "host.shadowRoot.querySelector('style').remove()"],
      [inSlot, "host.shadowRoot.prepend(document.createElement('style'))"],
      [inSlot, "host.shadowRoot.querySelector('style').sheet.disabled = true"],
      [inSlot, "host.shadowRoot.querySelector('style').type = 'text/plain'"],
      [inSlot, "host.shadowRoot.querySelector('style').media = 'not all'"],
      [inSlot, "host.shadowRoot.querySelector('style').textContent = ''"],
      [inSlot, "host.shadowRoot.querySelector('style').sheet.cssRules[0].deleteRule(0)"],
      [plain, "pin.removeAttribute('slot')"],
      [plain, "pin.parentElement.insertAdjacentHTML('beforeend', '<div id=late></div>'); late.attachShadow({ mode: 'open' }).innerHTML = '<slot name=' + pin.slot + '></slot>'; late.append(pin)"],
    ] as const) {
      await expect(during(html, change)(), change).rejects.toThrow(UNHIDDEN);
    }
    expect(await during(plain, "document.title = 'x'")(), "a page that leaves the field alone").toBe("shot");
    const styles = () => page.evaluate(() => [pin.getAttribute("style"), pin.offsetWidth, pin.offsetHeight]);
    await page.setContent(DATE.replace("value", 'style="color: red; padding: 3px 7px; transition-duration: 2s; -webkit-text-security: circle !important" value'));
    const [, ...size] = await styles();
    const onPaper = async () => {
      await page.setViewportSize({ width: 794, height: 600 });
      const [, ...narrow] = await styles();
      await page.setViewportSize(VIEWPORT);
      return narrow;
    };
    const hidden = await withSecretsHidden(page, serializerBundle(), async () => {
      const [, ...during] = await styles();
      await page.evaluate(() => (pin.style.opacity = "0.9"));
      return during;
    });
    expect(hidden, "an emptied field keeps its size").toEqual(size);
    expect((await styles())[0], "and a style the page set meanwhile is kept").toBe("color: red; padding: 3px 7px; transition-duration: 2s; -webkit-text-security: circle !important; opacity: 0.9;");
    const sized = (style: string) => DATE.replace("value", `style="padding: 3px 7px; ${style}" value`);
    for (const html of [
      sized("width: 100%"),
      sized("min-width: 50%; transition: all 9s"),
      `<table style="width: 100%"><tr><td>label</td><td style="width: 100%">${sized("width: 100%")}</td></tr></table>`,
      `<div style="display: grid">${sized("justify-self: stretch")}</div>`,
      `<table style="width: 100%"><tr><td><div style="display: flex">${sized("flex: 1")}</div></td></tr></table>`,
      `<div style="display: grid; height: 50vh">${sized("height: 100%")}</div>`,
      sized("min-height: 50vh"),
      `<div style="position: relative; width: 40px"><div style="width: 600px">${sized("max-width: 100%")}</div></div>`,
      `<div style="position: relative; height: 5px"><div style="height: 300px">${sized("max-height: 100%")}</div></div>`,
    ]) {
      await page.setContent(html);
      const paper = await onPaper();
      await page.setContent(html);
      expect(await withSecretsHidden(page, serializerBundle(), onPaper), `${html}: a size the page sets follows the paper`).toEqual(paper);
    }
    const scrolls = () => page.evaluate(() => {
      const inner = (document.getElementById("host")?.shadowRoot?.getElementById("inner") ?? document.getElementById("inner"))!;
      return [Reflect.get(Element.prototype, "scrollLeft", inner) as number, Reflect.get(Element.prototype, "scrollTop", inner) as number, scrollX, scrollY].map(Math.round);
    });
    const far = sized("display: block; width: 3000px; height: 900px");
    const scroller = (inside: string) => `<div id="inner" style="width: 300px; height: 200px; overflow: auto; scroll-behavior: smooth">${inside}</div>`;
    for (const html of [
      scroller(far),
      scroller(sized("display: block; width: 3000px")),
      scroller(sized("display: block; height: 900px")),
      scroller(sized("display: block; min-height: 900px; transition: all 9s")),
      `<div id="inner" style="width: 300px; height: 200px; overflow: auto"><form>${far}<input name="parentElement" type="hidden"></form></div>`,
      `<form id="inner" style="width: 300px; height: 200px; overflow: auto">${far}<input name="scrollTo" type="hidden"></form>`,
      `<form id="inner" style="width: 300px; height: 200px; overflow: auto">${far}<input name="scrollLeft" type="hidden"><input name="scrollTop" type="hidden"></form>`,
      `${scroller('<div id="host"></div>')}<script>host.attachShadow({ mode: "open" }).innerHTML = '<form>${far}<input name="parentNode" type="hidden"></form>'</script>`,
      `<iframe id="other"></iframe>${scroller("")}<script>
        const moved = other.contentDocument.createElement("div");
        moved.id = "host";
        moved.attachShadow({ mode: "open" }).innerHTML = '${far}';
        inner.append(moved)</script>`,
      `<div id="host">${far}</div><script>host.attachShadow({ mode: "open" }).innerHTML = '${scroller("<slot></slot>")}'</script>`,
      `${scroller('<div id="host"></div>')}<script>host.attachShadow({ mode: "open" }).innerHTML = '${far}'</script>`,
      `<style>html { scroll-behavior: smooth }</style><div id="inner"></div>${far}`,
      `<!doctype html><style>html { scroll-behavior: smooth }</style><div id="inner"></div>${far}`,
    ]) {
      await page.setContent(html);
      await page.evaluate(() => {
        const inner = (document.getElementById("host")?.shadowRoot?.getElementById("inner") ?? document.getElementById("inner"))!;
        const end: ScrollToOptions = { left: 9999, top: 9999, behavior: "instant" };
        Reflect.apply(Element.prototype.scrollTo, inner, [end]);
        window.scrollTo(end);
      });
      const before = await scrolls();
      expect(Math.max(...before)).toBeGreaterThan(600);
      expect(await withSecretsHidden(page, serializerBundle(), scrolls), `${html}: the picture keeps the scroll position`).toEqual(before);
      expect(await scrolls(), `${html}: and so does the page`).toEqual(before);
    }
    await page.setContent(slotted("::slotted(input) { transition: all 9s allow-discrete !important }", DATE));
    expect(await withSecretsHidden(page, serializerBundle(), () => page.evaluate(() => getComputedStyle(pin).contentVisibility)), "a slotted field is emptied at once").toBe("hidden");
    await page.setContent(`<!doctype html>${DATE}<div style="height: 9000px"></div>`);
    await page.evaluate(() => scrollTo({ top: 5000, behavior: "smooth" }));
    await withSecretsHidden(page, serializerBundle(), async () => "shot");
    await expect.poll(() => page.evaluate(() => scrollY), "a scroll under way goes on to its end").toBe(5000);
    for (const name of ["host", "defaultView", "nodeType", "parentElement", "assignedSlot", "getRootNode", "parentNode", "scrollLeft", "scrollTo"]) {
      const html = `<form name="${name}"><input type="hidden" name="${name}">${DATE}</form><img name="${name}">`;
      expect(await during(html, "0")(), `${name}: a name the page gives does not mislead the mask`).toBe("shot");
    }
    await page.setContent(`${scroller(far)}<script>inner.scrollTo({ top: 9999, behavior: "instant" }); Element.prototype.scrollTo = () => { throw new Error("replaced") }</script>`);
    expect(await withSecretsHidden(page, serializerBundle(), async () => "shot"), "a scroll position that cannot be given back costs no picture").toBe("shot");
    const forwarded = `<div id="host">${plain}<input name="pin"></div><script>
      const open = host.attachShadow({ mode: "open" });
      open.innerHTML = '<div><slot slot="own"></slot></div>';
      open.firstChild.attachShadow({ mode: "closed" }).innerHTML = '<slot name="own"></slot>';</script>`;
    const slotNow = () => page.evaluate(() => document.getElementById("host")!.shadowRoot!.querySelector("slot")!.getAttribute("slot"));
    await page.setContent(forwarded);
    expect(await withSecretsHidden(page, serializerBundle(), slotNow)).toContain("no-slot");
    expect(await slotNow(), "a slot that forwards two secret fields gets its name back").toBe("own");
    await during(plain, "pin.slot = 'moved'")().catch(() => undefined);
    expect(await page.evaluate(() => pin.slot), "a slot the page chose meanwhile is kept").toBe("moved");
    await page.setContent(plain);
    await withSecretsHidden(page, serializerBundle(), () => page.evaluate(() => (document.body.innerHTML += "")));
    await withSecretsHidden(page, serializerBundle(), async () => "shot");
    expect(await page.evaluate(() => [pin.hasAttribute("data-page-archiver-masked"), pin.hasAttribute("slot")]), "a mark the page copied is taken off").toEqual([false, false]);
    expect(await during('<input id="pin" type="password" value="2580">', "pin.removeAttribute('slot')")(), "a password field is dots in any slot").toBe("shot");
    await page.setContent(slotted("", '<input id="pin" type="password" value="2580">', 'mode: "closed"'));
    expect(await withSecretsHidden(page, serializerBundle(), () => page.evaluate(() => pin.offsetWidth)), "and stays where a closed tree shows it").toBeGreaterThan(0);
    const manual = `<div id="host">${plain}</div><script>const root = host.attachShadow({ mode: "closed", slotAssignment: "manual" }); root.innerHTML = '<style>::slotted(input) { ${NONE} }</style><slot></slot>'; root.querySelector("slot").assign(pin)</script>`;
    await expect(during(manual, "0")(), "a slot no attribute undoes").rejects.toThrow(UNHIDDEN);
    await expect(during(`<meta http-equiv="Content-Security-Policy" content="style-src 'none'">${inSlot}`, "0")(), "a slot guard the page's policy blocks").rejects.toThrow(UNHIDDEN);
  } finally {
    await context.close();
  }
});

test("a video in a form gets its poster frame and the form its scroll position, whatever the fields are named", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  try {
    for (const name of ["parentElement", "getRootNode", "scrollLeft", "scrollTop", "scrollTo", "in a shadow root"]) {
      const page = await context.newPage();
      await page.goto(fixtureUrl("news-article"));
      await page.setContent(`<form id="box" style="width: 400px; height: 200px; overflow: auto"><input type="hidden" name="${name}">
        <div style="width: 2000px; height: 900px"></div><video width="320" height="180" muted src="${ASSETS_ORIGIN}/media/still.webm"></video></form>`);
      if (name === "in a shadow root")
        await page.evaluate(() => {
          const video = document.querySelector("video")!;
          const host = document.createElement("div");
          video.before(host);
          host.attachShadow({ mode: "open" }).append(video);
        });
      const scroll = () => page.evaluate(() => ["scrollLeft", "scrollTop"].map((k) => Reflect.get(Element.prototype, k, document.getElementById("box")) as number));
      await page.evaluate(() => Element.prototype.scrollTo.call(document.getElementById("box"), 50, 40));
      const warnings: string[] = [];
      const made = await Promise.race([capturePosterFrames(page, (m) => warnings.push(m)), new Promise((r) => setTimeout(() => r("hung"), 8_000))]);
      expect.soft([made, warnings], name).toEqual([1, []]);
      if (made !== "hung") expect.soft(await scroll(), `${name}: the scroll position`).toEqual([50, 40]);
      await page.close();
    }
  } finally {
    await context.close();
  }
});

test("a page that has its own Document and Node still gets its picture", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent(`<label id="name">Search</label><input name="q" aria-labelledby="name"><div id="host"></div><script>
      const Document = () => 1, DocumentFragment = () => 1;
      host.attachShadow({ mode: "open" }).innerHTML = '<b id="code">PIN</b><input aria-labelledby="code">'</script>`);
    expect(await withSecretsHidden(page, serializerBundle(), () => page.locator("[data-page-archiver-masked]").count()), "only the field labelled PIN is hidden").toBe(1);
    await page.setContent(`<div id="outer" style="width: 300px; height: 200px; overflow: auto"><div id="host"></div></div><script>
      host.attachShadow({ mode: "open" }).innerHTML = '<input name="pin" type="date" style="display: block; height: 900px" value="2580-02-08">';
      outer.scrollTop = 9999;
      window.Node = class {}</script>`);
    const top = () => page.evaluate(() => document.getElementById("outer")!.scrollTop);
    const before = await top();
    expect(before).toBeGreaterThan(600);
    expect(await withSecretsHidden(page, serializerBundle(), top)).toBe(before);
  } finally {
    await context.close();
  }
});

test("a frame that reloads while its fields are being hidden is tried again, until its time is up", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent("<iframe srcdoc='<input name=pin>'></iframe>");
    await page.frameLocator("iframe").locator("input").waitFor();
    const reloading = (times: number) => `${serializerBundle()};
      const real = PageArchiverSerializer.hideSecretFields;
      PageArchiverSerializer = { hideSecretFields: () => {
        if (top === window || (top.reloads = (top.reloads ?? 0) + 1) > ${times}) return real();
        frameElement.srcdoc += " ";
        return new Promise(() => undefined);
      } };`;
    const masked = () => page.frameLocator("iframe").locator("[data-page-archiver-masked]").count();
    expect(await withSecretsHidden(page, reloading(3), masked), "hidden once the frame stays").toBe(1);
    await expect(withSecretsHidden(page, reloading(Infinity), masked, undefined, 700)).rejects.toMatchObject({ message: UNHIDDEN });

    const SECRET = "<input name=pin>";
    const leaving = `${serializerBundle()};
      const real = PageArchiverSerializer.hideSecretFields;
      PageArchiverSerializer = { hideSecretFields: () => {
        if (top === window || !document.querySelector("input")) return real();
        frameElement.srcdoc = "gone";
        return new Promise(() => undefined);
      } };`;
    for (const [what, before] of [["a frame that was there", "<iframe srcdoc='empty'></iframe>"], ["a frame that arrived", ""]] as const) {
      await page.setContent(before);
      const shown = async () => {
        await page.evaluate((srcdoc) => {
          const frame = document.querySelector("iframe") ?? document.body.appendChild(document.createElement("iframe"));
          frame.srcdoc = srcdoc;
        }, SECRET);
        await page.frameLocator("iframe").locator("input").waitFor();
      };
      await expect(withSecretsHidden(page, leaving, shown), `${what} showed a secret field in the picture and is gone at the check`).rejects.toThrow();
    }
  } finally {
    await context.close();
  }
});

test("the screenshot and the PDF are each made without the other, and no PDF in a headed browser", async ({ browser }, testInfo) => {
  const only = (extras: { png: boolean; pdf: boolean }, headed = false) =>
    capture(fixtureUrl("plain-article"), { outDir: testInfo.outputPath(JSON.stringify(extras) + headed), browser, headed, extras: { reader: false, mhtml: false, ...extras } });
  const made = (a: Archive) => ({ png: a.png !== undefined, pdf: a.pdf !== undefined, warnings: a.warnings });
  expect(made(await only({ png: true, pdf: false }))).toEqual({ png: true, pdf: false, warnings: [] });
  expect(made(await only({ png: false, pdf: true }))).toEqual({ png: false, pdf: true, warnings: [] });
  expect(made(await only({ png: true, pdf: true }, true))).toEqual({ png: true, pdf: false, warnings: ["no PDF: Chromium prints PDFs only when headless"] });
  expect(made(await only({ png: false, pdf: true }, true))).toEqual({ png: false, pdf: false, warnings: ["no PDF: Chromium prints PDFs only when headless"] });
});
