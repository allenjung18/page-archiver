import { TOOL_VERSION } from "./archive.ts";
import { utf8Length } from "./bytes.ts";
import { allElements, getAttr, removeAttr, serializeDocument, setAttr, type Document, type Element } from "./dom.ts";
import { finishArchive } from "./finish.ts";
import { FRAME_ATTRIBUTE, frameName, type FrameCapture } from "./frames.ts";
import { createFontFilter } from "./inline/fonts.ts";
import { inlineDocument } from "./inline/html.ts";
import { setRemoteAside } from "./inline/remote.ts";
import { matchTopLayer } from "./inline/top-layer.ts";
import { boundNesting, type Nesting } from "./nesting.ts";
import type { Resolver } from "./resources.ts";
import { sanitizeUntilStable, type SanitizeReport } from "./sanitize.ts";
import { SET_ASIDE_SRCDOC, withoutSecretValues } from "./set-aside.ts";
import { canonicalUrl } from "./stamp.ts";
import { dropCredentials } from "./page-url.ts";
import { refuseServerPage } from "./server-page.ts";
import { sizeWarning, summarizeWarnings } from "./warnings.ts";

export interface BuildContext {
  resolver: Resolver;
  fetched?: ((url: string) => boolean) | undefined;
  requested?: ((url: string) => boolean) | undefined;
  warn: (message: string) => void;
  nesting?: Nesting | undefined;
  built: { removed: SanitizeReport; frames: number; fontFacesDropped: number };
}

export async function buildFrame(capture: FrameCapture, ctx: BuildContext): Promise<Document> {
  const { snap } = capture;
  for (const w of snap.warnings ?? []) ctx.warn(capture.depth ? `frame ${frameName(capture.url)}: ${w}` : w);
  (ctx.nesting ??= boundNesting("page")).parseWithFrames(snap.html, capture.depth);
  const { doc, removed } = sanitizeUntilStable(snap.html);
  refuseServerPage(doc, capture.depth === 0);
  ctx.built.removed.elements += removed.elements;
  ctx.built.removed.attributes += removed.attributes;
  const fonts = createFontFilter(snap.fonts);
  await inlineDocument(doc, { baseUrl: snap.baseUrl, pageUrl: snap.url, get: (u) => ctx.resolver.get(u), warn: ctx.warn, fonts, fetched: ctx.fetched, requested: ctx.requested });
  matchTopLayer(doc);
  ctx.built.fontFacesDropped += fonts?.dropped ?? 0;

  for (const el of allElements(doc)) {
    const id = getAttr(el, FRAME_ATTRIBUTE);
    if (id !== null) removeAttr(el, FRAME_ATTRIBUTE);
    cleanUnusedSrcdoc(el, ctx.warn);
    if (el.tagName !== "iframe" && el.tagName !== "frame") continue;
    const child = id ? capture.children.get(id) : undefined;
    if (child && el.tagName === "iframe") {
      const inner = await buildFrame(child, ctx);
      removeAttr(el, "src");
      removeAttr(el, "loading");
      removeAttr(el, "srcdoc");
      setAttr(el, "srcdoc", serializeDocument(inner));
      ctx.built.frames++;
      continue;
    }
    const src = getAttr(el, "src");
    const live = src !== null && src.trim() !== "" && !/^about:/i.test(src.trim());
    const srcdoc = el.tagName === "iframe" ? getAttr(el, "srcdoc") : null;
    const kept = srcdoc === null ? null : withoutSecretValues(srcdoc);
    const dropped = srcdoc !== null && kept === null;
    if (srcdoc !== null) removeAttr(el, "srcdoc");
    if (kept !== null) setAttr(el, SET_ASIDE_SRCDOC, kept);
    if (live) removeAttr(el, "src");
    if (dropped || (child !== null && (live || srcdoc !== null))) {
      const reason = el.tagName === "frame" ? "<frame> is not supported" : live && child !== null ? "not loaded by the page" : "not captured";
      const fate = dropped ? ", its srcdoc dropped because secret values could not be taken out of it" : kept !== null ? ", its srcdoc set aside" : "";
      ctx.warn(`${el.tagName} ${live ? src : "srcdoc"}: ${reason}; left empty${fate}`);
    }
  }
  return doc;
}

function cleanUnusedSrcdoc(el: Element, warn: BuildContext["warn"]): void {
  for (const name of el.tagName === "iframe" ? [SET_ASIDE_SRCDOC] : [SET_ASIDE_SRCDOC, "srcdoc"]) {
    const markup = getAttr(el, name);
    if (markup === null) continue;
    const kept = withoutSecretValues(markup);
    if (kept !== null) setAttr(el, name, kept);
    else {
      removeAttr(el, name);
      warn(`${el.tagName} ${name}: dropped because secret values could not be taken out of it`);
    }
  }
}

export interface AssembleOptions {
  tree: FrameCapture;
  sourceUrl: string;
  capturedAt: Date;
  captureId?: string | undefined;
  resolver: Resolver;
  fetched?: ((url: string) => boolean) | undefined;
  requested?: ((url: string) => boolean) | undefined;
  warnings?: readonly string[] | undefined;
  lateWarnings?: (() => string[]) | undefined;
}

export interface Assembled {
  doc: Document;
  html: string;
  sha256: string;
  canonicalUrl: string | null;
  warnings: string[];
  summary: string[];
  built: BuildContext["built"];
}

export async function assemble(opts: AssembleOptions): Promise<Assembled> {
  const warnings = [...(opts.warnings ?? [])];
  const built = { removed: { elements: 0, attributes: 0 }, frames: 0, fontFacesDropped: 0 };
  const doc = await buildFrame(opts.tree, { resolver: opts.resolver, fetched: opts.fetched, requested: opts.requested, warn: (m) => warnings.push(m), built });
  const all = [...warnings, ...(opts.lateWarnings?.() ?? []), ...opts.resolver.warnings].map((w) => dropCredentials(w));
  const tooBig = sizeWarning(utf8Length(serializeDocument(doc)));
  if (tooBig) all.push(tooBig);
  const summary = summarizeWarnings(all);
  const canonical = canonicalUrl(doc);
  const finished = finishArchive(doc, { sourceUrl: opts.sourceUrl, canonicalUrl: canonical, capturedAt: opts.capturedAt, captureId: opts.captureId, toolVersion: TOOL_VERSION, warnings: summary }, setRemoteAside);
  return { ...finished, canonicalUrl: canonical, warnings: all, summary, built };
}
