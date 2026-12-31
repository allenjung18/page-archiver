import type { Snapshot } from "@page-archiver/serializer";
import { answers, FRAME_DEADLINE_MS, inTime, SNAPSHOT_DEADLINE_MS } from "./answers.ts";

export const MAX_FRAME_DEPTH = 5;

export const FRAME_ATTRIBUTE = "data-page-archiver-frame";

export interface FrameLike {
  url(): string;
  childFrames(): FrameLike[];
  evaluate(script: string): Promise<unknown>;
  frameElement(): Promise<{ evaluate(fn: (el: Element, arg: [string, string]) => void, arg: [string, string]): Promise<unknown>; dispose(): Promise<void> }>;
}

export interface FrameCapture {
  snap: Snapshot;
  url: string;
  depth: number;
  children: Map<string, FrameCapture | null>;
}

export interface FrameOptions {
  maxDepth?: number | undefined;
  warn(message: string): void;
}

export async function snapshotFrames<F extends FrameLike>(
  frame: F,
  snap: (frame: F) => Promise<Snapshot>,
  opts: FrameOptions,
  depth = 0,
  ids = { next: 0 },
): Promise<FrameCapture> {
  const maxDepth = opts.maxDepth ?? MAX_FRAME_DEPTH;
  const marked: Array<{ id: string; child: F }> = [];
  const markAndSnap = async () => {
    for (const child of frame.childFrames() as F[]) {
      try {
        const el = await child.frameElement();
        const id = `f${++ids.next}`;
        await el.evaluate((e, [name, value]) => e.setAttribute(name, value), [FRAME_ATTRIBUTE, id]);
        await el.dispose();
        marked.push({ id, child });
      } catch (err) {
        opts.warn(`frame ${frameName(child.url())}: could not be located (${firstLine(err)}); left empty`);
      }
    }
    return snap(frame);
  };
  const capture: FrameCapture = { snap: await (depth ? inTime(markAndSnap(), SNAPSHOT_DEADLINE_MS) : markAndSnap()), url: frame.url(), depth, children: new Map() };
  await Promise.all(marked.map(({ child }) => answers(child)));
  for (const { id, child } of marked) {
    if (depth + 1 > maxDepth) {
      opts.warn(`frame ${frameName(child.url())}: nested deeper than ${maxDepth} frames; left empty`);
      capture.children.set(id, null);
      continue;
    }
    if (!(await answers(child))) {
      if (child.url()) {
        opts.warn(`frame ${frameName(child.url())}: did not answer within ${FRAME_DEADLINE_MS / 1000} s; left empty`);
        capture.children.set(id, null);
      }
      continue;
    }
    try {
      capture.children.set(id, await snapshotFrames(child, snap, opts, depth + 1, ids));
    } catch (err) {
      opts.warn(`frame ${frameName(child.url())}: could not be captured (${firstLine(err)}); left empty`);
      capture.children.set(id, null);
    }
  }
  return capture;
}

export function capturesBelow(capture: FrameCapture): FrameCapture[] {
  return [...capture.children.values()].flatMap((child) => (child ? [child, ...capturesBelow(child)] : []));
}

export function frameName(url: string): string {
  const data = /^(data:)(?:([^,]*),)?/i.exec(url.replace(/^[^!-~]+|[\t\n\r]/g, ""));
  return data ? data[1]! + (data[2] ?? "") : url;
}

export function withoutDataContent(text: string): string {
  const at = text.search(/data:/i);
  return at < 0 ? text : text.slice(0, at) + frameName(text.slice(at));
}

export function firstLine(err: unknown): string {
  return ((err as Error)?.message ?? String(err)).split("\n")[0]!;
}
