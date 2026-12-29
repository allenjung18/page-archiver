export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Object.getPrototypeOf(doc), name, doc) as Document[K];
}

export function nodeProperty<K extends "childNodes" | "nodeType" | "getAttribute" | "getRootNode">(node: Node, name: K): Element[K] {
  const chain: object[] = [];
  for (let p = Object.getPrototypeOf(node) as object | null; p; p = Object.getPrototypeOf(p) as object | null) chain.push(p);
  const owners = chain.slice(0, -2).filter((p) => Object.hasOwn(p, name));
  return Reflect.get(owners.at(-1) as object, name, node) as Element[K];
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
