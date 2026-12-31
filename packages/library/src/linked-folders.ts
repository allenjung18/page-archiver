import { lstatSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DELETE_AGAIN, LibraryError, MOVE_OUT } from "./errors.ts";
import { mayBeIndex } from "./index-file.ts";
import { DB_FILE, isCaptureDir, isDir } from "./layout.ts";

const LEVELS = [/^\d{4}$/, /^\d{2}$/, /^[^.]/];
const MONTH_DIR = /[\\/]\d{4}[\\/]\d{2}$/;

export function isThere(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") return false;
    throw err;
  }
}

const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();

function brokenLink(root: string, dir = "", [pattern, ...deeper] = LEVELS): string | null {
  if (!pattern) return null;
  for (const name of readdirSync(join(root, dir)).filter((n) => pattern.test(n))) {
    const inner = dir ? `${dir}/${name}` : name;
    const path = join(root, inner);
    const broken = isDir(path) ? brokenLink(root, inner, deeper) : isLink(path) && !isThere(path) && inner;
    if (broken) return broken;
  }
  return null;
}

export function refuseBrokenLink(root: string): void {
  const link = brokenLink(root);
  if (link) throw new LibraryError("delete-unreadable", `${link} is a link to a folder that is not there, and may hold the page: not deleted; connect its disk, or repair or remove the link, ${DELETE_AGAIN}`);
}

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
  if (isCaptureDir(dir) && isInAnotherLibrary(root, dir)) {
    throw new LibraryError("delete-elsewhere", `${dir} is in another library, through a link: not deleted; delete the page there, or remove the link, ${DELETE_AGAIN}`);
  }
  try {
    renameSync(join(root, dir), join(root, trash));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    throw new LibraryError("delete-elsewhere", `${dir} is on another disk than the library: not deleted; ${MOVE_OUT}, ${DELETE_AGAIN}`, { cause: err });
  }
}
