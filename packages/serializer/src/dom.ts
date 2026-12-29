export function documentValue<K extends keyof Document>(doc: Document, name: K): Document[K] {
  return Reflect.get(Document.prototype, name, doc) as Document[K];
}
