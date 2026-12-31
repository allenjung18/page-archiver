import { vi } from "vitest";
import { install } from "./background.ts";
import type { Browser } from "./chrome.ts";
import type { SaveResult, Seen, Status } from "./protocol.ts";
import { saveTab, type Env } from "./save.ts";
import { memoryStore } from "./testing.ts";

export const ONE = "https://t.test/one";
export const TWO = "https://t.test/two";
export const POPUP = { id: "extid", url: "chrome-extension://extid/popup.html?tab=3" };

export const saved = (url: string): SaveResult => ({ kind: "saved", url, title: "T", pageId: "p", libraryUrl: "http://127.0.0.1:47320/", warnings: [] });

export const settle = () => vi.advanceTimersByTimeAsync(0);

export function fakeChrome(tabs: Record<number, string>, session = memoryStore(), privateTabs: number[] = []) {
  const listeners: Record<string, Array<(...a: never[]) => unknown>> = {};
  const on = (name: string) => ({ addListener: (f: (...a: never[]) => unknown) => (listeners[name] ??= []).push(f) });
  const menus: unknown[] = [];
  const badges = new Map<number | undefined, string>();
  const colors = new Map<number | undefined, string>();
  const c = {
    runtime: { id: "extid", onInstalled: on("installed"), onMessage: on("message"), onConnect: on("connect"), getPlatformInfo: vi.fn(async () => ({})) },
    contextMenus: { create: (p: unknown) => menus.push(p), removeAll: (cb: () => void) => cb(), onClicked: on("clicked") },
    action: { setBadgeText: async (p: { tabId?: number; text?: string }) => void (p.text === undefined ? badges.delete(p.tabId) : badges.set(p.tabId, p.text)), setBadgeBackgroundColor: async (p: { tabId?: number; color: string }) => void colors.set(p.tabId, p.color) },
    storage: { local: memoryStore(), session },
    tabs: {
      onCreated: on("created"),
      onRemoved: on("removed"),
      onUpdated: on("updated"),
      query: async () => Object.keys(tabs).map((id) => ({ id: Number(id), ...(privateTabs.includes(Number(id)) ? { incognito: true } : {}) })),
      get: async (id: number) => {
        if (!tabs[id]) throw new Error(`No tab with id: ${id}.`);
        return { id, url: tabs[id], ...(privateTabs.includes(id) ? { incognito: true } : {}) };
      },
    },
    scripting: { executeScript: vi.fn(async () => []) },
  } as unknown as Browser;
  const fire = (name: string, ...args: unknown[]) => (listeners[name] ?? []).map((f) => (f as (...a: unknown[]) => unknown)(...args));
  const ask = <T>(message: unknown) => new Promise<T>((resolve) => void fire("message", message, POPUP, resolve));
  const status = (tabId: number, wait = false) => ask<Status>({ type: "page-archiver:status", tabId, wait });
  const see = async (tabId: number, seen: Seen[]) => {
    fire("message", { type: "page-archiver:seen", tabId, seen }, POPUP, () => undefined);
    await settle();
  };
  const saveUrl = install(c, c as unknown as Env);
  return { c, fire, ask, status, see, menus, badges, colors, session, tabs, saveUrl, save: (tabId: number, tags: string[] = []) => saveUrl(tabId, tabs[tabId]!, tags) };
}

export function held() {
  const calls: Array<{ env: Env; tags: () => string[]; end: (r: SaveResult) => void }> = [];
  vi.mocked(saveTab).mockImplementation((env, _tab, tags) => new Promise((end) => calls.push({ env, tags, end })));
  return calls;
}
