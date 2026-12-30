import { inflateSync } from "node:zlib";
import { expect, test, type Route } from "@playwright/test";
import { PNG } from "pngjs";
import { capture, type Archive } from "@page-archiver/core";
import { serializerBundle } from "../../packages/core/src/capture.ts";
import { printPdf, screenshotPng, STALLED, UNANSWERED, UNHIDDEN, withSecretsHidden } from "../../packages/core/src/extras/shot.ts";
import { POSTER_FRAME_ATTRIBUTE } from "../../packages/core/src/inline/media.ts";
import { capturePosterFrames } from "../../packages/core/src/posters.ts";
import { ASSETS_ORIGIN, fixtureUrl, VIEWPORT } from "./env.ts";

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

test("a secret field over a video is dots in the video's poster frame, which is left out when it cannot be", async ({ browser }) => {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.goto(fixtureUrl("plain-article"));
    await page.setContent(`<video width="320" height="180" poster="${ASSETS_ORIGIN}/img/figure.png"></video>
      <input autocomplete="cc-number" value="4111 1111 1111 1111" style="position: absolute; left: 30px; top: 30px">`);
    const video = page.locator("video");
    const picture = async () => `data:image/png;base64,${(await video.screenshot()).toString("base64")}`;
    const security = (value: string) => page.locator("input").evaluate((el, v) => el.style.setProperty("-webkit-text-security", v), value);
    const plain = await picture();
    await security("disc");
    const dots = await picture();
    await security("");
    expect(dots, "the picture can tell text from dots").not.toBe(plain);

    const warnings: string[] = [];
    const poster = () => video.getAttribute(POSTER_FRAME_ATTRIBUTE);
    expect(await capturePosterFrames(page, "throw new Error('no serializer')", (m) => warnings.push(m))).toBe(0);
    expect(warnings).toEqual([expect.stringMatching(/^video #1: no poster frame \(.*no serializer\)$/)]);
    expect(await poster()).toBeNull();
    expect(await capturePosterFrames(page, serializerBundle(), (m) => warnings.push(m))).toBe(1);
    expect(warnings).toHaveLength(1);
    expect((await poster()) === dots).toBe(true);
    expect((await picture()) === plain, "and the page looks as it did").toBe(true);
  } finally {
    await context.close();
  }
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
