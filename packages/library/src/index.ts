export { libraryAround, libraryKeeping } from "./around.ts";
export { ensureIndex, indexEntry, openIndex, rebuildIndex, removeIndexed, SCHEMA_VERSION, setIndexedTags, type Index, type RebuildReport } from "./db.ts";
export { AlreadySavedError, isBusy, LibraryError, type LibraryErrorKind } from "./errors.ts";
export {
  captureFolder,
  DB_FILE,
  DEFAULT_LIBRARY_DIR,
  LIBRARY_ENV,
  listCaptureFolders,
  readCaptureFolder,
  resolveLibraryDir,
  scanLibrary,
  slugify,
  type FolderEntry,
  type Skipped,
} from "./layout.ts";
export { openLibrary, type ImportFileOptions, type ImportHtmlOptions, type Library, type LibraryOptions, type PageAndVersions, type SaveOptions } from "./library.ts";
export { findPage, listFacets, listPages, QueryError, searchPages, toFtsQuery, type Facet, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
export { IndexVersionError } from "./shape.ts";
export { archiveText, MAX_TEXT, readerText } from "./text.ts";
export { LATEST, previousVersion, urlKey, versionsOf, type VersionRef } from "./versions.ts";
