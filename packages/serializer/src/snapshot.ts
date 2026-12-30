import { canvasToImage, readCanvas } from "./canvas.ts";
import { documentValue, nodeProperty } from "./dom.ts";
import { collapsePicture, freezeImage } from "./images.ts";
import { openShadowRoot, shadowTemplate } from "./shadow.ts";
import { freezeFormState, inSecretSelect, planScroll } from "./state.ts";
import { adoptedStyles, sheetDisabled, styleElementText } from "./styles.ts";

export interface SnapshotOptions {
  liveTab?: boolean;
}

export interface FontFaceInfo {
  family: string;
  style: string;
  weight: string;
  stretch: string;
  unicodeRange: string;
  status: string;
}

export interface Snapshot {
  html: string;
  baseUrl: string;
  url: string;
  title: string;
  manifest: string[];
  fonts: FontFaceInfo[];
  warnings: string[];
}

interface Walk {
  inert: Document;
  manifest: Set<string>;
  warnings: string[];
  liveTab: boolean;
  pictures: Element[];
  after: Array<() => void>;
}

const OUT_OF_STEP = "the page changed while it was being copied, so its copy could be wrong; try again";

export function snapshot(opts: SnapshotOptions = {}): Snapshot {
  const live = documentValue(document, "documentElement");
  const inert = documentValue(document, "implementation").createHTMLDocument("");
  const clone = inert.importNode(live, true) as HTMLElement;
  const w: Walk = { inert, manifest: new Set(), warnings: [], liveTab: opts.liveTab === true, pictures: [], after: [] };

  freezeTree(live, clone, w);
  const end = clone.querySelector("body") ?? clone.querySelector("head") ?? clone;
  for (const style of adoptedStyles(documentValue(document, "adoptedStyleSheets"), inert)) end.append(style);
  for (const job of w.after) job();
  for (const p of w.pictures) collapsePicture(p);

  return {
    html: doctype(documentValue(document, "doctype")) + clone.outerHTML,
    baseUrl: documentValue(document, "baseURI"),
    url: location.href,
    title: documentValue(document, "title"),
    manifest: [...w.manifest],
    fonts: fontFaces(),
    warnings: w.warnings,
  };
}

function elementWalk(root: Node): TreeWalker {
  return documentValue(document, "createTreeWalker").call(document, root, NodeFilter.SHOW_ELEMENT);
}

function elementsIn(root: Node): Node[] {
  const walk = elementWalk(root);
  const out: Node[] = root.nodeType === Node.ELEMENT_NODE ? [root] : [];
  while (walk.nextNode()) out.push(walk.currentNode);
  return out;
}

