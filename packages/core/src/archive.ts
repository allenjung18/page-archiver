export const ARCHIVE_FILE = "archive.html";

export const ARCHIVE_CSP = [
  "default-src 'none'",
  "img-src data:",
  "style-src 'unsafe-inline' data:",
  "font-src data:",
  "media-src data:",
  "frame-src about:",
  "form-action 'none'",
  "base-uri 'none'",
  "sandbox allow-scripts",
].join("; ");

export const TOOL_NAME = "page-archiver";
export const TOOL_VERSION = "0.1.0";
