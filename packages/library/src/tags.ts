import { join } from "node:path";
import { META_FILE, normalizeTags, serializeMeta, type PageMeta } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { setIndexedTags, type Index } from "./db.ts";
import { emptyLog, withoutWaiting } from "./erase.ts";
import { firstLine, LibraryError } from "./errors.ts";
import { isIndexFault } from "./index-file.ts";
import { isCaptureDir, notAFolder, readMeta, RELISTED, type Skipped } from "./layout.ts";
import { markName } from "./mark-names.ts";
import { eraseQuietly, listMarked, writeAtomic, writeFlushed } from "./marks.ts";
import { findPage, type PageRecord } from "./search.ts";
import { assertCurrent, whyAndWhat } from "./shape.ts";

export function heldMeta(root: string, page: { id: string; dir: string }): PageMeta {
  if (!isCaptureDir(page.dir)) throw new LibraryError("tag-refused", `not tagged: ${notAFolder(page.dir)}`);
  let meta: PageMeta;
  try {
    meta = readMeta(root, page.dir);
  } catch (err) {
    throw new LibraryError("tag-unreadable", (err as Error).message, { cause: new Error(`${page.dir} cannot be read`, { cause: err }) });
  }
  if (meta.id !== page.id) throw new LibraryError("tag-refused", `not tagged: ${page.dir} holds page ${meta.id}, not ${page.id}; ${RELISTED}`);
  return meta;
}

type Write = (path: string, text: string) => void;

export function writeTags(root: string, page: { id: string; dir: string }, add: readonly string[], drop: readonly string[] = [], write: Write = writeAtomic): string[] {
  const meta = heldMeta(root, page);
  const tags = normalizeTags([...meta.tags, ...add]).filter((t) => !drop.includes(t));
  write(join(root, page.dir, META_FILE), serializeMeta({ ...meta, tags }));
  return tags;
}

const unlisted = (err: unknown): LibraryError => new LibraryError("tags-unlisted", `tags saved, but not indexed${whyAndWhat(err, "pa reindex lists them")}`, { cause: err });

export function changeTags(run: Index["run"], root: string, idOrPrefix: string, add: readonly string[], remove: readonly string[]): PageRecord {
  const drop = normalizeTags(remove);
  let mark: string | null = null;
  let saved = false;
  const change = (db: Database.Database): PageRecord => {
    const page = findPage(db, idOrPrefix);
    heldMeta(root, page);
    mark ??= markName("tagging", page.id, Date.now());
    writeFlushed(join(root, mark), "");
    const tags = writeTags(root, page, add, drop);
    saved = true;
    setIndexedTags(db, page.id, tags);
    return findPage(db, page.id);
  };
  try {
    const page = run((db) => {
      const changed = db.transaction(change).immediate(db);
      emptyLog(db);
      return changed;
    });
    if (mark) eraseQuietly(root, mark);
    return page;
  } catch (err) {
    if (saved) throw unlisted(err);
    if (mark) eraseQuietly(root, mark);
    throw err;
  }
}

export function whyUntagged(run: Index["run"], root: string, id: string, tags: readonly string[], err: unknown): unknown {
  if (err instanceof LibraryError && err.kind === "tags-unlisted") return err;
  const look = (db: Database.Database): unknown => {
    const page = findPage(db, id);
    const lacksOne = (held: readonly string[]) => tags.some((t) => !held.includes(t));
    if (lacksOne(heldMeta(root, page).tags)) return err;
    return lacksOne(page.tags) ? unlisted(err) : undefined;
  };
  try {
    return run((db) => withoutWaiting(db, () => look(db)));
  } catch {
    return err;
  }
}

function tagsHeld(root: string, page: { id: string; dir: string }): string[] | null {
  try {
    return heldMeta(root, page).tags;
  } catch {
    return null;
  }
}

export function settleTags(db: Database.Database, root: string): Skipped[] {
  const marks = listMarked(root, "tagging");
  if (!marks.length) return [];
  const settle = db.transaction(() => {
    assertCurrent(db);
    return listMarked(root, "tagging").filter(({ id }) => {
      const page = db.prepare("SELECT id, dir FROM pages WHERE id = ?").get(id) as { id: string; dir: string } | undefined;
      if (!page) return true;
      const tags = tagsHeld(root, page);
      if (tags) setIndexedTags(db, id, tags);
      return tags !== null;
    });
  });
  try {
    for (const { name } of settle.immediate()) eraseQuietly(root, name);
    return [];
  } catch (err) {
    if (isIndexFault(err)) throw err;
    return marks.map(({ name }) => ({ dir: name, reason: `a tag change that is not indexed yet: ${firstLine(err)}` }));
  }
}
