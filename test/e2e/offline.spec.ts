import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type Browser } from "@playwright/test";
import { ARCHIVE_FILE, capture, readStamp, verifyStamp, type Archive } from "@page-archiver/core";
import { serializerBundle } from "../../packages/core/src/capture.ts";
import { capturePosterFrames } from "../../packages/core/src/posters.ts";
import { UNANSWERED, UNCLEARED, UNHIDDEN } from "../../packages/core/src/extras/shot.ts";
import { fixturePages } from "../../fixtures/server.ts";
import { diffScreenshots } from "./compare.ts";
import { ASSETS_ORIGIN, fixtureUrl } from "./env.ts";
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
      expect(html).toMatch(/style="--caption:'http:\/\/127\.0\.0\.1:\d+\/img\/lazy-4\.png\?vi-shown#name'"/);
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
      const made = await Promise.race([capturePosterFrames(page, serializerBundle(), (m) => warnings.push(m)), new Promise((r) => setTimeout(() => r("hung"), 8_000))]);
      expect.soft([made, warnings], name).toEqual([1, []]);
      if (made !== "hung") expect.soft(await scroll(), `${name}: the scroll position`).toEqual([50, 40]);
      await page.close();
    }
  } finally {
    await context.close();
  }
});
