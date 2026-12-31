import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { request } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { fetchForPage } from "./capture.ts";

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

  it.each([
    [10_000, 20_000],
    [40_000, 1],
  ])("gives the second try what the first, lost after %i ms, left of its time, and asks no more after a timeout", async (took, left) => {
    const given: number[] = [];
    const get = async (_: string, { timeout }: { timeout: number }) => {
      given.push(timeout);
      throw new Error(given.length > 1 ? `apiRequestContext.get: Timeout ${timeout}ms exceeded.` : "apiRequestContext.get: write EPIPE");
    };
    const requests = { withCookies: { get }, withoutCookies: { get } } as unknown as Parameters<typeof fetchForPage>[0];
    const clock = vi.spyOn(performance, "now").mockReturnValue(took).mockReturnValueOnce(0);
    try {
      await expect(fetchForPage(requests, "https://cdn.example/a.png", { pageUrl: "https://news.example/a" })).rejects.toThrow(/Timeout/);
    } finally {
      clock.mockRestore();
    }
    expect(given).toEqual([30_000, left]);
  });
});
