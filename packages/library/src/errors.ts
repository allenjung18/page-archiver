export class AlreadySavedError extends Error {
  readonly id: string;
  constructor(id: string, untagged?: unknown) {
    super(`already in the library as ${id}${untagged === undefined ? "" : `; ${tagsNote(untagged)}`}`, { cause: untagged });
    this.id = id;
  }
}

export type LibraryErrorKind =
  | "saved-unlisted"
  | "save-gone"
  | "save-unerased"
  | "tags-unlisted"
  | "tag-refused"
  | "tag-unreadable"
  | "page-misplaced"
  | "delete-unreadable"
  | "delete-saving"
  | "delete-many"
  | "delete-elsewhere"
  | "delete-mislabelled"
  | "delete-undone"
  | "delete-unfinished"
  | "delete-unerased";

export class LibraryError extends Error {
  readonly kind: LibraryErrorKind;
  constructor(kind: LibraryErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

const tagsNote = (untagged: unknown): string => (untagged instanceof LibraryError && untagged.kind === "tags-unlisted" ? "" : "tagging it failed: ") + firstLine(untagged);

export const firstLine = (err: unknown): string => (err as Error).message.split("\n")[0]!;

export const causeOf = (err: unknown): string => firstLine(err).replace(/, \w+ '.*$/, "");

export const isBusy = (err: unknown): boolean => String((err as { code?: unknown } | undefined)?.code ?? "").startsWith("SQLITE_BUSY");

export const DELETE_AGAIN = "then delete the page again";
export const REINDEX_AGAIN = "then run pa reindex again";
export const MOVE_OUT = "move it out of the library";
export const REPAIR = `repair it or ${MOVE_OUT}`;

export const uncheckable = (dir: string, err: unknown): string => `${dir} cannot be checked (${firstLine(err)})`;

export function readToSettle<T>(dir: string, read: () => T): T {
  try {
    return read();
  } catch (err) {
    throw new Error(`${uncheckable(dir, err)}; ${REPAIR}, ${REINDEX_AGAIN}`, { cause: err });
  }
}
