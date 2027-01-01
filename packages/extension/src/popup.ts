import { listedUrl } from "@page-archiver/core/portable";
import type { Chrome, Tab } from "./chrome.ts";
import { leftOnDisk, samePage, SERVER_KEY, type SaveMessage, type SaveResult, type Seen, type SeenMessage, type Status, type StatusMessage } from "./protocol.ts";
import { DEFAULT_SERVER, normalizeServer } from "./server.ts";

declare const chrome: Chrome;

export function parseTags(text: string): string[] {
  return [...new Set(text.split(",").map((t) => t.trim()).filter(Boolean))];
}

function printed(warnings: readonly string[]): string {
  return warnings
    .map((w) => `. ${w.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]+/gu, " ")}`)
    .join("");
}

export function describe(result: SaveResult, shownUrl = result.url): string {
  const notes = result.kind !== "failed" && result.warnings.length ? ` (${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"})` : "";
  const page = result.url && !samePage(result.url, shownUrl) ? `${listedUrl(result.url)}: ` : "";
  const lost = result.kind !== "failed" && result.lostTags?.length ? result.lostTags.join(", ") : "";
  const left = result.kind !== "failed" ? printed(leftOnDisk(result.warnings)) : "";
  switch (result.kind) {
    case "saved":
      return `${page}Saved ✓${notes}${lost ? `. Tags not saved: ${lost}. Add them in the library` : ""}${left}`;
    case "downloaded":
      return `${page}Downloaded ${result.filename.split(/[\\/]/).pop()} instead: ${result.reason}${notes}${lost ? `. The file does not hold the tags: ${lost}` : ""}`;
    case "failed":
      return `${page}${result.look ? "Perhaps not saved" : "Not saved"}: ${result.error}${result.look ? `. Look in ${result.look} before you save it again` : ""}`;
  }
}

const MOST_COMPARED = 500;

function afterHost(address: string): string {
  const path = address.replace(/^(?:view-source:)?(?:https?:\/\/)?[^/?#]*/i, "");
  const bytes = Array.from(new TextEncoder().encode(path), (byte) => String.fromCharCode(byte)).join("");
  return bytes.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).slice(0, MOST_COMPARED);
}

function shownTitle({ title = "", url = "" }: Tab): string {
  const listed = listedUrl(url);
  const isUrl = listed !== url && afterHost(title) === afterHost(url);
  return isUrl ? listed : title || listed;
}

const askStatus = (tabId: number, wait: boolean) => chrome.runtime.sendMessage({ type: "page-archiver:status", tabId, wait } satisfies StatusMessage) as Promise<Status>;

function seen(tabId: number | undefined, told: Seen[]): void {
  if (tabId === undefined || !told.length) return;
  void chrome.runtime.sendMessage({ type: "page-archiver:seen", tabId, seen: told.map(({ url, since }) => ({ url, since })) } satisfies SeenMessage).catch(() => undefined);
}

async function requestSave(tab: Tab & { id: number }, tags: string[]): Promise<{ result: SaveResult; others: Status["others"] }> {
  const clicked = Date.now();
  const message: SaveMessage = { type: "page-archiver:save", tabId: tab.id, url: tab.url ?? "", tags, incognito: tab.incognito };
  let error = "the extension's service worker did not answer";
  try {
    const result = (await chrome.runtime.sendMessage(message)) as SaveResult | undefined;
    if (result) return { result, others: [] };
  } catch (err) {
    error = (err as Error).message;
  }
  const { page, others } = await askStatus(tab.id, true).catch((): Status => ({ page: null, others: [] }));
  const ended = [page, ...others].find((r) => r && r.since >= clicked && samePage(r.url, tab.url ?? ""));
  const result: SaveResult = ended && ended.kind !== "saving" ? ended : { kind: "failed", url: tab.url ?? "", error };
  return { result, others: others.filter((r) => r !== ended) };
}

async function targetTab(): Promise<Tab | undefined> {
  const param = new URLSearchParams(location.search).get("tab");
  if (param && /^\d+$/.test(param)) return chrome.tabs.get(Number(param));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function serverSetting(form: HTMLFormElement, server: HTMLInputElement, said: HTMLElement): Promise<void> {
  const say = (text: string, kind?: SaveResult["kind"]) => {
    said.textContent = text;
    if (kind) said.dataset["kind"] = kind;
  };
  server.addEventListener("input", () => {
    server.setCustomValidity("");
    say("");
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    say("");
    const value = normalizeServer(server.value);
    if (!value) {
      server.setCustomValidity("An http:// address, such as " + DEFAULT_SERVER);
      server.reportValidity();
      return;
    }
    server.value = value;
    try {
      await chrome.storage.local.set({ [SERVER_KEY]: value });
      say("Set ✓", "saved");
    } catch (err) {
      say(`Not set: ${(err as Error).message}`, "failed");
    }
  });
  return chrome.storage.local.get(SERVER_KEY).then(({ [SERVER_KEY]: stored }) => {
    if (server.value) return;
    server.value = typeof stored === "string" && stored ? stored : DEFAULT_SERVER;
    server.setCustomValidity("");
  });
}

async function main(): Promise<void> {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const page = $<HTMLParagraphElement>("page");
  const tagsInput = $<HTMLInputElement>("tags");
  const saveButton = $<HTMLButtonElement>("save");
  const status = $<HTMLParagraphElement>("status");
  const open = $<HTMLButtonElement>("open");
  const settingRead = serverSetting($<HTMLFormElement>("server-form"), $<HTMLInputElement>("server"), $("server-status"));

  const tab = await targetTab();
  const savable = tab?.id !== undefined && /^https?:\/\//i.test(tab.url ?? "");
  page.textContent = tab ? shownTitle(tab) : "";
  page.title = listedUrl(tab?.url ?? "");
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
    say("Only http and https pages can be saved.");
  }

  const tellOthers = (others: Status["others"]) => {
    for (const other of others) earlier.add(describe(other, tab?.url));
    say(current, status.dataset["kind"] as SaveResult["kind"] | undefined);
    seen(tab?.id, others);
  };
  const showEarlier = async (tabId: number, wait: boolean): Promise<void> => {
    const { page, others } = await askStatus(tabId, wait);
    tellOthers(others);
    if (clicked) return;
    if (!page) return say(wait ? "" : current);
    if (page.kind !== "saving") {
      show(page);
      return seen(tabId, [page]);
    }
    say("Saving…");
    if (!wait) await showEarlier(tabId, true);
  };
  if (tab?.id !== undefined) void showEarlier(tab.id, false).catch(() => undefined);

  await settingRead;

  saveButton.addEventListener("click", async () => {
    if (!savable) return;
    clicked = true;
    saveButton.disabled = true;
    saveButton.setAttribute("aria-busy", "true");
    open.hidden = true;
    say("Saving…");
    const { result, others } = await requestSave({ ...tab, id: tab.id! }, parseTags(tagsInput.value));
    show(result);
    tellOthers(others);
    seen(tab.id, [{ url: result.url, since: Date.now() }]);
    saveButton.disabled = false;
    saveButton.removeAttribute("aria-busy");
  });
  tagsInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) saveButton.click();
  });
  saveButton.disabled = !savable;
}

if (typeof chrome !== "undefined" && chrome.runtime?.id) void main();
