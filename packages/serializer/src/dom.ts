export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Object.getPrototypeOf(doc), name, doc) as Document[K];
}

export function lastMethod<K extends "getElementById" | "querySelector">(root: Document | ShadowRoot, name: K): (Document | ShadowRoot)[K] {
  let last: object = root;
  for (let p: object | null = Object.getPrototypeOf(root); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, name)) last = p;
  return (last as Document | ShadowRoot)[name];
}
