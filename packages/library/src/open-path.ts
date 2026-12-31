import { LibraryError, uncheckable } from "./errors.ts";
import { pathIn, readMeta, RELISTED } from "./layout.ts";

export function openPathIn(root: string, page: { id: string; dir: string }, file: string): string {
  const path = pathIn(root, page.dir, file);
  let held: string;
  try {
    held = readMeta(root, page.dir).id;
  } catch (err) {
    if (page.dir.endsWith(`-${page.id}`)) return path;
    throw new LibraryError("page-misplaced", `${uncheckable(page.dir, err)}, and its name is not that of page ${page.id}; ${RELISTED}`, { cause: err });
  }
  if (held !== page.id) throw new LibraryError("page-misplaced", `${page.dir} holds page ${held}, not ${page.id}; ${RELISTED}`);
  return path;
}
