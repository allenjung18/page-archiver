import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARCHIVE_FILE } from "./archive.ts";
import { claim, closeWork, EARLIER, heldIn, leftovers, lookIn, openWork, release, UNFINISHED_META, type Held, type Work } from "./capture-folder.ts";
import type { Archive } from "./capture.ts";
import { MHTML_FILE } from "./extras/mhtml.ts";
import { READER_FILE } from "./extras/reader.ts";
import { PDF_FILE, PNG_FILE } from "./extras/shot.ts";
import { firstLine } from "./frames.ts";
import { META_FILE, serializeMeta } from "./meta.ts";

type CaptureFiles = NonNullable<Archive["files"]>;
type Moves = Array<[from: string, to: string]>;
type Written = Array<[kind: keyof CaptureFiles, name: string]>;

const unfinished = (name: string): string => (name === META_FILE ? UNFINISHED_META : name);

export async function writeCapture(dir: string, archive: Archive, before: Held = lookIn(dir)): Promise<CaptureFiles> {
  const work = await openWork(dir);
  const moved: Moves = [];
  let written: Written;
  let left: string[];
  let cutOff: boolean;
  try {
    written = await writeFiles(work.own, archive);
    await claim(dir, work);
    const held = heldIn(dir);
    cutOff = held.cutOff;
    if (held.id !== before.id) throw new Error(`not saved: another save wrote to ${dir} while this one ran, and what it saved stays`);
    left = leftovers(dir).map((name) => join(dir, name));
    await replace(dir, work.at, held.names, written, moved);
  } catch (err) {
    await putBack(dir, work, moved, err);
    await closeWork(work);
    throw err;
  }
  const unlisted = join(dir, UNFINISHED_META);
  await (cutOff ? rename(unlisted, join(work.at, EARLIER, META_FILE)) : rm(unlisted, { force: true })).catch(() => undefined);
  await closeWork(work, cutOff);
  if (existsSync(work.at)) left.push(work.at);
  for (const folder of left) archive.warnings.push(`${folder} was left after a save that was cut off and can hold files of an earlier capture: look in it, then delete it`);
  return Object.fromEntries(written.map(([kind, name]) => [kind, join(dir, name)])) as unknown as CaptureFiles;
}

async function replace(dir: string, work: string, earlier: string[], written: Written, moved: Moves): Promise<void> {
  const move = async (from: string, to: string) => {
    await rename(from, to);
    moved.push([from, to]);
  };
  await mkdir(join(work, EARLIER));
  for (const name of earlier) await move(join(dir, name), join(work, EARLIER, name));
  for (const [, name] of written) await move(join(work, unfinished(name)), join(dir, name));
}

async function putBack(dir: string, work: Work, moved: Moves, err: unknown): Promise<void> {
  try {
    for (const [from, to] of moved.reverse()) await rename(to, from);
  } catch (left) {
    await release(work).catch(() => undefined);
    throw new Error(`${firstLine(err)}; the earlier capture could not be put back (${firstLine(left)}): its files are in ${join(work.at, EARLIER)} and ${dir}`, { cause: err });
  }
}

async function writeFiles(dir: string, archive: Archive): Promise<Written> {
  const written: Written = [];
  const put = async (kind: keyof CaptureFiles, name: string, data: string | Buffer) => {
    await writeFile(join(dir, unfinished(name)), data, { encoding: "utf8", flush: true });
    written.push([kind, name]);
  };
  await put("archive", ARCHIVE_FILE, archive.html);
  if (archive.reader) await put("reader", READER_FILE, archive.reader.html);
  if (archive.mhtml !== undefined) await put("mhtml", MHTML_FILE, archive.mhtml);
  if (archive.png) await put("png", PNG_FILE, archive.png);
  if (archive.pdf) await put("pdf", PDF_FILE, archive.pdf);
  await put("meta", META_FILE, serializeMeta(archive.meta));
  return written;
}
