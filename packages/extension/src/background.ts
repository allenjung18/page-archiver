import { listedUrl } from "@page-archiver/core/portable";
import type { Browser, Chrome, MessageSender, Port, Tab } from "./chrome.ts";
import { isSaveMessage, isSeenMessage, isStatusMessage, resultKey, samePage, withoutLogin, type Doubt, type SaveResult } from "./protocol.ts";
import { cutOff, markSeen, prune, putRecord, recover, refreshBadge, statusOf, tabNow, type Shell } from "./records.ts";
import { saveTab, type Env } from "./save.ts";

declare const chrome: Browser;

export const MENU_ID = "page-archiver-save";

export const SAVE_TIMEOUT_MS = 5 * 60_000;
export const KEEP_ALIVE_MS = 20_000;

export function fromOwnPage(c: Pick<Chrome, "runtime">, sender: MessageSender): boolean {
  return sender.id === c.runtime.id && (sender.url ?? "").startsWith(`chrome-extension://${c.runtime.id}/`);
}

interface Job {
  key: string;
  tab: Tab & { id: number };
  url: string;
  since: number;
  tags: string[];
  sent: string[];
  doubt?: Doubt;
  port?: Port;
  done: Promise<SaveResult>;
}

type Running = Map<string, Job>;

const stampOf = (job: Job) => ({ since: job.since, ...(job.tab.incognito ? { incognito: true } : {}) });

const writeSaving = (c: Shell, job: Job) => putRecord(c, job.key, { kind: "saving", url: job.url, ...(job.doubt ? { doubt: job.doubt } : {}), ...stampOf(job) });

function withLostTags(result: SaveResult, wanted: readonly string[], sent: readonly string[]): SaveResult {
  if (result.kind === "failed") return result;
  const lostTags = wanted.filter((t) => result.kind === "downloaded" || !sent.includes(t));
  return lostTags.length ? { ...result, lostTags } : result;
}

function wakeWhenStopped(env: Env, job: Job): void {
  const watch = (name: string) => {
    const { runtime } = (globalThis as unknown as { chrome: Chrome }).chrome;
    runtime.connect({ name }).onDisconnect.addListener(() => void runtime.sendMessage({ type: "page-archiver:wake" }).catch(() => undefined));
  };
  void env.scripting.executeScript({ target: { tabId: job.tab.id }, func: watch, args: [job.key] }).catch(() => undefined);
}

async function attempt(c: Shell, env: Env, job: Job): Promise<SaveResult> {
  const abort = new AbortController();
  const beat = setInterval(() => void c.runtime.getPlatformInfo().catch(() => undefined), KEEP_ALIVE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<SaveResult>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(cutOff(job.url, `the save did not finish in ${SAVE_TIMEOUT_MS / 60_000} minutes`, job.doubt));
    }, SAVE_TIMEOUT_MS);
  });
  const doubt = (now: Doubt) => {
    job.doubt = now;
    return writeSaving(c, job);
  };
  try {
    await prune(c).catch(() => undefined);
    await writeSaving(c, job);
    await refreshBadge(c, job.tab.id);
    wakeWhenStopped(env, job);
    return await Promise.race([saveTab({ ...env, signal: abort.signal, doubt }, job.tab, () => (job.sent = [...job.tags])), timedOut]);
  } catch (err) {
    return cutOff(job.url, (err as Error).message, job.doubt);
  } finally {
    clearInterval(beat);
    clearTimeout(timer);
  }
}

async function finish(c: Shell, running: Running, job: Job, result: SaveResult): Promise<void> {
  running.delete(job.key);
  let unrecorded = false;
  await putRecord(c, job.key, { ...withLostTags(result, job.tags, job.sent), ...stampOf(job) }).catch(() => {
    unrecorded = true;
    return c.storage.session.remove(job.key).catch(() => undefined);
  });
  await refreshBadge(c, job.tab.id, unrecorded);
  job.port?.disconnect();
}

