import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve, type HttpBindings, type ServerType } from "@hono/node-server";
import { openLibrary, type Library } from "@page-archiver/library";
import type { Context } from "hono";
import { createApp } from "./api.ts";

export { createApp, DEFAULT_UI_DIR, segments, UI_CSP, type AppOptions, type Hit, type Segment } from "./api.ts";
export { ARCHIVE_HEADERS, archiveResponse, isView, VIEWS, type View } from "./serve-archive.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 47320;
export const CLOSE_WAIT_MS = 10_000;

export interface ServeOptions {
  library: string | Library;
  port?: number | undefined;
  token?: string | undefined;
  uiDir?: string | undefined;
  closeWaitMs?: number | undefined;
}

export interface RunningServer {
  url: string;
  port: number;
  token: string;
  library: Library;
  close(): Promise<{ cutOff: number }>;
}

export function newToken(): string {
  return randomBytes(24).toString("hex");
}

function trackRequests(answer: (request: Request) => Response | Promise<Response>) {
  const running = new Set<Promise<unknown>>();
  let closing = false;
  return {
    fetch(request: Request, { outgoing }: HttpBindings): Response | Promise<Response> {
      if (closing) return Response.json({ error: "the server is stopping" }, { status: 503 });
      const answered = Promise.resolve(answer(request));
      const sent = new Promise((resolve) => outgoing.once("close", resolve));
      const done: Promise<unknown> = Promise.allSettled([answered, sent]).then(() => running.delete(done));
      running.add(done);
      return answered;
    },
    async finish(waitMs: number): Promise<void> {
      closing = true;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise((resolve) => (timer = setTimeout(resolve, waitMs)));
      await Promise.race([Promise.all(running), limit]);
      clearTimeout(timer);
    },
  };
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const owned = typeof opts.library === "string";
  const token = opts.token ?? newToken();
  if (!/^[0-9a-f]{32,}$/.test(token)) throw new Error("the token must be at least 32 hex characters");
  const library = typeof opts.library === "string" ? openLibrary(opts.library) : opts.library;
  const hosts = new Set<string>();
  const saving = new Set<Context>();
  const app = createApp({ library, token, hosts, uiDir: opts.uiDir, saving });
  const requests = trackRequests((request) => app.fetch(request));
  const want = opts.port ?? DEFAULT_PORT;
  let server: ServerType | undefined;
  let bound: AddressInfo;
  try {
    bound = await new Promise<AddressInfo>((resolve, reject) => {
      server = serve({ fetch: (request, env) => requests.fetch(request, env as HttpBindings), hostname: DEFAULT_HOST, port: want }, resolve);
      server.once("error", reject);
    });
  } catch (err) {
    if (owned) library.close();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(`port ${want} is in use: pass another with --port`);
    throw err;
  }
  const listening = server!;
  const { port } = bound;
  hosts.add(`${bound.address}:${port}`);
  return {
    url: `http://${DEFAULT_HOST}:${port}/`,
    port,
    token,
    library,
    async close() {
      const closed = new Promise<Error | undefined>((resolve) => listening.close(resolve));
      await requests.finish(opts.closeWaitMs ?? CLOSE_WAIT_MS);
      const cutOff = saving.size;
      if ("closeAllConnections" in listening) listening.closeAllConnections();
      const err = await closed;
      if (owned) library.close();
      if (err) throw err;
      return { cutOff };
    },
  };
}
