import type { Chrome, Tab } from "./chrome.ts";
import { samePage, SERVER_KEY, type SaveMessage, type SaveResult, type Status, type StatusMessage } from "./protocol.ts";
import { DEFAULT_SERVER, normalizeServer } from "./server.ts";

declare const chrome: Chrome;

export function parseTags(text: string): string[] {
  return [...new Set(text.split(",").map((t) => t.trim()).filter(Boolean))];
}

export function describe(result: SaveResult, shownUrl = result.url): string {
  const notes = result.kind !== "failed" && result.warnings.length ? ` (${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"})` : "";
  const page = result.url && !samePage(result.url, shownUrl) ? `${result.url}: ` : "";
  const lost = result.kind !== "failed" && result.lostTags?.length ? result.lostTags.join(", ") : "";
  switch (result.kind) {
    case "saved":
      return `${page}Saved ✓${notes}${lost ? `. Tags not saved: ${lost}. Add them in the library` : ""}`;
    case "downloaded":
      return `${page}Downloaded ${result.filename.split("/").pop()} instead: ${result.reason}${notes}${lost ? `. The file does not hold the tags: ${lost}` : ""}`;
    case "failed":
      return `${page}${result.unsure ? "Perhaps not saved" : "Not saved"}: ${result.error}${result.unsure ? ". Look in the library before you save it again" : ""}`;
  }
}

const askStatus = (tabId: number, wait: boolean) => chrome.runtime.sendMessage({ type: "page-archiver:status", tabId, wait } satisfies StatusMessage) as Promise<Status>;

async function requestSave(tab: Tab & { id: number }, tags: string[]): Promise<SaveResult> {
  const clicked = Date.now();
  const message: SaveMessage = { type: "page-archiver:save", tabId: tab.id, tags };
  let error = "the extension's service worker did not answer";
  try {
    const result = (await chrome.runtime.sendMessage(message)) as SaveResult | undefined;
    if (result) return result;
  } catch (err) {
    error = (err as Error).message;
  }
  const told = await askStatus(tab.id, true).then((s) => [s.page, ...s.others], () => []);
  const record = told.find((r) => r && r.kind !== "saving" && r.since >= clicked && samePage(r.url, tab.url ?? ""));
  return record && record.kind !== "saving" ? record : { kind: "failed", url: tab.url ?? "", error };
}

async function targetTab(): Promise<Tab | undefined> {
  const param = new URLSearchParams(location.search).get("tab");
  if (param && /^\d+$/.test(param)) return chrome.tabs.get(Number(param));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function main(): Promise<void> {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const page = $<HTMLParagraphElement>("page");
  const tagsInput = $<HTMLInputElement>("tags");
  const saveButton = $<HTMLButtonElement>("save");
  const status = $<HTMLParagraphElement>("status");
  const open = $<HTMLButtonElement>("open");
  const server = $<HTMLInputElement>("server");

  const tab = await targetTab();
  const savable = tab?.id !== undefined && /^https?:\/\//i.test(tab.url ?? "");
  page.textContent = tab?.title || tab?.url || "";
  page.title = tab?.url ?? "";
  let clicked = false;
  let current = "";
  const earlier = new Set<string>();
  const say = (text: string, kind?: SaveResult["kind"]) => {
    current = text;
    status.textContent = [...earlier, text].filter(Boolean).join(" — ");
    if (kind) status.dataset["kind"] = kind;
    else delete status.dataset["kind"];
  };
  const show = (result: SaveResult) => {
    say(describe(result, tab?.url), result.kind);
    open.hidden = result.kind !== "saved";
    if (result.kind === "saved") open.onclick = () => void chrome.tabs.create({ url: result.libraryUrl });
  };
  if (!savable) {
    saveButton.disabled = true;
    say("Only http and https pages can be saved.");
  }

  const showEarlier = async (tabId: number, wait: boolean): Promise<void> => {
    const { page, others } = await askStatus(tabId, wait);
    for (const other of others) earlier.add(describe(other, tab?.url));
    if (clicked || !page) return say(current, status.dataset["kind"] as SaveResult["kind"] | undefined);
    if (page.kind !== "saving") return show(page);
    say("Saving…");
    if (!wait) await showEarlier(tabId, true);
  };
  if (tab?.id !== undefined) void showEarlier(tab.id, false).catch(() => undefined);

  const stored = (await chrome.storage.local.get(SERVER_KEY))[SERVER_KEY];
  server.value = typeof stored === "string" && stored ? stored : DEFAULT_SERVER;
  $<HTMLFormElement>("server-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const value = normalizeServer(server.value);
    if (!value) {
      server.setCustomValidity("An http:// address, such as " + DEFAULT_SERVER);
      server.reportValidity();
      return;
    }
    server.setCustomValidity("");
    server.value = value;
    void chrome.storage.local.set({ [SERVER_KEY]: value });
  });

  saveButton.addEventListener("click", async () => {
    if (!savable) return;
    clicked = true;
    saveButton.disabled = true;
    open.hidden = true;
    say("Saving…");
    show(await requestSave({ ...tab, id: tab.id! }, parseTags(tagsInput.value)));
    saveButton.disabled = false;
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) void main();
