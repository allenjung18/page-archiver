export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Object.getPrototypeOf(doc), name, doc) as Document[K];
}

export function selectAll(root: Document | ShadowRoot, selector: string): Element[] {
  return Array.from(documentValue(root as Document, "querySelectorAll").call(root, selector));
}

export function nodeProperty<K extends keyof Element>(node: Node, name: K): Element[K] {
  let last: object | null = null;
  let owner: object | null = null;
  for (let p = Object.getPrototypeOf(node) as object; Object.getPrototypeOf(Object.getPrototypeOf(p)); p = Object.getPrototypeOf(p) as object) {
    if (Object.hasOwn(p, name)) last = p;
    if (Object.hasOwn(p, "ELEMENT_NODE")) owner = last;
  }
  return Reflect.get(owner as object, name, node) as Element[K];
}

export function appendStyle(el: Element, decls: string): void {
  const prev = (nodeProperty(el, "getAttribute").call(el, "style") ?? "").trim();
  nodeProperty(el, "setAttribute").call(el, "style", prev ? `${prev.replace(/;?$/, ";")}${decls}` : decls);
}

export function doubleFirstLineBreaks(root: Element | DocumentFragment): void {
  for (const el of root.querySelectorAll("pre, textarea, listing, template")) {
    if (el.localName === "template") {
      const { content } = el as HTMLTemplateElement;
      if (content) doubleFirstLineBreaks(content);
    } else if (/^[\r\n]/.test(el.innerHTML)) el.prepend("\n");
  }
}

export function elementById(field: Element, id: string): Element | null {
  const root = nodeProperty(field, "getRootNode").call(field) as Document | ShadowRoot;
  const lookups = [
    ["getElementById", id],
    ["querySelector", `[id="${id.replace(/["\\]/g, "\\$&")}"]`],
  ] as const;
  let answered = false;
  let failure: unknown;
  for (const [name, key] of lookups) {
    for (let p = Object.getPrototypeOf(root) as object | null; p; p = Object.getPrototypeOf(p) as object | null) {
      if (!Object.hasOwn(p, name)) continue;
      try {
        const el = (p as Document)[name].call(root as Document, key) as Element | null;
        if (el && nodeProperty(field, "getAttribute").call(el, "id") === id && nodeProperty(field, "getRootNode").call(el) === root) return el;
        answered = true;
      } catch (err) {
        failure = err;
      }
    }
  }
  if (!answered) throw failure;
  return null;
}
