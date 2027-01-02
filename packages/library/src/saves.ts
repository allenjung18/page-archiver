import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { META_FILE, normalizeTags, serializeMeta, type PageMeta } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { indexEntry, removeIndexed, setIndexedTags } from "./db.ts";
import { listedTwin, refuseIfAnother } from "./deletes.ts";
import { causeOf, CopyLeftError, firstLine, isBusy, readToSettle, REINDEX_AGAIN } from "./errors.ts";
import { isIndexFault } from "./index-file.ts";
import { pathIn, readCaptureFolder, readListableMeta, readMeta, withMeta, type Skipped } from "./layout.ts";
import { mayBeAway } from "./left-out.ts";
import { isAcrossDisks, moveBack, isReached } from "./linked-folders.ts";
import { carriedName, markName, type Mark } from "./mark-names.ts";
import { eraseMark, eraseMarked, eraseOrphans, eraseQuietly, folderEnding, isRunning, isUnderWay, listMarked, markedFolder, readCarried, writeCarried, writeStaged, type Carried, type Given, type TagChange } from "./marks.ts";
import { findPage, type PageRecord } from "./search.ts";
import { reading } from "./shape.ts";
import { heldMeta, writeTags } from "./tags.ts";
import { isWhole, LATEST, isLaterVersionOf, previousVersion, type VersionRef } from "./versions.ts";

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

const isWaiting = (root: string, dir: string, staged: string): boolean => existsSync(join(root, dir, staged));

function reached(root: string, dir: string, meta: PageMeta, { next, ...carried }: Carried): Carried {
  if (!next) return carried;
  const { staged, ...change } = next;
  const holds = staged ? !isWaiting(root, dir, staged) : isSameList(meta.tags, change.had);
  return holds ? { ...carried, ...change } : carried;
}

function changesSince(meta: PageMeta, { had, own, lost }: TagChange): Pick<TagChange, "own" | "lost"> {
  const gone = [...had, ...own, ...lost].filter((t) => !meta.tags.includes(t));
  const since = meta.tags.filter((t) => !had.includes(t));
  return { own: [...since, ...own].filter((t) => !gone.includes(t)), lost: gone };
}

function carryOver(db: Database.Database, root: string, dir: string, mark: string, saver: Saver): void {
  const carried = readCarried(root, mark);
  if (!carried) return;
  const { from, fromDir, fromAt, fromLatest } = carried;
  const began = reading(db, () => db.prepare("SELECT id, captured_at AS capturedAt FROM pages WHERE id = ?").get(from)) as Omit<VersionRef, "version"> | undefined;
  const isAway = from !== null && !began && (mayBeAway(root, fromDir) || folderEnding(root, from) || mayBeAway(root, fromDir));
  const meta = readMeta(root, dir);
  const prev = previousVersion(db, meta.url, meta.capturedAt, meta.id, { isWhole: isWhole(meta), id: meta.id });
  const near = began?.capturedAt === meta.capturedAt ? began : saver === "here" ? previousVersion(db, meta.url, meta.capturedAt, meta.id) : prev;
  const latest = fromLatest && saver !== "gone" ? previousVersion(db, meta.url, LATEST, meta.id) : null;
  const source = latest ?? (began && began.capturedAt > meta.capturedAt ? began : near);
  const isAfter = (version: { capturedAt: string } | null | undefined) => !isAway || (version?.capturedAt ?? "") > (fromAt ?? LATEST);
  if (!isAfter(source)) return;
  const base = reached(root, dir, meta, carried);
  const now = source ? [...tagsNow(db, root, source.id), ...(isAway && !isLaterVersionOf(db, source.id, from) ? base.had : [])] : [];
  const { own, lost } = changesSince(meta, base);
  const tags = normalizeTags([...now, ...own]).filter((t) => !lost.includes(t));
  if (isAfter(prev)) {
    if (prev) meta.versionOf = prev.id;
    else delete meta.versionOf;
  }
  const next = { had: tags, own, lost };
  writeStaged(join(root, dir, META_FILE), serializeMeta({ ...meta, tags }), (staged) => {
    writeCarried(root, mark, { ...base, next: { ...next, staged } });
    if (carried.next?.staged) eraseQuietly(root, join(dir, carried.next.staged));
  });
  writeCarried(root, mark, { ...next, given: carried.given, from, fromDir, fromAt, fromLatest });
}

