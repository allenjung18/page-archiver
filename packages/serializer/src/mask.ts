import { openShadowRoot } from "./shadow.ts";
import { hidesValue } from "./state.ts";

export const MASK_ATTRIBUTE = "data-page-archiver-masked";

export interface SecretMask {
  count: number;
  hidden(): boolean;
  show(): void;
}

function secretFields(root: Document | ShadowRoot, found: Element[] = []): Element[] {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (hidesValue(el) && (el.getAttribute("type") ?? "").toLowerCase() !== "file") found.push(el);
    const inner = openShadowRoot(el);
    if (inner) secretFields(inner, found);
  }
  return found;
}

export function hideSecretFields(doc: Document = document): SecretMask {
  const view = doc.defaultView ?? window;
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(`[${MASK_ATTRIBUTE}],[${MASK_ATTRIBUTE}] *{-webkit-text-security:disc!important}`);
  const fields: Element[] = [];
  const roots: (Document | ShadowRoot)[] = [];
  const show = () => {
    for (const field of fields) field.removeAttribute(MASK_ATTRIBUTE);
    for (const root of roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
  };
  try {
    for (const field of secretFields(doc)) {
      const root = field.getRootNode() as Document | ShadowRoot;
      if (!roots.includes(root)) {
        roots.push(root);
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      }
      fields.push(field);
      field.setAttribute(MASK_ATTRIBUTE, "");
    }
  } catch (err) {
    show();
    throw err;
  }
  const dots = (el: Element) => view.getComputedStyle(el).getPropertyValue("-webkit-text-security") !== "none";
  return {
    count: fields.length,
    hidden: () => secretFields(doc).every((field) => field.hasAttribute(MASK_ATTRIBUTE) && [field, ...Array.from(field.querySelectorAll("*"))].every(dots)),
    show,
  };
}
