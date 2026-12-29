import { documentValue } from "./dom.ts";

export const CANVAS_ATTRIBUTE = "data-page-archiver-canvas";

export type CanvasResult = { kind: "image"; dataUrl: string } | { kind: "tainted" } | { kind: "cleared" } | { kind: "blank" } | { kind: "empty" };

export function readCanvas(canvas: HTMLCanvasElement, liveTab = false): CanvasResult {
  if (!canvas.width || !canvas.height) return { kind: "empty" };
  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl.startsWith("data:image/")) return { kind: "empty" };
    if (isBlank(canvas, dataUrl)) {
      if (liveTab) return { kind: "blank" };
      return canvas.getContext("2d") === null ? { kind: "cleared" } : { kind: "empty" };
    }
    return { kind: "image", dataUrl };
  } catch {
    return { kind: "tainted" };
  }
}

function isBlank(canvas: HTMLCanvasElement, dataUrl: string): boolean {
  const fresh = documentValue(canvas.ownerDocument, "createElement").call(canvas.ownerDocument, "canvas") as HTMLCanvasElement;
  fresh.width = canvas.width;
  fresh.height = canvas.height;
  try {
    return fresh.toDataURL("image/png") === dataUrl;
  } catch {
    return false;
  }
}

export function canvasToImage(clone: Element, dataUrl: string): Element {
  const img = clone.ownerDocument.createElement("img");
  for (const a of Array.from(clone.attributes)) img.setAttribute(a.name, a.value);
  img.setAttribute("src", dataUrl);
  img.setAttribute(CANVAS_ATTRIBUTE, "");
  if (!img.hasAttribute("alt")) img.setAttribute("alt", "");
  clone.replaceWith(img);
  return img;
}
