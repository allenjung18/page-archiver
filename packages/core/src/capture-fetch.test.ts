import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { request } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { fetchForPage, MAX_REDIRECTS } from "./capture.ts";

describe("fetchForPage, when the connection is lost before an answer", () => {
  const RESET = (socket: Socket) => void socket.resetAndDestroy();
  const HANG_UP = (socket: Socket) => void socket.destroy();
  const CUT = (socket: Socket) => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nabc");
    setTimeout(RESET, 50, socket);
  };
  const say = (head: string) => (socket: Socket) => void socket.write(`HTTP/1.1 ${head}\r\nContent-Length: 0\r\n\r\n`);

  it.each([
    ["asks again after a reset", [RESET, say("200 OK")], 200],
    ["asks again after a connection closed without an answer", [HANG_UP, say("200 OK")], 200],
    ["gives up after a second reset", [RESET, RESET, say("200 OK")], /ECONNRESET/],
    ["asks again once in all, redirects included", [RESET, say("302 Found\r\nLocation: /b"), RESET, say("200 OK")], /ECONNRESET/],
    ["checks where the second try is redirected to", [RESET, say("302 Found\r\nLocation: http://192.168.1.1/"), say("200 OK")], /^refused: redirected to http:\/\/192\.168\.1\.1\/, a private network address/],
    ["takes an HTTP error as the answer", [say("503 Busy"), say("200 OK")], 503],
    ["does not ask again for an answer that broke off", [CUT, say("200 OK")], /ECONNRESET/],
  ] as const)("%s", async (_, answers, expected) => {
    const left = [...answers];
    const server = createServer((req) => left.shift()!(req.socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const client = await request.newContext();
    try {
      const got = fetchForPage({ withCookies: client, withoutCookies: client }, url, { pageUrl: url });
      if (typeof expected === "number") await expect(got).resolves.toMatchObject({ status: expected });
      else await expect(got).rejects.toThrow(expected);
      expect(left).toHaveLength(expected === 200 ? 0 : 1);
    } finally {
      await client.dispose();
      server.closeAllConnections();
      server.close();
    }
  });

  it("asks again, once, after a connection closed during the TLS handshake", async () => {
    let asked = 0;
    const server = createTcpServer((socket) => {
      asked++;
      socket.once("data", () => socket.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const client = await request.newContext();
    try {
      await expect(fetchForPage({ withCookies: client, withoutCookies: client }, url, { pageUrl: url })).rejects.toThrow(/before secure TLS connection was established/);
      expect(asked).toBe(2);
    } finally {
      await client.dispose();
      server.close();
    }
  });

  const LOST = new Error("apiRequestContext.get: write EPIPE");
  const TIMEOUT = new Error("apiRequestContext.get: Timeout 30000ms exceeded.");
  const REFUSED = new Error("apiRequestContext.get: connect ECONNREFUSED 127.0.0.1:80");
  const NO_HANDSHAKE = new Error("apiRequestContext.get: Client network socket disconnected before secure TLS connection was established");
  const BAD_CERTIFICATE = new Error("apiRequestContext.get: self-signed certificate");
  const answer = (status: number, headers = {}) => ({ status: () => status, headers: () => headers, body: async () => Buffer.alloc(0), dispose: async () => {} });
  const TO_B = answer(302, { location: "/b" });
  const redirects = (n: number) => Array.from({ length: n }, () => TO_B);
  const askedForB = (n: number) => Array.from({ length: n }, () => ["/b", 30_000] as const);

  it.each([
    ["gives the second try what the first left of its time", 10_000, [LOST, answer(200)], [["/a", 30_000], ["/a", 20_000]]],
    ["gives the second try a moment when the first left nothing", 40_000, [LOST, answer(200)], [["/a", 30_000], ["/a", 1]]],
    ["gives a redirect after the second try its full time", 10_000, [LOST, TO_B, answer(200)], [["/a", 30_000], ["/a", 20_000], ["/b", 30_000]]],
    ["asks again where the redirect led", 10_000, [TO_B, LOST, answer(200)], [["/a", 30_000], ["/b", 30_000], ["/b", 20_000]]],
    ["asks again after a handshake cut off", 10_000, [NO_HANDSHAKE, answer(200)], [["/a", 30_000], ["/a", 20_000]]],
    ["does not count the second try as a redirect", 0, [LOST, ...redirects(MAX_REDIRECTS), answer(200)], [["/a", 30_000], ["/a", 30_000], ...askedForB(MAX_REDIRECTS)]],
    ["does not ask again after a certificate it refuses", 10_000, [BAD_CERTIFICATE], [["/a", 30_000]]],
    ["does not ask again after a timeout", 10_000, [TIMEOUT], [["/a", 30_000]]],
    ["does not ask again after a refused connection", 10_000, [REFUSED], [["/a", 30_000]]],
  ] as const)("%s", async (_, took, answers, asked) => {
    const left = [...answers];
    const given: [string, number][] = [];
    let now = 0;
    const get = async (url: string, { timeout }: { timeout: number }) => {
      given.push([new URL(url).pathname, timeout]);
      now += took;
      const next = left.shift() ?? new Error("asked too often");
      if (next instanceof Error) throw next;
      return next;
    };
    const requests = { withCookies: { get }, withoutCookies: { get } } as unknown as Parameters<typeof fetchForPage>[0];
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const got = fetchForPage(requests, "https://cdn.example/a", { pageUrl: "https://news.example/a" });
      const last = answers.at(-1);
      if (last instanceof Error) await expect(got).rejects.toBe(last);
      else await expect(got).resolves.toMatchObject({ status: 200 });
    } finally {
      clock.mockRestore();
    }
    expect(given).toEqual(asked);
  });
});
