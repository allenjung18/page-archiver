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
  | "save-unreached"
  | "save-untagged"
  | "save-tags-unlisted"
  | "tags-unlisted"
  | "tag-refused"
  | "tag-unreadable"
  | "page-misplaced"
  | "delete-unreadable"
  | "delete-saving"
  | "delete-many"
  | "delete-elsewhere"
  | "delete-mislabelled"
  | "delete-unmoved"
  | "delete-undone"
  | "delete-unfinished"
  | "delete-unerased";

export class LibraryError extends Error {
  readonly kind: LibraryErrorKind;
  readonly isAway: boolean;
  constructor(kind: LibraryErrorKind, message: string, options?: ErrorOptions & { isAway?: boolean }) {
    super(message, options);
    this.kind = kind;
    this.isAway = options?.isAway ?? false;
  }
}

export class CopyLeftError extends LibraryError {
  readonly twin: string;
  readonly isTagged: boolean;
  constructor(twin: string, isTagged: boolean, message: string, options: ErrorOptions) {
    super("save-gone", message, options);
    this.twin = twin;
    this.isTagged = isTagged;
  }
}

export function withTagsOf(copy: CopyLeftError, { cause }: AlreadySavedError): LibraryError {
  if (cause === undefined) return copy;
  const isSaved = cause instanceof LibraryError && cause.kind === "tags-unlisted";
  const note = isSaved ? firstLine(cause) : `its tags were not added to page ${copy.twin} (${firstLine(cause)}): once that is put right, add them there`;
  return new LibraryError(isSaved ? "save-tags-unlisted" : "save-untagged", `${copy.message}; ${note}`, { cause: copy });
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
