import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { capture, writeCapture } from "@page-archiver/core";
import { openFromDisk, serving } from "./from-disk.ts";

const URL = "http://public.test/";
const html = (head: string, body: string, script: string) =>
  `<!doctype html><title>Tides</title>${head}<main style="position: relative; z-index: 9"><h1>Tides</h1><p>The tide comes in twice a day.</p></main>${body}<script>${script}</script>`;

const pages: Array<[what: string, body: string]> = [
  ["a popover with the browser's own style", html(`<style>#x + p { color: red }</style>`, `<div id="x" popover>High water</div><p>Low water</p>`, `x.showPopover()`)],
  [
    "a popover that a rule places, its backdrop switched off",
    html(
      `<style>#x { position: relative; inset: 40px auto auto 40px; margin: 0 } #x::backdrop { background: red; display: none }</style>`,
      `<div id="x" popover>High water</div>`,
      `x.showPopover()`,
    ),
  ],
  [
    "a popover styled when open, with a backdrop",
    html(
      `<style>#x { display: none; border: 0 } #x:popover-open { display: flex; inset: auto 20px 20px auto; background: rgb(200, 0, 0) } #x:popover-open b { color: rgb(0, 0, 200) }
        #x::backdrop { background: rgba(0, 100, 0, 0.4) }</style>`,
      `<div id="x" popover><b>High water</b></div>`,
      `x.showPopover()`,
    ),
  ],
  [
    "a popover placed on the page from inside a box that is placed too",
    html(
      `<style>#box { position: relative; margin: 50px 0 0 300px; border: 5px solid } #x { position: absolute; inset: auto; left: 320px; top: 80px; margin: 7px; width: 25% }</style>`,
      `<div id="box"><p>Low water</p><div id="x" popover>High water</div></div>`,
      `x.showPopover()`,
    ),
  ],
  [
    "a popover centred on the page from inside a shadow root on a placed box",
    html(
      `<style>#box { position: relative; margin: 50px 0 0 300px; width: 200px }</style>`,
      `<div id="box"><template shadowrootmode="open"><style>div { position: absolute; top: 80px }</style><div popover>High water</div></template></div>`,
      `box.shadowRoot.querySelector("div").showPopover()`,
    ),
  ],
  [
    "a popover opened over a modal dialog",
    html(`<style>#y { inset: 20px auto auto 20px; margin: 0 }</style>`, `<dialog id="x">High water</dialog><div id="y" popover="manual">Saved</div>`, `x.showModal(); y.showPopover()`),
  ],
  [
    "an absolute popover on a page with an image named host",
    html(`<style>#x { position: absolute }</style>`, `<img name="host" alt=""><div id="x" popover>High water</div>`, `x.showPopover()`),
  ],
  [
    "a popover form with fields named like DOM members",
    html(
      `<style>#x::backdrop { background: rgba(0, 0, 0, 0.5) }</style>`,
      `<img name="elementFromPoint" alt=""><form id="x" popover><input name="setAttribute"><input name="getAttribute"><input name="parentNode"></form>`,
      `HTMLElement.prototype.showPopover.call(x)`,
    ),
  ],
  [
    "a modal dialog with slotted content over another",
    html(
      `<style>#y { width: 500px; height: 200px }</style>`,
      `<div id="host"><template shadowrootmode="open"><dialog id="a"><slot></slot></dialog><dialog id="b" style="width: 500px; height: 200px">Low water</dialog></template><p>High water</p></div>`,
      `host.shadowRoot.querySelector("#b").showModal(); host.shadowRoot.querySelector("#a").showModal()`,
    ),
  ],
  [
    "a modal dialog with the browser's own style",
    html(`<style>body > * { max-width: 60rem; margin-inline: auto } dialog + p { color: red }</style>`, `<dialog id="x">High water</dialog><p>Low water</p>`, `x.showModal()`),
  ],
  [
    "a modal dialog opened over a later one, its backdrop below the heading",
    html(
      `<style>dialog { width: 300px } #y { width: 500px; height: 200px } #x::backdrop { top: 60px; background: rgba(0, 0, 0, 0.5) }</style>`,
      `<dialog id="x">High water</dialog><dialog id="y">Low water</dialog>`,
      `y.showModal(); x.showModal()`,
    ),
  ],
  [
    "a modal dialog that places itself, with a backdrop",
    html(
      `<style>@layer base { dialog:modal { max-width: none; width: 3000px; margin: 30px 0 } } dialog::backdrop { background: linear-gradient(red, blue); opacity: 0.5 } body:has(dialog:modal) h1 { color: green }</style>`,
      `<dialog id="x">High water</dialog>`,
      `x.showModal()`,
    ),
  ],
  [
    "a modal dialog in a slot",
    html("", `<div><template shadowrootmode="open"><slot name="a"></slot></template><dialog slot="a" id="x">High water</dialog></div>`, `x.showModal()`),
  ],
  [
    "a modal dialog in a shadow root",
    html(
      "",
      `<div id="host"></div>`,
      `const root = host.attachShadow({ mode: "open" }); root.innerHTML = "<style>dialog:modal { color: red }</style><dialog>High water</dialog>"; root.querySelector("dialog").showModal()`,
    ),
  ],
  [
    "boxes scrolled away from the right and the bottom",
    html(
      `<style>.box { width: 200px; height: 60px; overflow: auto; margin: 10px } .wide { width: 600px } .wide b { display: inline-block; width: 100px }</style>`,
      `<div class="box" dir="rtl" id="x"><div class="wide"><b>one</b><b>two</b><b>three</b><b>four</b><b>five</b></div></div>
        <div class="box" style="display: flex; flex-direction: column-reverse" id="y"><p>one</p><p>two</p><p>three</p><p>four</p></div>`,
      `x.scrollLeft = -130; y.scrollTop = -60`,
    ),
  ],
  [
    "a <pre> and a <textarea> that start with a blank line",
    html("", `<pre>\n\n\none</pre><textarea rows="5">\n\n\ntwo</textarea>`, ""),
  ],
  ["a dialog that is open but not modal", html("", `<dialog id="x">High water</dialog>`, `x.show()`)],
];

const look = async (page: Page) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  return page.screenshot();
};

for (const [what, body] of pages) {
  test(`a saved page looks as the page did: ${what}`, async ({ browser }, testInfo) => {
    const routed = serving(browser, { [URL]: { contentType: "text/html", body } });
    const saved = await writeCapture(testInfo.outputPath("page"), await capture(URL, { browser: routed }));
    const context = await routed.newContext();
    const live = await context.newPage();
    await live.goto(URL);
    const opened = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
    await opened.goto(pathToFileURL(saved.archive).href);
    expect((await look(opened)).equals(await look(live))).toBe(true);
    expect(await opened.locator("script").count()).toBe(0);
    expect(await openFromDisk(browser, saved.archive)).toEqual([]);
    await context.close();
    await opened.context().close();
  });
}
