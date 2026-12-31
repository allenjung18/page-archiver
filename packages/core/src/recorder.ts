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
  request(): {
    redirectedFrom(): { url(): string; redirectedFrom(): unknown } | null;
    isNavigationRequest?(): boolean;
    failure?(): { errorText: string } | null;
  };
}

export interface ResponseSource {
  on(event: "response", fn: (r: ResponseLike) => void): unknown;
  on(event: "requestfinished" | "requestfailed", fn: (r: object) => void): unknown;
  off(event: "response", fn: (r: ResponseLike) => void): unknown;
  off(event: "requestfinished" | "requestfailed", fn: (r: object) => void): unknown;
}

export type Lookup =
  | { kind: "hit"; url: string; status: number; mime: string; bytes: Buffer }
  | { kind: "miss"; url: string }
  | { kind: "unusable"; url: string; reason: string; refetch: boolean; earlier?: () => Promise<Lookup | undefined> };

interface Entry {
  status: number;
  mime: string;
  length: number | null;
  response: ResponseLike;
  earlier?: Entry | undefined;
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
  documentBreaks(frame: Frame, address: string): () => boolean;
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
  const { finished, brokeOff, ended, lastWhole, beforeNext, onFinished, onFailed, release } = trackEnds();
  const documents = trackDocuments(brokeOff);
  let total = 0;

  const onResponse = (response: ResponseLike) => {
    const url = response.url();
    if (!/^https?:/i.test(url)) return;
    const status = response.status();
    if (status >= 300 && status < 400) return;
    documents.onResponse(response);
    const headers = response.headers();
    const lengthHeader = headers["content-length"];
    const length = lengthHeader !== undefined && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
    const key = resourceKey(url);
    const keys = [key];
    for (let r = response.request().redirectedFrom(); r; r = r.redirectedFrom() as typeof r) keys.push(resourceKey(r.url()));
    for (const k of keys) {
      const previous = entries.get(k) ?? entries.get(key);
      if (previous && ok(previous.status) && !ok(status)) entries.set(k, previous);
      else entries.set(k, { status, mime: headers["content-type"] ?? "", length, response, earlier: beforeNext(previous) });
    }
  };
  page.on("response", onResponse);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);

  async function read(url: string, entry: Entry): Promise<Lookup> {
    const unusable = (reason: string, refetch: boolean): Lookup => ({ kind: "unusable", url, reason, refetch });
    if (!ok(entry.status)) return unusable(`HTTP ${entry.status}`, false);
    if (entry.length !== null && entry.length > resourceCap) return unusable(overResourceCap(resourceCap, entry.length), false);
    let bytes: Buffer;
    try {
      const body = async () => {
        await ended(entry.response);
        if (!finished(entry.response)) throw new Error("the response broke off");
        return entry.response.body();
      };
      bytes = await inTime(whileItsFrameAnswers(entry.response, body), SNAPSHOT_DEADLINE_MS);
    } catch (err) {
      return unusable(`body unavailable: ${(err as Error).message.split("\n")[0]}`, true);
    }
    if (bytes.byteLength > resourceCap) return unusable(overResourceCap(resourceCap, bytes.byteLength), false);
    if (total + bytes.byteLength > totalCap) return unusable(`over the ${mb(totalCap)} total cap`, false);
    total += bytes.byteLength;
    return { kind: "hit", url, status: entry.status, mime: entry.mime, bytes };
  }

  return {
    async get(url) {
      const entry = entries.get(resourceKey(url));
      if (!entry) return { kind: "miss", url };
      const found = await read(url, entry);
      if (found.kind !== "unusable") return found;
      const whole = () => lastWhole(entries.get(resourceKey(url)));
      if (!found.refetch && [undefined, entry].includes(whole())) return found;
      const readKept = async (kept?: Entry) => kept && read(url, kept);
      return { ...found, earlier: () => readKept(whole()) };
    },
    urls: () => [...entries.keys()],
    has(url) {
      const entry = entries.get(resourceKey(url));
      return !!entry && ok(entry.status) && (!brokeOff(entry.response) || !!lastWhole(entry));
    },
    saw: (url) => entries.has(resourceKey(url)),
    documentBreaks: documents.breaks,
    bytesRead: () => total,
    stop() {
      page.off("response", onResponse);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
      release();
    },
  };
}

function trackEnds() {
  const ends = new WeakMap<object, "finished" | "failed">();
  const waiting = new Map<object, Array<() => void>>();
  const end = (how: "finished" | "failed") => (request: object) => {
    ends.set(request, how);
    for (const go of waiting.get(request) ?? []) go();
    waiting.delete(request);
  };
  const finished = (response: ResponseLike) => ends.get(response.request()) === "finished";
  const brokeOff = (response: ResponseLike) => ends.get(response.request()) === "failed";
  return {
    finished,
    onFinished: end("finished"),
    onFailed: end("failed"),
    brokeOff,
    ended: (response: ResponseLike) =>
      new Promise<void>((resolve) => {
        const request = response.request();
        if (ends.has(request)) resolve();
        else waiting.set(request, [...(waiting.get(request) ?? []), resolve]);
      }),
    release() {
      for (const going of waiting.values()) for (const go of going) go();
    },
    lastWhole(entry: Entry | undefined): Entry | undefined {
      let e = entry;
      while (e && !finished(e.response)) e = e.earlier;
      return e;
    },
    beforeNext(entry: Entry | undefined): Entry | undefined {
      if (!entry || !ok(entry.status)) return undefined;
      return finished(entry.response) ? { ...entry, earlier: undefined } : entry;
    },
  };
}

const KEEPS_THE_DOCUMENT = [204, 205];

const failure = (response: ResponseLike) => response.request().failure?.()?.errorText ?? "";

const aborted = (response: ResponseLike) => failure(response).includes("ERR_ABORTED");

function trackDocuments(brokeOff: (response: ResponseLike) => boolean) {
  const documents = new WeakMap<Frame, Map<string, ResponseLike[]>>();
  return {
    onResponse(response: ResponseLike) {
      if (KEEPS_THE_DOCUMENT.includes(response.status())) return;
      const frame = response.request().isNavigationRequest?.() ? childFrameOf(response) : undefined;
      if (!frame) return;
      const key = resourceKey(response.url());
      const shown = documents.get(frame)?.get(key)?.filter((r) => !aborted(r)) ?? [];
      documents.set(frame, new Map(documents.get(frame)).set(key, [...shown.slice(-1), response]));
    },
    breaks(frame: Frame, address: string): () => boolean {
      const responses = documents.get(frame)?.get(resourceKey(address)) ?? [];
      return () => {
        const response = responses.findLast((r) => !aborted(r));
        return !!response && brokeOff(response) && !failure(response).includes("ERR_BLOCKED");
      };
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

function whileItsFrameAnswers(response: ResponseLike, body: () => Promise<Buffer>): Promise<Buffer> {
  const frame = childFrameOf(response);
  return frame ? whileAnswering(frame, body, FRAME_DEADLINE_MS) : body();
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
