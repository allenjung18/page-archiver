import type { Chrome, MessageSender, Port, Tab } from "./chrome.ts";
import { isSaveMessage, isStatusMessage, resultKey, samePage, type SaveResult } from "./protocol.ts";
import { cutOff, putRecord, records, recover, showBadge, showFailure, statusOf, tabNow, type Shell } from "./records.ts";
import { saveTab, type Env } from "./save.ts";

declare const chrome: Chrome;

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
  doubt: string;
  port?: Port;
  done: Promise<SaveResult>;
}

type Running = Map<string, Job>;

const writeSaving = (c: Shell, job: Job) => putRecord(c, job.key, { kind: "saving", url: job.url, doubt: job.doubt, since: job.since });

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
  const doubt = (text: string) => {
    job.doubt = text;
    return writeSaving(c, job);
  };
  try {
    await showBadge(c, "saving", job.tab.id);
    await writeSaving(c, job);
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
  await putRecord(c, job.key, { ...withLostTags(result, job.tags, job.sent), since: job.since });
  const { id } = job.tab;
  if (result.kind === "failed") await showFailure(c, id);
  else {
    const [now, all] = [await tabNow(c, id), await records(c).catch(() => [])];
    const unseen = all.some((r) => r.tabId === id && r.record.kind === "failed");
    const busy = [...running.values()].some((other) => other.tab.id === id);
    if (!unseen && !busy) await showBadge(c, samePage(now?.url ?? "", job.url) ? result.kind : "none", id);
  }
  job.port?.disconnect();
}

function start(c: Shell, env: Env, running: Running, key: string, tab: Job["tab"], tags: readonly string[]): Job {
  const job: Job = { key, tab, url: tab.url ?? "", since: Date.now(), tags: [...tags], sent: [], doubt: "", done: Promise.resolve(null as never) };
  running.set(key, job);
  job.done = attempt(c, env, job).then(async (result) => {
    await finish(c, running, job, result);
    return result;
  });
  return job;
}

async function join(c: Shell, job: Job, tags: readonly string[]): Promise<void> {
  job.tags.push(...tags.filter((t) => !job.tags.includes(t)));
  job.since = Date.now();
  await writeSaving(c, job);
}

export function install(c: Chrome, env: Env): (tabId: number, tags: readonly string[]) => Promise<SaveResult> {
  const running: Running = new Map();
  const ending = new Set<Job>();
  const ready = recover(c).catch(() => undefined);

  const save = async (tabId: number, tags: readonly string[]): Promise<SaveResult> => {
    await ready;
    const tab = { ...(await c.tabs.get(tabId)), id: tabId };
    const key = resultKey(tabId, tab.url ?? "");
    let job = running.get(key);
    if (job) await join(c, job, tags);
    else {
      const started = (job = start(c, env, running, key, tab, tags));
      ending.add(started);
      void started.done.finally(() => ending.delete(started));
    }
    return withLostTags(await job.done, tags, job.sent);
  };

  const status = async (tabId: number, wait: boolean) => {
    await ready;
    const key = resultKey(tabId, (await tabNow(c, tabId))?.url ?? "");
    if (wait) await Promise.all([...ending].filter((job) => job.key === key).map((job) => job.done));
    return statusOf(c, tabId);
  };

  c.runtime.onInstalled.addListener(() => {
    c.contextMenus.removeAll(() => {
      c.contextMenus.create({ id: MENU_ID, title: "Save page to archive", contexts: ["page"] });
    });
  });

  c.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
    void save(tab.id, []).catch(() => showBadge(c, "failed"));
  });

  c.runtime.onConnect.addListener((port) => {
    const job = running.get(port.name);
    if (job) job.port = port;
    else port.disconnect();
  });

  c.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!fromOwnPage(c, sender)) return undefined;
    if (isSaveMessage(message)) save(message.tabId, message.tags).then(sendResponse, (err: Error) => sendResponse({ kind: "failed", url: "", error: err.message }));
    else if (isStatusMessage(message)) status(message.tabId, message.wait).then(sendResponse, () => sendResponse({ page: null, others: [] }));
    else return undefined;
    return true;
  });

  return save;
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) {
  install(chrome, { tabs: chrome.tabs, scripting: chrome.scripting, storage: chrome.storage, downloads: chrome.downloads, fetch: (i, init) => fetch(i, init) });
}
