import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page, type Worker } from "@playwright/test";
import type { Chrome } from "../../packages/extension/src/chrome.ts";
import { VIEWPORT } from "./env.ts";

export interface DownloadItem {
  id: number;
  state: "in_progress" | "interrupted" | "complete";
  filename: string;
  error?: string;
}
declare const chrome: Chrome & { downloads: { search(q: { id?: number }): Promise<DownloadItem[]> } };

export const EXTENSION_DIR = fileURLToPath(new URL("../../packages/extension/dist/unpacked/", import.meta.url));

export interface ExtensionBrowser {
  context: BrowserContext;
  worker: Worker;
  extensionId: string;
  downloads: string;
  tabId(page: Page): Promise<number>;
  openPopup(tabId: number): Promise<Page>;
  setServer(url: string): Promise<void>;
  downloaded(downloadId: number): Promise<string>;
  close(): Promise<void>;
}

export async function launchWithExtension(): Promise<ExtensionBrowser> {
  const root = mkdtempSync(join(tmpdir(), "pa-extension-"));
  const profile = join(root, "profile");
  const downloads = join(root, "downloads");
  mkdirSync(join(profile, "Default"), { recursive: true });
  mkdirSync(downloads, { recursive: true });
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true }, savefile: { default_directory: downloads } }),
  );
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      acceptDownloads: true,
      downloadsPath: downloads,
      args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;
    const ctx = context;
    return {
      context: ctx,
      worker,
      extensionId,
      downloads,
      async tabId(page) {
        const url = page.url();
        const id = await worker.evaluate(async (u) => {
          const tabs = await chrome.tabs.query({});
          return tabs.find((t) => t.url === u)?.id ?? null;
        }, url);
        if (id === null) throw new Error(`no tab for ${url}`);
        return id;
      },
      async openPopup(tabId) {
        const popup = await ctx.newPage();
        await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
        return popup;
      },
      async setServer(url) {
        await worker.evaluate((u) => chrome.storage.local.set({ server: u }), url);
      },
      async downloaded(downloadId) {
        for (let i = 0; i < 200; i++) {
          const [item] = await worker.evaluate((id) => chrome.downloads.search({ id }), downloadId);
          if (item?.state === "complete") return item.filename;
          if (item?.state === "interrupted") throw new Error(`download ${downloadId} failed: ${item.error}`);
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`download ${downloadId} did not finish in 20 s`);
      },
      async close() {
        await ctx.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await context?.close();
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}
