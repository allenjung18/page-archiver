export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Object.getPrototypeOf(doc), name, doc) as Document[K];
}
