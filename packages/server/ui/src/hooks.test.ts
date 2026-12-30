// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Query } from "./api.ts";
import { useFilters } from "./useFilters.ts";
import { useList } from "./useList.ts";

const query = (q: string): Query => ({ q, site: "", tag: "", since: "", until: "", all: false });

let root: Root;
let asked: Array<{ path: string; answer: (status: number, body: unknown) => Promise<void> }>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  asked = [];
  const fetch = (path: string) =>
    new Promise<Response>((resolve) => {
      asked.push({ path, answer: (status, body) => act(async () => resolve(new Response(JSON.stringify(body), { status }))) });
    });
  vi.stubGlobal("fetch", fetch);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount<A extends unknown[], R>(hook: (...args: A) => R) {
  let shown: R;
  const Host = ({ args }: { args: A }) => {
    shown = hook(...args);
    return null;
  };
  return {
    render: (...args: A) => act(() => root.render(createElement(Host, { args }))),
    shown: () => shown,
  };
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

test("a failed list reply that comes after a newer list is ignored", async () => {
  const { render, shown } = mount(useList);
  const all = query("");
  render(all, 0, 0);
  await wait(0);
  render(all, 1, 0);
  await wait(0);
  await asked[1]!.answer(200, []);
  await asked[0]!.answer(500, { error: "too late" });
  expect(shown()).toEqual({ results: { query: all, pages: [] }, listError: null });
});

test("a failed filters reply that comes after newer filters is ignored", async () => {
  const { render, shown } = mount(useFilters);
  const facets = { sites: [{ name: "Green Margins", count: 1 }], tags: [] };
  render(0, 0);
  render(1, 0);
  await asked[1]!.answer(200, facets);
  await asked[0]!.answer(500, { error: "too late" });
  expect(shown()).toEqual({ facets, facetsError: null });
});

test("a word typed quickly is searched for once, 150 ms after its last letter", async () => {
  const { render } = mount(useList);
  render(query("mo"), 0, 0);
  await wait(149);
  render(query("moss"), 0, 0);
  await wait(149);
  expect(asked).toHaveLength(0);
  await wait(1);
  expect(asked.map((a) => a.path)).toEqual(["/api/search?q=moss"]);
});
