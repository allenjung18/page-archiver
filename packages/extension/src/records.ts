import type { Chrome } from "./chrome.ts";
import { leftOnDisk, resultKey, samePage, type Doubt, type SaveRecord, type SaveResult, type Seen, type Status } from "./protocol.ts";

export type Shell = Pick<Chrome, "runtime" | "action" | "storage" | "tabs">;

type Badge = SaveResult["kind"] | "saving" | "news" | "none";
type Settled = SaveResult & { since: number };

interface Entry {
  key: string;
  tabId: number;
  record: SaveRecord;
  seen: boolean;
}

interface News {
  tabId: number;
  record: Settled;
}

const BADGE: Record<Badge, { text: string; color?: string }> = {
  saving: { text: "…", color: "#5f6368" },
  saved: { text: "✓", color: "#2f7d32" },
  downloaded: { text: "↓", color: "#8a6d00" },
  failed: { text: "!", color: "#b3261e" },
  news: { text: "•", color: "#8a6d00" },
  none: { text: "" },
};

async function showBadge(c: Shell, kind: Badge, tabId?: number, marked = false, hidden = false): Promise<void> {
  const inherit = tabId !== undefined && kind === "none" && !hidden;
  const { text } = BADGE[kind];
  const { color } = BADGE[inherit && marked ? "failed" : kind];
  const where = tabId === undefined ? {} : { tabId };
  if (color) await c.action.setBadgeBackgroundColor({ ...where, color }).catch(() => undefined);
  await c.action.setBadgeText(inherit ? where : { ...where, text }).catch(() => undefined);
}

export const tabNow = (c: Shell, tabId: number) => c.tabs.get(tabId).catch(() => null);

export function putRecord(c: Shell, key: string, record: SaveRecord): Promise<void> {
  return c.storage.session.set({ [key]: record });
}

const seenKey = (key: string) => `seen:${key}`;

async function records(c: Shell): Promise<Entry[]> {
  const all = await c.storage.session.get(null);
  return Object.entries(all).flatMap(([key, value]) => {
    const tabId = /^result:(\d+):/.exec(key)?.[1];
    const record = value as SaveRecord;
    return tabId ? [{ key, tabId: Number(tabId), record, seen: Number(all[seenKey(key)] ?? 0) >= record.since }] : [];
  });
}

function newsOf({ tabId, record, seen }: Entry): News[] {
  if (seen || record.kind === "saving" || (record.kind === "saved" && !record.lostTags && !leftOnDisk(record.warnings).length)) return [];
  return [{ tabId, record }];
}

async function closedNews(c: Shell, all: readonly Entry[], incognito: boolean): Promise<News[]> {
  const found = await Promise.all(all.map(async (e) => ((e.record.incognito ?? false) === incognito && !(await tabNow(c, e.tabId)) ? newsOf(e) : [])));
  return found.flat();
}

function worst(news: readonly News[]): Badge | undefined {
  if (news.some((n) => n.record.kind === "failed")) return "failed";
  return news.length ? "news" : undefined;
}

async function drawBadge(c: Shell, tabId: number, greyed: boolean): Promise<void> {
  const tab = await tabNow(c, tabId);
  const all = await records(c);
  if (!tab) return showBadge(c, worst(await closedNews(c, all, false)) ?? "none");
  const own = resultKey(tabId, tab.url ?? "");
  const here = all.filter((e) => e.tabId === tabId);
  if (here.some((e) => e.record.kind === "saving")) return showBadge(c, "saving", tabId);
  const others = worst(here.filter((e) => e.key !== own).flatMap(newsOf));
  const page = here.find((e) => e.key === own)?.record.kind;
  await showBadge(c, others === "failed" ? others : (page ?? others ?? "none"), tabId, greyed || here.length > 0, tab.incognito);
}

let drawn: Promise<void> = Promise.resolve();

export function refreshBadge(c: Shell, tabId: number, greyed = false): Promise<void> {
  drawn = drawn.then(() => drawBadge(c, tabId, greyed)).catch(() => undefined);
  return drawn;
}

export function cutOff(url: string, why: string, doubt?: Doubt): SaveResult {
  return doubt ? { kind: "failed", url, error: `${why}; ${doubt.text}`, look: doubt.look } : { kind: "failed", url, error: why };
}

export async function recover(c: Shell): Promise<void> {
  const all = await records(c);
  for (const { key, record } of all) {
    if (record.kind !== "saving") continue;
    const { url, doubt, ...rest } = record;
    await putRecord(c, key, { ...rest, ...cutOff(url, "Chrome stopped the extension during the save", doubt) });
  }
  const open = await c.tabs.query({}).catch(() => []);
  const hidden = open.flatMap((tab) => (tab.incognito && tab.id !== undefined ? [tab.id] : []));
  for (const tabId of new Set([...all.map((e) => e.tabId), ...hidden])) await refreshBadge(c, tabId);
}

export async function prune(c: Shell): Promise<void> {
  for (const e of await records(c)) {
    if (e.record.kind === "saving" || newsOf(e).length) continue;
    const tab = await tabNow(c, e.tabId);
    if (!tab || e.key !== resultKey(e.tabId, tab.url ?? "")) await c.storage.session.remove([e.key, seenKey(e.key)]);
  }
}

export async function statusOf(c: Shell, tabId: number, key: string): Promise<Status> {
  const all = await records(c);
  const rest = all.filter((e) => e.key !== key);
  const incognito = (await tabNow(c, tabId))?.incognito ?? false;
  const news = [...rest.filter((e) => e.tabId === tabId).flatMap(newsOf), ...(await closedNews(c, rest.filter((e) => e.tabId !== tabId), incognito))];
  return { page: all.find((e) => e.key === key)?.record ?? null, others: news.map((n) => n.record) };
}

export async function markSeen(c: Shell, tabId: number, seen: readonly Seen[]): Promise<void> {
  const told = new Set([tabId]);
  const incognito = (await tabNow(c, tabId))?.incognito ?? false;
  for (const { key, tabId: id, record } of await records(c)) {
    if (record.kind === "saving" || !seen.some((s) => samePage(s.url, record.url) && record.since <= s.since)) continue;
    if (id !== tabId && ((record.incognito ?? false) !== incognito || (await tabNow(c, id)))) continue;
    await c.storage.session.set({ [seenKey(key)]: record.since });
    told.add(id);
  }
  for (const id of told) await refreshBadge(c, id);
}