function eraseDue(db: Database.Database, root: string, given: Given | undefined): void {
  if (!given?.due) return;
  try {
    const dir = db.prepare("SELECT dir FROM pages WHERE id = ?").pluck().get(given.to) as string | undefined;
    if (dir) rmSync(pathIn(root, dir, given.due.staged), { force: true });
  } catch {
    return;
  }
}

export function endSave(db: Database.Database, root: string, dir: string | null, mark: string): void {
  const carried = readCarried(root, mark);
  try {
    eraseMark(root, mark);
  } catch (err) {
    const left = [mark, carriedName(mark)].filter((name) => existsSync(join(root, name)));
    throw new Error(`${left.join(" and ") || mark} could not be erased (${causeOf(err)})`, { cause: err });
  }
  eraseDue(db, root, carried?.given);
  if (dir && carried?.next?.staged) eraseQuietly(root, join(dir, carried.next.staged));
}

function wasGiven(root: string, mark: string, twin: string): boolean {
  const given = readCarried(root, mark)?.given;
  return given?.to === twin && !given.due;
}

interface Gift {
  isDue: boolean;
  give: () => void;
  keep: () => void;
}

function giftTo(db: Database.Database, root: string, dir: string, mark: string, twin: string): Gift | null {
  const carried = readCarried(root, mark);
  if (!carried) return null;
  const held = readMeta(root, dir);
  const own = normalizeTags(changesSince(held, reached(root, dir, held, carried)).own);
  const listed = findPage(db, twin);
  const written = tagsNow(db, root, twin);
  const before = carried.given?.to === twin ? carried.given : null;
  const pending = before?.due;
  const given = [...(before?.tags ?? []), ...(pending && !isWaiting(root, listed.dir, pending.staged) ? pending.tags : [])];
  const due = own.filter((t) => !given.includes(t));
  const record = (change: Omit<Given, "to">) => {
    writeCarried(root, mark, { ...carried, given: { to: twin, ...change } });
    eraseDue(db, root, carried.given);
  };
  return {
    isDue: !isSameList(listed.tags, written) || due.some((t) => !written.includes(t)),
    give() {
      const tags = writeTags(root, listed, due, [], (path, text) => writeStaged(path, text, (staged) => record({ tags: given, due: { tags: due, staged } })));
      setIndexedTags(db, twin, tags);
    },
    keep() {
      if (due.length || pending) record({ tags: [...given, ...due] });
    },
  };
}

function returnCopy(root: string, dropped: string, dir: string, saver: Saver, { twin, isTagged }: { twin: string; isTagged: boolean }, err: unknown): void {
  try {
    moveBack(root, dropped, dir, `, ${REINDEX_AGAIN}`);
  } catch (left) {
    const reason = firstLine(left);
    const why = saver === "here" ? `${reason.split("; ")[0]}. There is nothing to put right: the next command erases the copy, ${dropped}` : reason;
    throw new CopyLeftError(twin, isTagged, `${firstLine(err)}; ${dir} is a copy of a page that is in the library already, and is not back in its place: ${why}`, { cause: left });
  }
}

type Listing = { twin: string; tagged: boolean } | { twin: null; page: PageRecord };

