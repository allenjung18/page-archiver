import { describe, expect, it, vi } from "vitest";
import { SERVER_KEY } from "./protocol.ts";
import { ANSWER_TIMEOUT_MS, DEFAULT_SERVER, deliver, normalizeServer, tokenFromPage, type Fetch } from "./server.ts";
import { memoryStore } from "./testing.ts";

const T1 = "a".repeat(48);
const T2 = "b".repeat(48);
const upload = { url: "https://site.test/p", html: "<!doctype html><p>x", tags: ["t"] };

function fakeServer(state: { token: string; down?: boolean; status?: number }) {
  const calls: Array<{ url: string; auth: string | null; body?: unknown }> = [];
  const fetchFn: Fetch = async (url, init) => {
    if (state.down) throw new TypeError("Failed to fetch");
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (init?.method === "GET") return new Response(`<!doctype html><head><meta name="pa-token" content="${state.token}"></head>`);
    if (auth !== `Bearer ${state.token}`) return Response.json({ error: "a write needs the server's token" }, { status: 401 });
    if (state.status) return Response.json({ error: "disk full" }, { status: state.status });
    return Response.json({ page: { id: "abc123abc123" }, warnings: ["w"] }, { status: 201 });
  };
  return { fetchFn, calls };
}

const TIMEOUT = new DOMException("The operation timed out.", "TimeoutError");
const answering = (post: () => Promise<Response>): Fetch => async (url, init) => (init?.method === "POST" ? post() : fakeServer({ token: T1 }).fetchFn(url, init));

describe("normalizeServer and tokenFromPage", () => {
  it("keeps an http(s) origin with a trailing slash, and nothing else", () => {
    expect(normalizeServer(" http://127.0.0.1:5000/x?y ")).toBe("http://127.0.0.1:5000/");
    expect(normalizeServer("ftp://a/")).toBeNull();
    expect(normalizeServer("nope")).toBeNull();
  });

  it("reads the token from the reader UI's page", () => {
    expect(tokenFromPage(`<meta name="pa-token" content="${T1}">`)).toBe(T1);
    expect(tokenFromPage(`<meta name="pa-token" content="">`)).toBeNull();
  });
});

describe("deliver", () => {
  it("posts with the token the server gives, and gives each server only its own", async () => {
    const store = memoryStore();
    const first = fakeServer({ token: T1 });
    expect(await deliver(first.fetchFn, store, upload)).toEqual({ kind: "saved", pageId: "abc123abc123", libraryUrl: DEFAULT_SERVER, warnings: ["w"] });
    expect(first.calls).toEqual([
      { url: DEFAULT_SERVER, auth: null },
      { url: `${DEFAULT_SERVER}api/save`, auth: `Bearer ${T1}`, body: upload },
    ]);
    await store.set({ [SERVER_KEY]: "http://127.0.0.1:5999" });
    const second = fakeServer({ token: T2 });
    expect((await deliver(second.fetchFn, store, upload)).kind).toBe("saved");
    expect(second.calls.map((c) => [c.url, c.auth])).toEqual([
      ["http://127.0.0.1:5999/", null],
      ["http://127.0.0.1:5999/api/save", `Bearer ${T2}`],
    ]);
  });

  it("says unreachable when nothing answers, and refused when the server says no", async () => {
    expect(await deliver(fakeServer({ token: T1, down: true }).fetchFn, memoryStore(), upload)).toMatchObject({ kind: "unreachable", reason: expect.stringMatching(/not running/) });
    expect(await deliver(fakeServer({ token: T1, status: 500 }).fetchFn, memoryStore(), upload), "a page can be in the library after a 500").toEqual({ kind: "unsure", reason: "HTTP 500: disk full" });
    expect(await deliver(fakeServer({ token: T1, status: 400 }).fetchFn, memoryStore(), upload)).toEqual({ kind: "page refused", reason: "disk full" });
    for (const status of [409, 422]) expect(await deliver(fakeServer({ token: T1, status }).fetchFn, memoryStore(), upload)).toEqual({ kind: "refused", reason: `HTTP ${status}: disk full` });
    expect(await deliver(answering(async () => new Response("Bad Request", { status: 400 })), memoryStore(), upload), "a 400 that gives no reason").toEqual({ kind: "refused", reason: "HTTP 400" });
  });

  it("says that a server sends requests on elsewhere, and posts nothing", async () => {
    const asked = vi.fn(async () => Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }));
    expect(await deliver(asked, memoryStore(), upload)).toEqual({ kind: "refused", reason: expect.stringMatching(/^could not pair with .*: it sends the request on to another address/) });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("aborts a request the server never answers after ANSWER_TIMEOUT_MS, and sends no credentials", async () => {
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(clock.signal);
    let seen: RequestInit | undefined;
    const hung: Fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        seen = init;
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    try {
      const outcome = deliver(hung, memoryStore(), upload);
      await vi.waitFor(() => expect(seen).toBeDefined());
      expect(timeout, "the bound is ANSWER_TIMEOUT_MS").toHaveBeenCalledWith(ANSWER_TIMEOUT_MS);
      expect(seen).toMatchObject({ credentials: "omit", redirect: "manual" });
      clock.abort(TIMEOUT);
      expect(await outcome).toEqual({ kind: "unreachable", reason: expect.stringMatching(/^the library server did not answer in 120 s \(/) });
    } finally {
      timeout.mockRestore();
    }
  });

  it.each<[string, () => Promise<Response>, RegExp]>([
    ["the post times out", async () => Promise.reject(TIMEOUT), /^the library server did not answer in 120 s, so it may have saved the page as well/],
    ["the connection drops", async () => Promise.reject(new TypeError("Failed to fetch")), /^the library server's answer was lost, so it may have saved the page as well/],
    ["the answer is cut off", async () => new Response(`{"page":`, { status: 201 }), /^the library server's answer was lost, so it may have saved the page as well/],
    ["a server in between fails", async () => new Response("Gateway Timeout", { status: 504 }), /^the library server answered HTTP 504, and it may have saved the page as well$/],
  ])("says the page may have been saved when %s", async (_, answer, reason) => {
    expect(await deliver(answering(answer), memoryStore(), upload)).toEqual({ kind: "unsure", reason: expect.stringMatching(reason) });
  });
});
