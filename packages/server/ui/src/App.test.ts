// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PageRecord } from "./api.ts";
import { App } from "./App.tsx";

type Answer = { status: number; body: unknown };

const RESTARTED = "Kelp: pa serve was restarted, so this tab can no longer change anything: reload the page, then try again";
const version = (n: number, of: number) => ({ id: `kelp-v${n}`, url: "https://blog.example/kelp", title: "Kelp", capturedAt: `2026-0${n}-01T00:00:00Z`, version: n, versions: of, tags: ["sea"], hasReader: true }) as PageRecord;
const answerFor = (n: number, of: number): Answer => ({
  status: 200,
  body: { page: version(n, of), versions: Array.from({ length: of }, (_, i) => version(i + 1, of)) },
});

let root: Root;
let box: HTMLElement;
let answers: Record<string, Answer | Promise<Answer>>;
let sent: Array<{ call: string; body: unknown }>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent = [];
  answers = {
    "GET /api/pages": { status: 200, body: [version(1, 1)] },
    "GET /api/facets": { status: 200, body: { sites: [], tags: [] } },
    "GET /api/pages/kelp-v1": answerFor(1, 1),
    "GET /archive/kelp-v1/original": { status: 200, body: "kelp" },
    "GET /archive/kelp-v2/original": { status: 200, body: "kelp" },
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const call = `${init.method} ${path.split("?")[0]}`;
    if (init.method !== "GET") sent.push({ call, body: init.body && JSON.parse(init.body as string) });
    const { status, body } = await (answers[call] ?? { status: 500, body: { error: `no answer for ${call}` } });
    return new Response(JSON.stringify(body), { status });
  });
  Element.prototype.scrollIntoView = () => {};
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(createElement(App)));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(box.querySelector("[data-id]")).not.toBeNull();
  });
  await press("Kelp");
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});

const button = (name: string) => [...box.querySelectorAll("button")].find((b) => (b.querySelector(".title") ?? b).textContent?.startsWith(name));
const press = (name: string) => act(async () => button(name)!.click());
const draft = () => box.querySelector<HTMLInputElement>('[aria-label="New tag"]')!;
const shownVersion = () => /version \d of \d/.exec(box.textContent ?? "")?.[0];

