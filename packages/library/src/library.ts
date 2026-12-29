import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  ARCHIVE_FILE,
  capture,
  importHtml,
  META_FILE,
  normalizeTags,
  readSavedHeader,
  serializeMeta,
  writeCapture,
  type Archive,
  type CaptureOptions,
  type PageMeta,
} from "@page-archiver/core";
import type Database from "better-sqlite3";
import { indexEntry, openIndex, rebuildIndex, removeIndexed, setIndexedTags, type RebuildReport } from "./db.ts";
import { captureFolder, readCaptureFolder } from "./layout.ts";
import { findPage, listFacets, listPages, searchPages, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
import { LATEST, previousVersion, urlKey, versionsOf, type VersionRef } from "./versions.ts";

export type SaveOptions = Omit<CaptureOptions, "outDir" | "outFile" | "versionOf">;

export interface ImportFileOptions {
  url?: string | undefined;
  tags?: readonly string[] | undefined;
}

export interface ImportHtmlOptions extends ImportFileOptions {
  savedAt?: Date | undefined;
  source?: string | undefined;
}

export class AlreadySavedError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`already in the library as ${id}`);
    this.id = id;
  }
}

export interface LibraryOptions {
  capture?: typeof capture | undefined;
  busyTimeoutMs?: number | undefined;
}

export interface Library {
  readonly root: string;
  readonly db: Database.Database;
  add(archive: Archive): Promise<PageRecord>;
  save(url: string, opts?: SaveOptions): Promise<{ archive: Archive; page: PageRecord }>;
  importFile(file: string, opts?: ImportFileOptions): Promise<PageRecord>;
  importHtml(html: string, opts?: ImportHtmlOptions): Promise<{ archive: Archive; page: PageRecord }>;
  list(filters?: Filters): PageRecord[];
  search(query: string, opts?: SearchOptions): SearchHit[];
  get(idOrPrefix: string): PageRecord;
  versions(url: string): VersionRef[];
  facets(): Facets;
  remove(idOrPrefix: string): PageRecord;
  tag(idOrPrefix: string, add: readonly string[], remove?: readonly string[]): PageRecord;
  pathOf(page: PageRecord, file?: string): string;
  reindex(): RebuildReport;
  close(): void;
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

export function openLibrary(root: string, options: LibraryOptions = {}): Library {
  mkdirSync(root, { recursive: true });
  if (!statSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const index = openIndex(root, options.busyTimeoutMs);
  const find = (idOrPrefix: string) => index.run((db) => findPage(db, idOrPrefix));

  async function add(archive: Archive): Promise<PageRecord> {
    const dir = captureFolder(archive.meta);
    const abs = join(root, dir);
    if (existsSync(abs)) throw new Error(`${dir} already exists in the library`);
    archive.files = await writeCapture(abs, archive);
    archive.file = archive.files.archive;
    try {
      const entry = readCaptureFolder(root, dir);
      index.run((db) => indexEntry(db, entry));
    } catch (err) {
      throw new Error(`saved to ${dir}, but not indexed (${(err as Error).message.split("\n")[0]}): pa reindex adds it`, { cause: err });
    }
    return find(archive.meta.id);
  }

  async function importText(html: string, opts: ImportHtmlOptions = {}): Promise<{ archive: Archive; page: PageRecord }> {
    const header = readSavedHeader(html);
    const url = opts.url ?? header?.url ?? undefined;
    const savedAt = header?.savedAt ?? opts.savedAt ?? new Date();
    const prev = url ? index.run((db) => previousVersion(db, url, savedAt.toISOString())) : null;
    const tags = [...(prev ? find(prev.id).tags : []), ...(opts.tags ?? [])];
    const archive = importHtml(html, { url, savedAt, tags, source: opts.source, ...(prev ? { versionOf: prev.id } : {}) });
    const same = index.run((db) => db.prepare("SELECT id FROM pages WHERE url_key = ? AND sha256 = ?").get(urlKey(archive.meta.url), archive.sha256)) as { id: string } | undefined;
    if (same) throw new AlreadySavedError(same.id);
    return { archive, page: await add(archive) };
  }

  return {
    root,
    get db() {
      return index.db;
    },
    add,
    async save(url, opts = {}) {
      const prev = index.run((db) => previousVersion(db, url, LATEST));
      const extras = { reader: true, mhtml: true, png: true, pdf: true, ...opts.extras };
      const tags = [...(prev ? find(prev.id).tags : []), ...(opts.tags ?? [])];
      const archive = await (options.capture ?? capture)(url, { ...opts, extras, tags, ...(prev ? { versionOf: prev.id } : {}) });
      return { archive, page: await add(archive) };
    },
    async importFile(file, opts = {}) {
      const html = readFileSync(file, "utf8");
      return (await importText(html, { ...opts, savedAt: statSync(file).mtime, source: basename(file) })).page;
    },
    importHtml: importText,
    list: (filters) => index.run((db) => listPages(db, filters)),
    search: (query, opts) => index.run((db) => searchPages(db, query, opts)),
    get: find,
    versions: (url) => index.run((db) => versionsOf(db, url)),
    facets: () => index.run(listFacets),
    remove(idOrPrefix) {
      const page = find(idOrPrefix);
      const trash = join(root, `.deleting-${page.id}-${process.pid}`);
      try {
        renameSync(join(root, page.dir), trash);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      index.run((db) => removeIndexed(db, page.id));
      rmSync(trash, { recursive: true, force: true });
      return page;
    },
    tag(idOrPrefix, addTags, remove = []) {
      const page = find(idOrPrefix);
      const metaPath = join(root, page.dir, META_FILE);
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as PageMeta;
      const drop = new Set(normalizeTags(remove));
      meta.tags = normalizeTags([...(meta.tags ?? []), ...addTags]).filter((t) => !drop.has(t));
      writeAtomic(metaPath, serializeMeta(meta));
      index.run((db) => setIndexedTags(db, page.id, meta.tags));
      return find(page.id);
    },
    pathOf: (page, file = ARCHIVE_FILE) => join(root, page.dir, file),
    reindex: () => index.run((db) => rebuildIndex(db, root)),
    close: () => index.close(),
  };
}
