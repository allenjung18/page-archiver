import { openShadowRoot } from "./shadow.ts";
import { hidesValue } from "./state.ts";

export const MASK_ATTRIBUTE = "data-page-archiver-masked";

export function hideSecretFields(doc: Document = document): () => void {
  const sheet = new (doc.defaultView ?? window).CSSStyleSheet();
  sheet.replaceSync(`[${MASK_ATTRIBUTE}]:not([type=file i]){-webkit-text-security:disc!important}`);
  const fields: Element[] = [];
  const roots: (Document | ShadowRoot)[] = [];
  const show = () => {
    for (const field of fields) field.removeAttribute(MASK_ATTRIBUTE);
    for (const root of roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
  };
  const hide = (root: Document | ShadowRoot) => {
    let styled = false;
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (hidesValue(el)) {
        if (!styled) {
          roots.push(root);
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
          styled = true;
        }
        fields.push(el);
        el.setAttribute(MASK_ATTRIBUTE, "");
      }
      const inner = openShadowRoot(el);
      if (inner) hide(inner);
    }
  };
  try {
    hide(doc);
  } catch (err) {
    show();
    throw err;
  }
  return show;
}
