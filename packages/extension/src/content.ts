import { documentValue, nodeProperty, type Snapshot } from "@page-archiver/serializer";
import type { ContentApi, FrameReport, MarkedFrame } from "./protocol.ts";

export const FRAME_ATTRIBUTE = "data-page-archiver-frame";
export const MESSAGE_KEY = "page-archiver:frame-id";
export const FONTS_CAP_MS = 5_000;

declare const PageArchiverSerializer: { snapshot(opts: { liveTab: boolean }): Snapshot };

export function frameElements(root: Document | ShadowRoot): HTMLIFrameElement[] {
  const out: HTMLIFrameElement[] = [];
  const walk = (node: Document | ShadowRoot | Element) => {
    for (const el of node.querySelectorAll("*")) {
      const tag = el.localName;
      if (tag === "iframe" || tag === "frame") out.push(el as HTMLIFrameElement);
      const shadow = nodeProperty(el, "shadowRoot");
      if (shadow) walk(shadow);
    }
  };
  walk(root);
  return out;
}

function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return "x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function createContentApi(win: Window): ContentApi {
  const received = new Map<string, string>();
  const marked = new Map<string, Array<[Element, string]>>();

  win.addEventListener(
    "message",
    (e: MessageEvent) => {
      if (e.source !== win.parent || win.parent === win) return;
      const d = e.data as Record<string, unknown> | null;
      if (!d || typeof d !== "object" || typeof d[MESSAGE_KEY] !== "string" || typeof d["nonce"] !== "string") return;
      received.set(d["nonce"], d[MESSAGE_KEY]);
    },
    true,
  );

  return {
    mark(nonce) {
      const out: MarkedFrame[] = [];
      const mine: Array<[Element, string]> = [];
      marked.set(nonce, mine);
      for (const el of frameElements(win.document)) {
        const child = el.contentWindow;
        if (!child) continue;
        const id = randomId();
        el.setAttribute(FRAME_ATTRIBUTE, id);
        mine.push([el, id]);
        child.postMessage({ [MESSAGE_KEY]: id, nonce }, "*");
        out.push({ id, src: el.getAttribute("src") ?? "" });
      }
      return out;
    },
    frameId: (nonce) => received.get(nonce) ?? null,
    async snapshot(nonce): Promise<FrameReport> {
      const fonts = documentValue(win.document, "fonts")?.ready.then(() => true) ?? Promise.resolve(true);
      const ready = await Promise.race([fonts, new Promise<boolean>((r) => setTimeout(() => r(false), FONTS_CAP_MS))]);
      const snap = PageArchiverSerializer.snapshot({ liveTab: true });
      snap.url = documentValue(win.document, "URL");
      if (!ready) snap.warnings = [...(snap.warnings ?? []), `web fonts not ready after ${FONTS_CAP_MS / 1000} s; captured anyway`];
      const loaded = win.performance.getEntriesByType("resource").map((e) => e.name);
      return { snap, id: received.get(nonce) ?? null, loaded };
    },
    unmark(nonce) {
      for (const [el, id] of marked.get(nonce) ?? []) if (el.getAttribute(FRAME_ATTRIBUTE) === id) el.removeAttribute(FRAME_ATTRIBUTE);
      marked.delete(nonce);
    },
  };
}

const g = globalThis as { __pageArchiver?: ContentApi };
if (typeof window !== "undefined" && !Object.hasOwn(g, "__pageArchiver")) g.__pageArchiver = createContentApi(window);
