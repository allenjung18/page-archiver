import type { Snapshot } from "@page-archiver/serializer";

export interface SaveMessage {
  type: "page-archiver:save";
  tabId: number;
  url: string;
  tags: string[];
  incognito?: boolean | undefined;
}

export function isSaveMessage(m: unknown): m is SaveMessage {
  const x = m as Partial<SaveMessage> | null;
  return !!x && x.type === "page-archiver:save" && typeof x.tabId === "number" && typeof x.url === "string" && Array.isArray(x.tags) && x.tags.every((t) => typeof t === "string");
}

export interface StatusMessage {
  type: "page-archiver:status";
  tabId: number;
  wait: boolean;
}

export function isStatusMessage(m: unknown): m is StatusMessage {
  const x = m as Partial<StatusMessage> | null;
  return !!x && x.type === "page-archiver:status" && typeof x.tabId === "number" && typeof x.wait === "boolean";
}

export interface Seen {
  url: string;
  since: number;
}

export interface SeenMessage {
  type: "page-archiver:seen";
  tabId: number;
  seen: Seen[];
}

export function isSeenMessage(m: unknown): m is SeenMessage {
  const x = m as Partial<SeenMessage> | null;
  return !!x && x.type === "page-archiver:seen" && typeof x.tabId === "number" && Array.isArray(x.seen);
}

export interface Doubt {
  text: string;
  look: string;
}

export type SaveResult =
  | { kind: "saved"; url: string; title: string; pageId: string; libraryUrl: string; warnings: string[]; lostTags?: string[] }
  | { kind: "downloaded"; url: string; title: string; filename: string; downloadId: number; reason: string; warnings: string[]; lostTags?: string[] }
  | { kind: "failed"; url: string; error: string; look?: string };

export type SaveRecord = (SaveResult | { kind: "saving"; url: string; doubt?: Doubt }) & { since: number; incognito?: boolean };

export interface Status {
  page: SaveRecord | null;
  others: Array<SaveResult & { since: number }>;
}

export interface FrameReport {
  snap: Snapshot;
  id: string | null;
  loaded: string[];
}

export interface MarkedFrame {
  id: string;
  src: string;
}

export interface ContentApi {
  mark(nonce: string): MarkedFrame[];
  frameId(nonce: string): string | null;
  snapshot(nonce: string): Promise<FrameReport>;
  unmark(nonce: string): void;
}

export function withoutLogin(url: string): string {
  if (!URL.canParse(url)) return url;
  const u = new URL(url);
  u.username = u.password = "";
  return u.href;
}

export function pageKey(url: string): string {
  if (!URL.canParse(url)) return url;
  const u = new URL(withoutLogin(url));
  if (!/^#[!/]/.test(u.hash)) u.hash = "";
  return u.href;
}

export const samePage = (a: string, b: string) => pageKey(a) === pageKey(b);

export const resultKey = (tabId: number, url: string) => `result:${tabId}:${pageKey(url)}`;

export const SERVER_KEY = "server";

const LEFT_ON_DISK = [/^the page is saved and in the list, but .* could not be erased \(/s, / was left after a save that was cut off and /];

export const leftOnDisk = (warnings: readonly string[]) => warnings.filter((w) => LEFT_ON_DISK.some((kind) => kind.test(w)));