export function listSaved(db: Database.Database, root: string, dir: string, meta: PageMeta, mark: string, saver: Saver): Listing {
  const dropped = markName("deleted", meta.id, Date.now());
  const entry = existsSync(join(root, dir, META_FILE)) ? readCaptureFolder(root, dir) : null;
  let page: PageRecord | null = null;
  let passedOn: string | null = null;
  let tagged = false;
  let untaggable = false;
  let isKept = false;
  let copied = "";
  const list = db.transaction(() => {
    const twin = isKept ? null : listedTwin(db, root, meta, dir);
    if (!twin) {
      carryOver(db, root, dir, mark, saver);
      const listed = entry ? withMeta(root, entry, readListableMeta(root, dir)) : readCaptureFolder(root, dir);
      indexEntry(db, listed);
      meta.tags = listed.meta.tags;
      if (listed.meta.versionOf) meta.versionOf = listed.meta.versionOf;
      else delete meta.versionOf;
      page = findPage(db, meta.id);
      return null;
    }
    const isHere = isReached(root, `${dir}/${META_FILE}`, `, ${REINDEX_AGAIN}`);
    const gift = !untaggable && isHere ? giftTo(db, root, dir, mark, twin) : null;
    if (gift?.isDue) {
      passedOn = twin;
      gift.give();
      return null;
    }
    tagged = gift !== null || (!isHere && wasGiven(root, mark, twin));
    try {
      gift?.keep();
    } catch (err) {
      if (saver !== "here") throw err;
    }
    copied = twin;
    removeIndexed(db, meta.id);
    if (isReached(root, dir, `, ${REINDEX_AGAIN}`)) renameSync(join(root, dir), join(root, dropped));
    return twin;
  });
  const run = (): string | null => {
    passedOn = null;
    try {
      return list.immediate();
    } catch (err) {
      if (isAcrossDisks(err)) {
        isKept = true;
        return list.immediate();
      }
      if (existsSync(join(root, dropped))) returnCopy(root, dropped, dir, saver, { twin: copied, isTagged: tagged }, err);
      if (saver !== "here" || !passedOn || isBusy(err)) throw err;
      untaggable = true;
      return null;
    }
  };
  let twin = run();
  while (passedOn) twin = run();
  eraseQuietly(root, dropped);
  return twin ? { twin, tagged } : { twin: null, page: page! };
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

function settleSave(db: Database.Database, root: string, name: string, id: string, pid: number): Skipped | null {
  const dir = markedFolder(root, name, id);
  const running = isRunning(pid);
  let isListed = false;
  if (dir && isReached(root, `${dir}/${META_FILE}`, `, ${REINDEX_AGAIN}`)) {
    const meta = readToSettle(dir, () => readMeta(root, dir));
    refuseIfAnother(db, root, dir, id, meta);
    readToSettle(dir, () => readCaptureFolder(root, dir));
    if (!running) clearWork(join(root, dir));
    const { twin } = listSaved(db, root, dir, meta, name, running ? "running" : "gone");
    if (twin && running && isUnderWay(name, pid)) {
      eraseMarked(root, name);
      return null;
    }
    isListed = true;
  } else if (running) return null;
  try {
    endSave(db, root, dir, name);
    return null;
  } catch (err) {
    const left = `${isListed ? "its page is in the list, but " : ""}${firstLine(err)}; put that right, ${REINDEX_AGAIN}`;
    if (!running) throw new Error(left, { cause: err });
    return { dir: existsSync(join(root, name)) ? name : carriedName(name), reason: `${left} (stop pa serve first, if it runs)` };
  }
}

function oldestFirst(root: string, marks: Mark[]): Mark[] {
  const place = ({ name, id }: Mark): string => {
    try {
      const meta = readMeta(root, markedFolder(root, name, id)!);
      return `${meta.capturedAt} ${isWhole(meta) ? 1 : 0}`;
    } catch {
      return "";
    }
  };
  const keyed = marks.map((mark) => ({ mark, key: `${place(mark)} ${mark.id}` }));
  return keyed.sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ mark }) => mark);
}

export function settleSaves(db: Database.Database, root: string): Skipped[] {
  let busy: unknown = null;
  const unsettled = oldestFirst(root, listMarked(root, "saving")).flatMap(({ name, id, stamp: pid }) => {
    try {
      if (busy) throw busy;
      return settleSave(db, root, name, id, pid) ?? [];
    } catch (err) {
      if (isIndexFault(err)) throw err;
      if (isBusy(err)) busy = err;
      if (!existsSync(join(root, name)) || isRunning(pid)) return [];
      return [{ dir: name, reason: `a save that did not finish: ${firstLine(err)}` }];
    }
  });
  const named = new Set(unsettled.map(({ dir }) => dir));
  return [...unsettled, ...eraseOrphans(root).filter(({ dir }) => !named.has(dir))];
}
