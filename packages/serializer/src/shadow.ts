export function openShadowRoot(el: Element): ShadowRoot | null {
  const root = (el as Element & { shadowRoot: ShadowRoot | null }).shadowRoot;
  return root && root.mode === "open" ? root : null;
}

export function shadowTemplate(root: ShadowRoot, into: Document): HTMLTemplateElement {
  const t = into.createElement("template");
  t.setAttribute("shadowrootmode", "open");
  if (root.delegatesFocus) t.setAttribute("shadowrootdelegatesfocus", "");
  if ((root as ShadowRoot & { clonable?: boolean }).clonable) t.setAttribute("shadowrootclonable", "");
  if ((root as ShadowRoot & { serializable?: boolean }).serializable) t.setAttribute("shadowrootserializable", "");
  return t;
}
