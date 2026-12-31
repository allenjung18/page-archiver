import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser } from "@playwright/test";
import { capture, parseMhtml, type Archive } from "@page-archiver/core";
import { serializerBundle } from "../../packages/core/src/capture.ts";
import { STALLED, UNCLEARED, withSecretsCleared } from "../../packages/core/src/extras/shot.ts";

const mhtmlText = (mhtml: string) => parseMhtml(mhtml).parts.map((part) => part.body.toString("utf8")).join("\n");

async function captureHtml(browser: Browser, html: string, extras: { reader?: true; png?: true; pdf?: true } = {}): Promise<{ html: string; text: string | undefined; reader: Archive["reader"]; warnings: string[] }> {
  const server = createServer((_req, res) => void res.writeHead(200, { "content-type": "text/html" }).end(html));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const { html: archive, mhtml, reader, warnings } = await capture(url, { browser, extras: { reader: false, mhtml: true, png: false, pdf: false, ...extras } });
    return { html: archive, text: mhtml && mhtmlText(mhtml), reader, warnings };
  } finally {
    server.close();
  }
}

test("neither the archive nor the MHTML copy holds a value of a secret field", async ({ browser }) => {
  const { html, text, warnings } = await captureHtml(
    browser,
    `<p>Settings</p><img name="querySelectorAll"><textarea id="holder">kept-holder</textarea><x-field type="password" value="gone-custom"></x-field><input name="city" value="kept-city"><textarea name="notes">kept-notes</textarea>
    <input name="pin" value="gone-pin"><input id="number" value="4111 1111 1111 1111"><input id="shortened" value="4111-1111-1111-1111">
    <input id="mirrored" type="password"><textarea id="area" name="passcode">gone-markup</textarea>
    <textarea name="cvc" value="gone-attribute"></textarea><select name="pin" value="gone-list"><option>1</option></select><input type="file" value="gone-file"><form><input name="getAttribute"></form>
    <iframe srcdoc='<p>kept-frame</p><input name="pin" value="gone-frame"><textarea name="pin" value="gone-frame-area"></textarea><select name="pin" value="gone-frame-list"></select>'></iframe><div id="host"></div>
    <script>
      holder.append(document.createElement("span"));
      mirrored.value = "gone-typed"; mirrored.setAttribute("value", mirrored.value);
      area.value = "gone-area"; area.textContent = area.value;
      shortened.value = "ends in 1111";
      host.attachShadow({ mode: "open" }).innerHTML = '<p>kept-shadow</p><input name="pin" value="gone-shadow"><textarea name="pin" value="gone-shadow-area"></textarea><select name="pin" value="gone-shadow-list"></select>';
    </script>`,
  );
  expect(warnings).toEqual([]);
  for (const [copy, content] of [["archive", html], ["MHTML", text]] as const) {
    for (const kept of ["kept-city", "kept-holder", "kept-notes", "kept-frame", "kept-shadow"]) expect.soft(content, copy).toContain(kept);
    expect.soft(content?.match(/gone-[\w-]*|4111/g) ?? [], copy).toEqual([]);
  }
});

test("the choice a customizable select shows is in no copy when the select is secret, and is kept when it is not", async ({ browser }) => {
  const list = (name: string, choice: string) => `<select name="${name}"><button><selectedcontent></selectedcontent></button><option>first</option><option><b>${choice}</b></option></select>`;
  const { html, text, reader, warnings } = await captureHtml(
    browser,
    `<article><h1>Settings</h1>${"<p>A long line of words, with commas, that the reader copy keeps.</p>".repeat(20)}<p>${list("pin", "gone")}${list("city", "kept")}</p></article>
    <iframe srcdoc='${list("pin", "gone")}<script>document.querySelector("select").selectedIndex = 1</script>'></iframe><div id="host"></div>
    <script>
      host.attachShadow({ mode: "open" }).innerHTML = '${list("pin", "gone")}';
      for (const root of [document, host.shadowRoot]) for (const list of root.querySelectorAll("select")) list.selectedIndex = 1;
    </script>`,
    { reader: true },
  );
  expect(warnings).toEqual([]);
  expect(Array.from(text!.matchAll(/<selectedcontent>(.*?)<\/selectedcontent>/g), (m) => m[1]).sort()).toEqual(["", "", "", "<b>kept</b>"]);
  expect(Array.from(html.matchAll(/>(\w*)<option>first/g), (m) => m[1]).sort()).toEqual(["", "", "", "kept"]);
  expect(reader!.html).toContain("A long line of words");
  expect(JSON.stringify(reader)).not.toContain("gone");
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
    { png: true, pdf: true },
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

test("a page that shows a server page in an <object> gets no MHTML copy, since that would keep the write token", async ({ browser }) => {
  const token = "c0ffee00".repeat(6);
  const served = (content: string) => `<!doctype html><title>S</title><meta name="pa-token" content="${content}"><p>Kelp</p>`;
  const page = (path: string) => `<!doctype html><title>T</title><p>Kelp</p><object data="${path}" width="90" height="90"></object>`;
  const answers: Record<string, string> = { "/server": page("/token"), "/token": served(token), "/other": page("/word"), "/word": served("abc123") };
  const server = createServer((req, res) => void res.writeHead(200, { "content-type": "text/html" }).end(answers[req.url!] ?? ""));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const save = (path: string) => capture(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { browser, extras: { reader: false, mhtml: true, png: false, pdf: false } });
    const [refused, other] = [await save("/server"), await save("/other")];
    expect(refused.mhtml).toBeUndefined();
    expect(refused.html).not.toContain(token);
    expect(refused.warnings).toContain("no MHTML copy: it would hold a page of the page-archiver server, which carries the write token");
    expect(mhtmlText(other.mhtml!)).toContain("abc123");
  } finally {
    server.close();
  }
});
