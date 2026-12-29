export const LAZY_SRC_ATTRIBUTES = ["data-src", "data-lazy-src", "data-original", "data-lazyload"] as const;

const CHOOSER_ATTRIBUTES = ["srcset", "sizes", "loading"] as const;

export function freezeImage(live: HTMLImageElement, clone: Element): string | null {
  let url = live.currentSrc || (live.getAttribute("src") ? live.src : "");
  if (!url) {
    for (const name of LAZY_SRC_ATTRIBUTES) {
      const value = live.getAttribute(name);
      if (value && value.trim()) {
        url = absolute(value.trim(), live.baseURI);
        break;
      }
    }
  }
  for (const name of CHOOSER_ATTRIBUTES) clone.removeAttribute(name);
  if (!url) return null;
  clone.setAttribute("src", url);
  return url;
}

export function collapsePicture(clonePicture: Element): void {
  const img = [...clonePicture.children].find((c) => c.localName === "img");
  if (!img) return;
  clonePicture.replaceWith(img);
}

function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}
