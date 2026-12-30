import type { Chrome } from "./chrome.ts";
import { resultKey, type SaveRecord, type SaveResult, type Status } from "./protocol.ts";

export type Shell = Pick<Chrome, "runtime" | "action" | "storage" | "tabs">;

type Badge = SaveResult["kind"] | "saving" | "none";

const BADGE: Record<Badge, { text: string; color?: string }> = {
  saving: { text: "…" },
  saved: { text: "✓", color: "#2f7d32" },
  downloaded: { text: "↓", color: "#8a6d00" },
  failed: { text: "!", color: "#b3261e" },
  none: { text: "" },
};

export async function showBadge(c: Shell, kind: Badge, tabId?: number): Promise<void> {
  const { text, color } = BADGE[kind];
  const where = tabId === undefined ? {} : { tabId };
  if (color) await c.action.setBadgeBackgroundColor({ ...where, color }).catch(() => undefined);
  await c.action.setBadgeText({ ...where, text }).catch(() => undefined);
}

export const tabNow = (c: Shell, tabId: number) => c.tabs.get(tabId).catch(() => null);

export async function showFailure(c: Shell, tabId: number): Promise<void> {
  await showBadge(c, "failed", (await tabNow(c, tabId)) ? tabId : undefined);
}

export function putRecord(c: Shell, key: string, record: SaveRecord): Promise<void> {
  return c.storage.session.set({ [key]: record }).catch(() => undefined);
}

export async function records(c: Shell): Promise<Array<{ key: string; tabId: number; record: SaveRecord }>> {
  const all = Object.entries(await c.storage.session.get(null));
  return all.flatMap(([key, record]) => {
    const tabId = /^result:(\d+):/.exec(key)?.[1];
    return tabId ? [{ key, tabId: Number(tabId), record: record as SaveRecord }] : [];
  });
}

export function cutOff(url: string, why: string, doubt: string): SaveResult {
  return doubt ? { kind: "failed", url, error: `${why}; ${doubt}`, unsure: true } : { kind: "failed", url, error: why };
}

export async function recover(c: Shell): Promise<void> {
  for (const { key, tabId, record } of await records(c)) {
    if (record.kind !== "saving") continue;
    await putRecord(c, key, { ...cutOff(record.url, "Chrome stopped the extension during the save", record.doubt), since: record.since });
    await showFailure(c, tabId);
  }
}

export async function statusOf(c: Shell, tabId: number): Promise<Status> {
  const own = resultKey(tabId, (await tabNow(c, tabId))?.url ?? "");
  const status: Status = { page: null, others: [] };
  let told = false;
  for (const { key, tabId: id, record } of await records(c)) {
    if (key === own) status.page = record;
    else if (record.kind === "failed") {
      const gone = id !== tabId && !(await tabNow(c, id));
      if (id !== tabId && !gone) continue;
      status.others.push(record);
      await c.storage.session.remove(key);
      if (gone) await showBadge(c, "none");
      else told = true;
    }
  }
  if (told) await showBadge(c, status.page?.kind ?? "none", tabId);
  return status;
}
