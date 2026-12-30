import type { Frame } from "playwright";
import { FRAME_DEADLINE_MS, inTime, SNAPSHOT_DEADLINE_MS, whileAnswering } from "./answers.ts";

export const MB = 1024 * 1024;
export const DEFAULT_RESOURCE_CAP = 25 * MB;
export const DEFAULT_TOTAL_CAP = 200 * MB;

export interface ResponseLike {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
  frame?(): Frame;
  request(): { redirectedFrom(): { url(): string; redirectedFrom(): unknown } | null };
}

export interface ResponseSource {
  on(event: "response", fn: (r: ResponseLike) => void): unknown;
  on(event: "requestfailed", fn: (r: object) => void): unknown;
  off(event: "response", fn: (r: ResponseLike) => void): unknown;
  off(event: "requestfailed", fn: (r: object) => void): unknown;
}

export type Lookup =
  | { kind: "hit"; url: string; status: number; mime: string; bytes: Buffer }
  | { kind: "miss"; url: string }
  | { kind: "unusable"; url: string; reason: string; refetch: boolean };

interface Entry {
  status: number;
  mime: string;
  length: number | null;
  response: ResponseLike;
}

export interface RecorderOptions {
  resourceCap?: number | undefined;
  totalCap?: number | undefined;
}

export interface Recorder {
  get(url: string): Promise<Lookup>;
  urls(): string[];
  has(url: string): boolean;
  saw(url: string): boolean;
  bytesRead(): number;
  stop(): void;
}

export function resourceKey(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

export function createRecorder(page: ResponseSource, opts: RecorderOptions = {}): Recorder {
  const resourceCap = opts.resourceCap ?? DEFAULT_RESOURCE_CAP;
  const totalCap = opts.totalCap ?? DEFAULT_TOTAL_CAP;
  const entries = new Map<string, Entry>();
  const aliases = new Map<string, string>();
  const failed = new WeakSet<object>();
  let total = 0;

  const onResponse = (response: ResponseLike) => {
    const url = response.url();
    if (!/^https?:/i.test(url)) return;
    const status = response.status();
    if (status >= 300 && status < 400) return;
    const headers = response.headers();
    const lengthHeader = headers["content-length"];
    const length = lengthHeader !== undefined && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
    const key = resourceKey(url);
    const previous = entries.get(key);
    if (previous && ok(previous.status) && !ok(status)) return;
    entries.set(key, { status, mime: headers["content-type"] ?? "", length, response });
    for (let r = response.request().redirectedFrom(); r; r = r.redirectedFrom() as typeof r) {
      aliases.set(resourceKey(r.url()), key);
    }
  };
  const onFailed = (request: object) => void failed.add(request);
  const brokeOff = (entry: Entry) => failed.has(entry.response.request());
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);

  return {
    async get(url) {
      let key = resourceKey(url);
      key = aliases.get(key) ?? key;
      const entry = entries.get(key);
      if (!entry) return { kind: "miss", url };
      if (!ok(entry.status)) return { kind: "unusable", url, reason: `HTTP ${entry.status}`, refetch: false };
      if (entry.length !== null && entry.length > resourceCap) {
        return { kind: "unusable", url, reason: overResourceCap(resourceCap, entry.length), refetch: false };
      }
      const cut: Lookup = { kind: "unusable", url, reason: "body unavailable: the response broke off", refetch: true };
      if (brokeOff(entry)) return cut;
      let bytes: Buffer;
      try {
        bytes = await inTime(bodyOf(entry.response), SNAPSHOT_DEADLINE_MS);
      } catch (err) {
        return { kind: "unusable", url, reason: `body unavailable: ${(err as Error).message.split("\n")[0]}`, refetch: true };
      }
      if (brokeOff(entry)) return cut;
      if (bytes.byteLength > resourceCap) {
        return { kind: "unusable", url, reason: overResourceCap(resourceCap, bytes.byteLength), refetch: false };
      }
      if (total + bytes.byteLength > totalCap) {
        return { kind: "unusable", url, reason: `over the ${mb(totalCap)} total cap`, refetch: false };
      }
      total += bytes.byteLength;
      return { kind: "hit", url, status: entry.status, mime: entry.mime, bytes };
    },
    urls: () => [...entries.keys()],
    has(url) {
      const key = resourceKey(url);
      const entry = entries.get(aliases.get(key) ?? key);
      return !!entry && ok(entry.status) && !brokeOff(entry);
    },
    saw(url) {
      const key = resourceKey(url);
      return entries.has(aliases.get(key) ?? key);
    },
    bytesRead: () => total,
    stop() {
      page.off("response", onResponse);
      page.off("requestfailed", onFailed);
    },
  };
}

function childFrameOf(response: ResponseLike): Frame | undefined {
  try {
    const frame = response.frame?.();
    return frame === frame?.page().mainFrame() ? undefined : frame;
  } catch {
    return undefined;
  }
}

function bodyOf(response: ResponseLike): Promise<Buffer> {
  const frame = childFrameOf(response);
  return frame ? whileAnswering(frame, () => response.body(), FRAME_DEADLINE_MS) : response.body();
}

function ok(status: number): boolean {
  return status >= 200 && status < 300;
}

export function overResourceCap(cap: number, size: number): string {
  return `over the ${mb(cap)} per-resource cap (${mb(size)})`;
}

function mb(n: number): string {
  return `${(n / MB).toFixed(n < MB ? 2 : 0)} MB`;
}
