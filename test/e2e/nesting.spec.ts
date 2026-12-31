import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { capture } from "@page-archiver/core";

const ARTICLE = "Plain words of an article, in a row. ".repeat(40);
let levels: number;
let hidden: string;
const server = createServer((_, res) => {
  res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Deep</title><article><p>${ARTICLE}</p></article><div id="deep"${hidden}></div><script>
    let at = document.querySelector("#deep");
    for (let i = 0; i < ${levels}; i++) at = at.appendChild(document.createElement("div"));
    at.textContent = "the bottom";
  </script>`);
});

test.beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const save = (browser: NonNullable<Parameters<typeof capture>[1]>["browser"]) => capture(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { browser, extras: { reader: true } });

for (const [name, depth, attribute, copy] of [
  ["a page that a script nests deeper than a browser reads is saved without a reader copy, with a warning", 1000, "", false],
  ["a hidden part that a script nests deeper than a browser reads costs the page its reader copy only", 1900, " hidden", false],
  ["a page nested less deep keeps its reader copy", 400, "", true],
] as const) {
  test(name, async ({ browser }) => {
    levels = depth;
    hidden = attribute;
    const { html, reader, warnings } = await save(browser);
    expect(html).toContain("the bottom");
    expect(reader !== undefined).toBe(copy);
    expect(warnings).toEqual(copy ? [] : ["no reader copy: the page has more than 513 elements one inside the other"]);
  });
}

test("a page nested too deep to be written is refused with a plain error", async ({ browser }) => {
  levels = 8000;
  hidden = " hidden";
  await expect(save(browser)).rejects.toThrow("the page holds more than 2000 elements one inside the other: it is not saved");
});