function freezeTree(liveRoot: Node, cloneRoot: Node, w: Walk): void {
  const add = (url: string | null | undefined) => {
    if (url && !url.startsWith("data:") && !url.startsWith("blob:") && !url.startsWith("about:")) w.manifest.add(url);
  };
  const copied = elementsIn(liveRoot);
  const liveWalk = elementWalk(liveRoot);
  const cloneWalk = w.inert.createTreeWalker(cloneRoot, NodeFilter.SHOW_ELEMENT);
  let l: Node | null = liveRoot.nodeType === Node.ELEMENT_NODE ? liveWalk.currentNode : liveWalk.nextNode();
  let c: Node | null = cloneRoot.nodeType === Node.ELEMENT_NODE ? cloneWalk.currentNode : cloneWalk.nextNode();
  for (let i = 0; l || c; i++) {
    if (!l || !c || l !== copied[i] || nodeProperty(l, "localName") !== nodeProperty(c, "localName")) throw new Error(OUT_OF_STEP);
    const le = l as Element;
    const ce = c as Element;
    switch (le.localName) {
      case "img":
        add(freezeImage(le as HTMLImageElement, ce));
        break;
      case "picture":
        w.pictures.push(ce);
        break;
      case "link": {
        const link = le as HTMLLinkElement;
        const rel = link.relList;
        if (link.getAttribute("href") && (rel.contains("stylesheet") || rel.contains("icon"))) {
          ce.setAttribute("href", link.href);
          add(link.href);
        }
        if (rel.contains("stylesheet") && sheetDisabled(link)) ce.setAttribute("media", "not all");
        break;
      }
      case "style": {
        const style = le as HTMLStyleElement;
        const text = styleElementText(style);
        if (text !== null) w.after.push(() => (ce.textContent = text));
        if (sheetDisabled(style)) ce.setAttribute("media", "not all");
        break;
      }
      case "video": {
        const poster = le.getAttribute("poster");
        if (poster) {
          const abs = (le as HTMLVideoElement).poster;
          ce.setAttribute("poster", abs);
          add(abs);
        }
        break;
      }
      case "canvas": {
        const result = readCanvas(le as HTMLCanvasElement, w.liveTab);
        if (result.kind === "image") w.after.push(() => canvasToImage(ce, result.dataUrl));
        else if (result.kind === "tainted") w.warnings.push(`canvas ${describe(le)} is tainted by a cross-origin image and cannot be read; it is empty in the archive`);
        else if (result.kind === "cleared") w.warnings.push(`canvas ${describe(le)} is a WebGL canvas that reads back cleared (no preserveDrawingBuffer); it is empty in the archive`);
        else if (result.kind === "blank") w.warnings.push(`canvas ${describe(le)} reads back blank; if it shows a WebGL drawing, that is missing from the archive`);
        break;
      }
      case "selectedcontent":
        if (inSecretSelect(le)) w.after.push(() => ce.replaceChildren());
        break;
      default:
        freezeFormState(le, ce, (write) => w.after.push(write));
    }
    const scroll = planScroll(le);
    if (scroll) {
      const target = scroll.target;
      const { left, top } = scroll.padding;
      w.after.push(() => {
        const t = cloneOf(le, ce, target);
        if (!t) return;
        appendStyle(ce, `scroll-padding-top:${top}px;scroll-padding-left:${left}px`);
        appendStyle(t, "scroll-initial-target:nearest");
      });
    }
    const root = openShadowRoot(le);
    if (root) {
      const template = shadowTemplate(root, w.inert);
      for (const child of Array.from(root.childNodes)) template.content.append(w.inert.importNode(child, true));
      freezeTree(root, template.content, w);
      for (const style of adoptedStyles(root.adoptedStyleSheets, w.inert)) template.content.append(style);
      w.after.push(() => ce.prepend(template));
    }
    l = liveWalk.nextNode();
    c = cloneWalk.nextNode();
  }
}

function cloneOf(liveBox: Element, cloneBox: Element, liveTarget: Element): Element | null {
  const path: number[] = [];
  for (let n = liveTarget; n !== liveBox; ) {
    const parent = nodeProperty(n, "parentElement");
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(nodeProperty(parent, "children"), n));
    n = parent;
  }
  let c: Element | undefined = cloneBox;
  for (const i of path) c = c && nodeProperty(c, "children")[i];
  return c ?? null;
}

function appendStyle(el: Element, decls: string): void {
  const prev = (nodeProperty(el, "getAttribute").call(el, "style") ?? "").trim();
  nodeProperty(el, "setAttribute").call(el, "style", prev ? `${prev.replace(/;?$/, ";")}${decls}` : decls);
}

function describe(el: Element): string {
  if (el.id) return `#${el.id}`;
  const cls = el.getAttribute("class");
  return cls ? `${el.localName}.${cls.trim().split(/\s+/).join(".")}` : el.localName;
}

function fontFaces(): FontFaceInfo[] {
  const out: FontFaceInfo[] = [];
  const fonts = documentValue(document, "fonts") as FontFaceSet & Iterable<FontFace>;
  if (!fonts || typeof (fonts as unknown as { forEach?: unknown }).forEach !== "function") return out;
  fonts.forEach((f: FontFace) => {
    out.push({ family: f.family, style: f.style, weight: f.weight, stretch: f.stretch, unicodeRange: f.unicodeRange, status: f.status });
  });
  return out;
}

function doctype(dt: DocumentType | null): string {
  if (!dt) return "";
  let out = `<!DOCTYPE ${dt.name}`;
  if (dt.publicId) out += ` PUBLIC "${dt.publicId}"`;
  if (dt.systemId) out += `${dt.publicId ? "" : " SYSTEM"} "${dt.systemId}"`;
  return out + ">\n";
}
