import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { META_FILE, normalizeTags, serializeMeta, type PageMeta } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { indexEntry, removeIndexed, setIndexedTags } from "./db.ts";
import { listedTwin, refuseIfAnother } from "./deletes.ts";
import { firstLine, readToSettle } from "./errors.ts";
import { readCaptureFolder, readMeta, type Skipped } from "./layout.ts";
import { markName, type Mark } from "./mark-names.ts";
import { eraseMark, eraseOrphans, eraseQuietly, folderEnding, isRunning, listMarked, markedFolder, readCarried, writeAtomic, writeCarried, type Carried, type TagChange } from "./marks.ts";
import { findPage, type PageRecord } from "./search.ts";
import { heldMeta, writeTags } from "./tags.ts";
import { LATEST, previousVersion, type VersionRef } from "./versions.ts";

type Saver = "here" | "running" | "gone";

function tagsNow(db: Database.Database, root: string, id: string): readonly string[] {
  const page = findPage(db, id);
  try {
    return heldMeta(root, page).tags;
  } catch {
    return page.tags;
  }
}

const isSameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((t, i) => t === b[i]);

const reached = (meta: PageMeta, { next, ...carried }: Carried): Carried => (next && isSameList(meta.tags, next.had) ? { ...carried, ...next } : carried);

function changesSince(meta: PageMeta, { had, own, lost }: TagChange): Pick<TagChange, "own" | "lost"> {
  const gone = [...had, ...own, ...lost].filter((t) => !meta.tags.includes(t));
  const since = meta.tags.filter((t) => !had.includes(t));
  return { own: [...since, ...own].filter((t) => !gone.includes(t)), lost: gone };
}

function carryOver(db: Database.Database, root: string, dir: string, mark: string, saver: Saver): void {
  const carried = readCarried(root, mark);
  if (!carried) return;
  const { from, fromLatest } = carried;
  const began = db.prepare("SELECT id, captured_at AS capturedAt FROM pages WHERE id = ?").get(from) as Omit<VersionRef, "version"> | undefined;
  if (from && !began && folderEnding(root, from)) return;
  const meta = readMeta(root, dir);
  const prev = previousVersion(db, meta.url, meta.capturedAt, meta.id, meta.id);
  const near = began?.capturedAt === meta.capturedAt ? began : saver === "here" ? previousVersion(db, meta.url, meta.capturedAt, meta.id) : prev;
  const latest = fromLatest && saver !== "gone" ? previousVersion(db, meta.url, LATEST, meta.id) : null;
  const source = latest ?? (began && began.capturedAt > meta.capturedAt ? began : near);
  const now = source ? tagsNow(db, root, source.id) : [];
  const base = reached(meta, carried);
  const { own, lost } = changesSince(meta, base);
  const tags = normalizeTags([...now, ...own]).filter((t) => !lost.includes(t));
  if (prev) meta.versionOf = prev.id;
  else delete meta.versionOf;
  const next = { had: tags, own, lost };
  writeCarried(root, mark, { ...base, next });
  writeAtomic(join(root, dir, META_FILE), serializeMeta({ ...meta, tags }));
  writeCarried(root, mark, { ...next, from, fromLatest });
}

type Listing = { twin: string; tagged: boolean } | { twin: null; page: PageRecord };

const isBusy = (err: unknown): boolean => (err as { code?: string }).code?.startsWith("SQLITE_BUSY") ?? false;

export function listSaved(db: Database.Database, root: string, dir: string, meta: PageMeta, mark: string, saver: Saver): Listing {
  const dropped = markName("deleted", meta.id, Date.now());
  const entry = existsSync(join(root, dir, META_FILE)) ? readCaptureFolder(root, dir) : null;
  let page: PageRecord | null = null;
  let passedOn: string | null = null;
  let tagged: string | null = null;
  let untaggable = false;
  const list = db.transaction(() => {
    const twin = listedTwin(db, root, meta, dir);
    if (!twin) {
      carryOver(db, root, dir, mark, saver);
      const listed = entry ? { ...entry, meta: readMeta(root, dir) } : readCaptureFolder(root, dir);
      indexEntry(db, listed);
      meta.tags = listed.meta.tags;
      if (listed.meta.versionOf) meta.versionOf = listed.meta.versionOf;
      else delete meta.versionOf;
      page = findPage(db, meta.id);
      return null;
    }
    const carried = !untaggable && existsSync(join(root, dir, META_FILE)) ? readCarried(root, mark) : null;
    if (carried) {
      const held = readMeta(root, dir);
      const own = normalizeTags(changesSince(held, reached(held, carried)).own);
      const listed = findPage(db, twin);
      const written = tagsNow(db, root, twin);
      if (own.some((t) => !listed.tags.includes(t) || !written.includes(t))) {
        passedOn = twin;
        setIndexedTags(db, twin, writeTags(root, listed, own));
        return null;
      }
    }
    removeIndexed(db, meta.id);
    if (existsSync(join(root, dir))) renameSync(join(root, dir), join(root, dropped));
    return twin;
  });
  const run = (): string | null => {
    passedOn = null;
    try {
      const twin = list.immediate();
      if (passedOn) tagged = passedOn;
      return twin;
    } catch (err) {
      if (existsSync(join(root, dropped))) renameSync(join(root, dropped), join(root, dir));
      if (saver !== "here" || !passedOn || isBusy(err)) throw err;
      untaggable = true;
      return null;
    }
  };
  let twin = run();
  while (passedOn) twin = run();
  eraseQuietly(root, dropped);
  return twin ? { twin, tagged: tagged === twin } : { twin: null, page: page! };
}

function clearWork(folder: string): void {
  for (const name of readdirSync(folder)) {
    if (!name.startsWith(".page-archiver-")) continue;
    try {
      rmSync(join(folder, name), { recursive: true, force: true });
    } catch {
      continue;
    }
  }
}

function settleSave(db: Database.Database, root: string, name: string, id: string, pid: number): void {
  const dir = markedFolder(root, name, id);
  const running = isRunning(pid);
  if (dir && existsSync(join(root, dir, META_FILE))) {
    const meta = readToSettle(dir, () => readMeta(root, dir));
    refuseIfAnother(db, root, dir, id, meta);
    readToSettle(dir, () => readCaptureFolder(root, dir));
    if (!running) clearWork(join(root, dir));
    listSaved(db, root, dir, meta, name, running ? "running" : "gone");
  } else if (running) return;
  eraseMark(root, name);
}

function oldestFirst(root: string, marks: Mark[]): Mark[] {
  const capturedAt = ({ name, id }: Mark): string => {
    try {
      return readMeta(root, markedFolder(root, name, id)!).capturedAt;
    } catch {
      return "";
    }
  };
  const keyed = marks.map((mark) => ({ mark, key: `${capturedAt(mark)} ${mark.id}` }));
  return keyed.sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ mark }) => mark);
}

export function settleSaves(db: Database.Database, root: string): Skipped[] {
  let busy: unknown = null;
  eraseOrphans(root);
  return oldestFirst(root, listMarked(root, "saving")).flatMap(({ name, id, stamp: pid }) => {
    try {
      if (busy) throw busy;
      settleSave(db, root, name, id, pid);
      return [];
    } catch (err) {
      if (isBusy(err)) busy = err;
      if (!existsSync(join(root, name)) || isRunning(pid)) return [];
      return [{ dir: name, reason: `a save that did not finish: ${firstLine(err)}` }];
    }
  });
}
