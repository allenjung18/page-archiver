import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import type { Chrome } from "../../packages/extension/src/chrome.ts";
import { resultKey } from "../../packages/extension/src/protocol.ts";
import { launchWithExtension } from "./extension.ts";

declare const chrome: Chrome & { action: { getBadgeText(p: { tabId?: number }): Promise<string> } };

test("a tab that changes its own address loses its old mark, and then shows the news of a closed tab", async () => {
  const origin = createServer((_, res) => res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Page</title>"));
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(origin.address() as { port: number }).port}/`;
  const ext = await launchWithExtension();
  try {
    const page = await ext.context.newPage();
    await page.goto(url);
    const tabId = await ext.tabId(page);
    const other = await ext.context.newPage();
    await other.goto(`${url}other`);
    const otherId = await ext.tabId(other);
    await ext.worker.evaluate(
      async ({ id, items }) => {
        await chrome.storage.session.set(items);
        await chrome.action.setBadgeText({ tabId: id, text: "✓" });
      },
      { id: tabId, items: { [resultKey(otherId, `${url}other`)]: { kind: "failed", url: `${url}other`, error: "boom", since: 1 } } },
    );
    const badge = () => ext.worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    await other.close();
    await expect.poll(() => ext.worker.evaluate(() => chrome.action.getBadgeText({})), "no popup asked").toBe("!");
    expect(await badge()).toBe("✓");
    await page.evaluate(() => history.pushState(null, "", "/next"));
    await expect.poll(badge).toBe("!");
  } finally {
    await ext.close();
    origin.close();
    origin.closeAllConnections();
  }
});
