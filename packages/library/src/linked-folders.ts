import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { causeOf, DELETE_AGAIN, LibraryError, MOVE_OUT } from "./errors.ts";
import { mayBeIndex } from "./index-file.ts";
import { DB_FILE, isCaptureDir } from "./layout.ts";
import { isUnreached, unreachedFolders } from "./left-out.ts";

const MONTH_DIR = /[\\/]\d{4}[\\/]\d{2}$/;
const GONE = ["ENOENT", "ENOTDIR", "ELOOP"];

interface Barrier {
  why: string;
  remedy: string;
  toKeep?: string;
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "";
const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();
const unreadable = (dir: string, err: unknown): Barrier => ({ why: `${dir} cannot be read (${causeOf(err)})`, remedy: "put that right" });

function barrierAt(root: string, dir: string): Barrier {
  try {
    statSync(join(root, dir));
  } catch (err) {
    if (!GONE.includes(codeOf(err))) return unreadable(dir, err);
  }
  return { why: `${dir} is a link to a folder that is not there`, remedy: "connect its disk, or repair or remove the link", toKeep: "connect its disk or repair the link" };
}

function barrierTo(root: string, path: string): Barrier | null {
  const names = path.split("/");
  for (let n = 1; n <= names.length; n++) {
    const dir = names.slice(0, n).join("/");
    if (isUnreached(join(root, dir))) return barrierAt(root, dir);
  }
  return null;
}

const mayHold = ({ why, remedy }: Barrier, cause?: unknown) =>
  new LibraryError("delete-unreadable", `${why}, and may hold the page: not deleted; ${remedy}, ${DELETE_AGAIN}`, { cause });

export function refuseIfUnreached(root: string, dir: string): void {
  const barrier = barrierTo(root, dir);
  if (barrier) throw mayHold(barrier);
}

export function whileLooking<T>(root: string, look: () => T): T {
  try {
    return look();
  } catch (err) {
    const { path } = err as { path: string };
    throw mayHold(unreadable(relative(root, path), err), err);
  }
}

export function refuseIfAnyUnreached(root: string, before: readonly string[]): void {
  const [dir] = [...before, ...whileLooking(root, () => unreachedFolders(root))];
  if (dir !== undefined) throw mayHold(barrierAt(root, dir));
}

export function whyUnreached(root: string, path: string): string | null {
  const barrier = barrierTo(root, path);
  return barrier && `${barrier.why}; ${barrier.remedy}`;
}

const toKeep = (barrier: Barrier | null) => barrier && `${barrier.why}; ${barrier.toKeep ?? barrier.remedy}`;

export function whyAway(root: string, path: string): string | null {
  if (!existsSync(root)) return `${root} is not there; connect its disk`;
  return toKeep(barrierTo(root, path));
}

export function whyNoRoot(root: string): string | null {
  const path = resolve(root);
  const why = toKeep(barrierTo(dirname(path), basename(path)));
  return why && `no library in ${root}: ${why}, then run this again`;
}

function waitForFolder(root: string, path: string, next: string): void {
  const why = whyUnreached(root, path);
  if (why) throw new Error(`${why}${next}`);
}

export function isReached(root: string, path: string, next: string): boolean {
  if (existsSync(join(root, path))) return true;
  waitForFolder(root, path, next);
  return existsSync(join(root, path));
}

export function moveBack(root: string, name: string, dir: string, next = ""): void {
  waitForFolder(root, dir, next);
  try {
    mkdirSync(dirname(join(root, dir)), { recursive: true });
    renameSync(join(root, name), join(root, dir));
  } catch (err) {
    const why = isAcrossDisks(err) ? `${dir} is on another disk than the library; move ${name} to ${dir}` : `${name} cannot be moved to ${dir} (${causeOf(err)}); put that right`;
    throw new Error(`${why}${next}`, { cause: err });
  }
}

export const isAcrossDisks = (err: unknown): boolean => codeOf(err) === "EXDEV";

function isSameFolder(a: string, b: string): boolean {
  const [one, other] = [statSync(a), statSync(b)];
  return one.dev === other.dev && one.ino === other.ino;
}

function targetOf(link: string): string {
  const target = readlinkSync(link);
  return isAbsolute(target) ? target : `${dirname(link)}/${target}`;
}

function isInAnotherLibrary(root: string, dir: string): boolean {
  let path = join(root, dirname(dir));
  for (;;) {
    const above = realpathSync.native(dirname(dirname(path)));
    const year = join(above, basename(dirname(path)));
    const month = join(year, basename(path));
    if (MONTH_DIR.test(month) && !isSameFolder(above, root) && mayBeIndex(join(above, DB_FILE))) return true;
    if (isLink(year)) path = `${targetOf(year)}/${basename(month)}`;
    else if (isLink(month)) path = targetOf(month);
    else return false;
  }
}

export function moveAside(root: string, dir: string, trash: string): void {
  try {
    if (isCaptureDir(dir) && isInAnotherLibrary(root, dir)) {
      throw new LibraryError("delete-elsewhere", `${dir} is in another library, through a link: not deleted; delete the page there, or remove the link, ${DELETE_AGAIN}`);
    }
    renameSync(join(root, dir), join(root, trash));
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    if (!isAcrossDisks(err)) {
      refuseIfUnreached(root, dir);
      throw new LibraryError("delete-unmoved", `${dir} cannot be moved to the top folder of the library (${causeOf(err)}): not deleted; put that right, ${DELETE_AGAIN}`, { cause: err });
    }
    throw new LibraryError("delete-elsewhere", `${dir} is on another disk than the library: not deleted; ${MOVE_OUT}, ${DELETE_AGAIN}`, { cause: err });
  }
}