function type(text: string): Promise<void> {
  return act(async () => {
    draft().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(draft(), text);
    draft().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function held(call: string): (answer: Answer) => Promise<void> {
  let settle: (answer: Answer) => void;
  answers[call] = new Promise((resolve) => (settle = resolve));
  return (answer) => act(async () => settle(answer));
}

async function recaptureWith(during: () => Promise<void>, loaded: Answer = answerFor(2, 2)): Promise<void> {
  const captured = held("POST /api/pages/kelp-v1/recapture");
  const load = held("GET /api/pages/kelp-v2");
  await press("Re-capture");
  await during();
  await captured({ status: 201, body: { page: version(2, 2), warnings: [] } });
  await load(loaded);
}

test("a tag typed while the page is re-captured is kept, with the focus, and is added to the new version", async () => {
  await recaptureWith(() => type("harbour"));
  expect(shownVersion()).toBe("version 2 of 2");
  expect(draft().value).toBe("harbour");
  expect(document.activeElement).toBe(draft());
  answers["POST /api/pages/kelp-v2/tags"] = { status: 200, body: { ...version(2, 2), tags: ["sea", "harbour"] } };
  await press("Add");
  expect(sent.at(-1)).toEqual({ call: "POST /api/pages/kelp-v2/tags", body: { add: ["harbour"], remove: [] } });
  expect(draft().value).toBe("");
});

test("from the re-capture until the new version is loaded, nothing can change the page", async () => {
  const off = () => ["Re-capture", "Add", "×", "Yes, delete"].map((name) => button(name)?.disabled);
  const captured = held("POST /api/pages/kelp-v1/recapture");
  const load = held("GET /api/pages/kelp-v2");
  await press("Re-capture");
  await press("Delete");
  expect(off()).toEqual([true, true, true, true]);
  await captured({ status: 201, body: { page: version(2, 2), warnings: [] } });
  expect(off()).toEqual([true, true, true, true]);
  await load(answerFor(2, 2));
  await press("Delete");
  expect(off()).toEqual([false, false, false, false]);
});

test("a delete that waits for its yes is not carried to the new version", async () => {
  await recaptureWith(() => press("Delete"));
  expect(shownVersion()).toBe("version 2 of 2");
  expect(button("Yes, delete")).toBeUndefined();
});

test("a new version that cannot be loaded is not shown as the old one, and the typed tag is there once it loads", async () => {
  await recaptureWith(() => type("harbour"), { status: 500, body: { error: "no luck" } });
  expect(box.querySelector(".viewer")!.textContent).toBe("no luck Try again");
  answers["GET /api/pages/kelp-v2"] = answerFor(2, 2);
  await press("Try again");
  expect(shownVersion()).toBe("version 2 of 2");
  expect(draft().value).toBe("harbour");
});

test("a version that could not be loaded leaves no error on the next one that is opened", async () => {
  await recaptureWith(async () => {});
  answers["GET /api/pages/kelp-v2"] = { status: 500, body: { error: "no luck" } };
  await press("Re-capture");
  expect(box.querySelector(".viewer")!.textContent).toContain("no luck");
  answers["GET /api/pages/kelp-v1"] = new Promise(() => {});
  await press("v1");
  expect(box.querySelector(".viewer")!.textContent).not.toContain("no luck");
});

test("while another version loads the page says so, and the way back is open", async () => {
  await recaptureWith(async () => {});
  held("GET /api/pages/kelp-v1");
  await press("v1");
  expect(box.querySelector('.viewer [role="status"]')!.textContent).toBe("Loading…");
  expect(["v1", "v2"].map((name) => button(name)!.disabled)).toEqual([true, false]);
  await press("v2");
  expect(box.querySelector('.viewer [role="status"]')!.textContent).toBe("");
});

test("the first load of the new version's copy is not taken for a clicked link", async () => {
  const loaded = () => act(async () => void box.querySelector("iframe")!.dispatchEvent(new Event("load")));
  await loaded();
  await recaptureWith(async () => {});
  await loaded();
  expect(box.querySelector(".copy-note")!.textContent).toBe("");
});

const REFUSED_COPY = { status: 409, body: { error: "wrong folder" } };
const GOOD_COPY = { status: 200, body: "kelp" };
test.each([
  ["a refusal", REFUSED_COPY, GOOD_COPY, null],
  ["a good answer", GOOD_COPY, REFUSED_COPY, "This copy cannot be shown: wrong folder"],
])("%s that comes late does not replace what the last try for a copy brought", async (_, late, last, said) => {
  await recaptureWith(async () => {});
  answers["GET /archive/kelp-v1/original"] = REFUSED_COPY;
  answers["GET /api/pages/kelp-v1"] = answerFor(1, 2);
  await press("v1");
  const first = held("GET /archive/kelp-v1/original");
  await press("Try again");
  const second = held("GET /archive/kelp-v1/original");
  await press("Trying again…");
  await second(last);
  await first(late);
  expect(box.querySelector('.viewer [role="alert"]')?.textContent ?? null).toBe(said);
  expect(box.querySelector("iframe") === null).toBe(said !== null);
});

async function openRefused(): Promise<void> {
  await recaptureWith(async () => {});
  answers["GET /archive/kelp-v1/original"] = REFUSED_COPY;
  answers["GET /api/pages/kelp-v1"] = answerFor(1, 2);
  await press("v1");
  expect(box.querySelector("iframe")).toBeNull();
  answers["GET /archive/kelp-v1/original"] = GOOD_COPY;
}

const loadCopy = () => act(async () => void box.querySelector("iframe")!.dispatchEvent(new Event("load")));

test("a refused copy is asked for again when its page is opened again, and a shown one is left as it is", async () => {
  await openRefused();
  answers["GET /api/pages"] = { status: 200, body: [version(1, 2)] };
  await press("Try again");
  answers["GET /archive/kelp-v1/original"] = REFUSED_COPY;
  await press("Original");
  const told = box.querySelector('.viewer [role="alert"]');
  await press("Try again");
  expect(box.querySelector('.viewer [role="alert"]')).not.toBe(told);
  answers["GET /archive/kelp-v1/original"] = GOOD_COPY;
  await press("Kelp");
  const shown = box.querySelector("iframe");
  expect(shown).not.toBeNull();
  await press("Kelp");
  expect(box.querySelector("iframe")).toBe(shown);
});

test.each([
  ["goes to the copy that Try again brought", "Try again", false],
  ["goes from Try again to the copy that opening the page again brought", "Kelp", false],
  ["stays in a field that was chosen meanwhile", "Try again", true],
])("the focus %s", async (_, pressed, moves) => {
  await openRefused();
  button("Try again")!.focus();
  await press(pressed);
  if (moves) draft().focus();
  await loadCopy();
  expect(document.activeElement).toBe(moves ? draft() : box.querySelector("iframe"));
});

test("a copy that is refused after a clicked link is not said to be loaded again", async () => {
  (document.activeElement as HTMLElement).blur();
  await loadCopy();
  expect(document.activeElement).toBe(document.body);
  answers["GET /archive/kelp-v1/original"] = REFUSED_COPY;
  await loadCopy();
  expect(box.querySelector(".copy-note")!.textContent).toBe("");
  expect(box.querySelector('.viewer [role="alert"]')!.textContent).toBe("This copy cannot be shown: wrong folder");
});

test("a tag reply that comes after another version was opened leaves that version alone", async () => {
  await recaptureWith(async () => {});
  const tagged = held("POST /api/pages/kelp-v2/tags");
  await type("harbour");
  await press("Add");
  answers["GET /api/pages/kelp-v1"] = answerFor(1, 2);
  await press("v1");
  answers["GET /api/pages/kelp-v1"] = new Promise(() => {});
  await tagged({ status: 200, body: { ...version(2, 2), tags: ["sea", "harbour"] } });
  expect(shownVersion()).toBe("version 1 of 2");
});

test("a write refused because the server restarted says to reload the tab", async () => {
  answers["POST /api/pages/kelp-v1/recapture"] = { status: 401, body: { error: "a write needs the server's token (Authorization: Bearer <token>)" } };
  await press("Re-capture");
  expect(box.querySelector('.notices [role="alert"]')?.textContent).toBe(RESTARTED);
});