function start(c: Shell, env: Env, running: Running, key: string, tab: Job["tab"], tags: readonly string[]): Job {
  const job: Job = { key, tab, url: withoutLogin(tab.url ?? ""), since: Date.now(), tags: [...tags], sent: [], done: Promise.resolve(null as never) };
  running.set(key, job);
  job.done = attempt(c, env, job).then(async (ended) => {
    const result = { ...ended, url: job.url };
    await finish(c, running, job, result);
    return result;
  });
  return job;
}

async function join(c: Shell, job: Job, tags: readonly string[]): Promise<void> {
  job.tags.push(...tags.filter((t) => !job.tags.includes(t)));
  job.since = Date.now();
  await writeSaving(c, job).catch(() => undefined);
}

async function refuse(c: Shell, tabId: number, url: string, error: string, incognito: boolean): Promise<SaveResult> {
  const result: SaveResult = { kind: "failed", url: withoutLogin(url), error };
  await putRecord(c, resultKey(tabId, url), { ...result, since: Date.now(), ...(incognito ? { incognito } : {}) }).catch(() => undefined);
  await refreshBadge(c, tabId);
  return result;
}

export function install(c: Browser, env: Env): (tabId: number, url: string, tags: readonly string[], incognito?: boolean) => Promise<SaveResult> {
  const running: Running = new Map();
  const ending = new Set<Job>();
  const ready = recover(c).catch(() => undefined);

  const save = async (tabId: number, url: string, tags: readonly string[], incognito = false): Promise<SaveResult> => {
    await ready;
    const tab = await tabNow(c, tabId);
    const key = resultKey(tabId, url);
    let job = running.get(key);
    if (job) await join(c, job, tags);
    else if (!tab) return refuse(c, tabId, url, "the tab was closed before the page was read", incognito);
    else if (!samePage(tab.url ?? "", url)) return refuse(c, tabId, url, `the tab moved on to ${listedUrl(withoutLogin(tab.url ?? ""))} before the page was read; reopen this popup to save that page`, incognito);
    else {
      const started = (job = start(c, env, running, key, { ...tab, id: tabId }, tags));
      ending.add(started);
      void started.done.finally(() => ending.delete(started));
    }
    return withLostTags(await job.done, tags, job.sent);
  };

  const status = async (tabId: number, wait: boolean) => {
    await ready;
    const key = resultKey(tabId, (await tabNow(c, tabId))?.url ?? "");
    if (wait) await Promise.all([...ending].filter((job) => job.key === key).map((job) => job.done));
    return statusOf(c, tabId, key);
  };

  c.runtime.onInstalled.addListener(() => {
    void c.storage.local.remove("token").catch(() => undefined);
    c.contextMenus.removeAll(() => {
      c.contextMenus.create({ id: MENU_ID, title: "Save page to archive", contexts: ["page"] });
    });
  });

  c.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === MENU_ID && tab?.id !== undefined) void save(tab.id, tab.url ?? "", [], tab.incognito);
  });

  const redraw = (tabId: number) => void ready.then(() => refreshBadge(c, tabId));
  c.tabs.onCreated.addListener(({ id, incognito }) => {
    if (incognito && id !== undefined) redraw(id);
  });
  c.tabs.onRemoved.addListener(redraw);
  c.tabs.onUpdated.addListener((tabId, { url, status }, tab) => {
    if (url || (status && tab?.incognito)) redraw(tabId);
  });

  c.runtime.onConnect.addListener((port) => {
    const job = running.get(port.name);
    if (job) job.port = port;
    else port.disconnect();
  });

  c.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!fromOwnPage(c, sender)) return undefined;
    if (isSaveMessage(message)) void save(message.tabId, message.url, message.tags, message.incognito).then(sendResponse);
    else if (isStatusMessage(message)) status(message.tabId, message.wait).then(sendResponse, () => sendResponse({ page: null, others: [] }));
    else {
      if (isSeenMessage(message)) void ready.then(() => markSeen(c, message.tabId, message.seen)).catch(() => undefined);
      return undefined;
    }
    return true;
  });

  return save;
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) {
  install(chrome, { tabs: chrome.tabs, scripting: chrome.scripting, storage: chrome.storage, downloads: chrome.downloads, fetch: (i, init) => fetch(i, init) });
}
