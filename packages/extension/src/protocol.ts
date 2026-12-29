import type { Snapshot } from "@page-archiver/serializer";

export interface SaveMessage {
  type: "page-archiver:save";
  tabId: number;
  tags: string[];
}

export function isSaveMessage(m: unknown): m is SaveMessage {
  const x = m as Partial<SaveMessage> | null;
  return !!x && x.type === "page-archiver:save" && typeof x.tabId === "number" && Array.isArray(x.tags) && x.tags.every((t) => typeof t === "string");
}

export type SaveResult =
  | { kind: "saved"; url: string; title: string; pageId: string; libraryUrl: string; warnings: string[] }
  | { kind: "downloaded"; url: string; title: string; filename: string; downloadId: number; reason: string; warnings: string[] }
  | { kind: "failed"; url: string; error: string };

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
  unmark(): void;
}

export const resultKey = (tabId: number) => `result:${tabId}`;

export const SERVER_KEY = "server";
export const TOKEN_KEY = "token";
