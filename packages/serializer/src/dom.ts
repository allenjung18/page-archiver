export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Object.getPrototypeOf(doc), name, doc) as Document[K];
}

export function elementById(root: Document | ShadowRoot, id: string): Element | null {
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
        if (el && Element.prototype.getAttribute.call(el, "id") === id && Node.prototype.getRootNode.call(el) === root) return el;
        answered = true;
      } catch (err) {
        failure = err;
      }
    }
  }
  if (!answered) throw failure;
  return null;
}
