import { afterEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "@page-archiver/serializer";
import { FRAME_DEADLINE_MS, SNAPSHOT_DEADLINE_MS } from "./answers.ts";
import { FRAME_ATTRIBUTE, frameName, snapshotFrames, type FrameLike } from "./frames.ts";

const SECRET_FRAME = "data:text/html,<input value=s3cret>";

interface Fake extends FrameLike {
  name: string;
  marks: Array<[string, string]>;
  childFrames(): Fake[];
}

function frame(name: string, children: Fake[] = [], o: { noElement?: boolean; stuckElement?: boolean; silent?: boolean; url?: string } = {}): Fake {
  const f: Fake = {
    name,
    marks: [],
    url: () => o.url ?? `http://f.test/${name}`,
    childFrames: () => children,
    evaluate: () => (o.silent ? new Promise(() => undefined) : Promise.resolve(0)),
    frameElement: async () => {
      if (o.noElement) throw new Error("detached");
      if (o.stuckElement) return new Promise(() => undefined);
      return {
        evaluate: async (fn, arg) => {
          f.marks.push(arg);
          void fn;
        },
        dispose: async () => undefined,
      };
    },
  };
  return f;
}

function snap(f: Fake): Promise<Snapshot> {
  if (f.name === "broken") return Promise.reject(new Error("Execution context was destroyed\nmore"));
  return Promise.resolve({ html: `<p>${f.name}</p>`, baseUrl: f.url(), url: f.url(), title: f.name, manifest: [], fonts: [], warnings: [] });
}

describe("snapshotFrames", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks each child's element with an id before the parent is snapshotted, and recurses", async () => {
    const leaf = frame("leaf");
    const a = frame("a", [leaf]);
    const b = frame("b");
    const top = frame("top", [a, b]);
    const warnings: string[] = [];
    const tree = await snapshotFrames(top, snap, { warn: (m) => warnings.push(m) });
    expect(a.marks).toEqual([[FRAME_ATTRIBUTE, "f1"]]);
    expect(b.marks).toEqual([[FRAME_ATTRIBUTE, "f2"]]);
    expect(leaf.marks).toEqual([[FRAME_ATTRIBUTE, "f3"]]);
    expect(tree.snap.title).toBe("top");
    expect([...tree.children.keys()]).toEqual(["f1", "f2"]);
    expect(tree.children.get("f1")!.children.get("f3")!.snap.title).toBe("leaf");
    expect(tree.children.get("f1")!.depth).toBe(1);
    expect(warnings).toEqual([]);
  });

  it("writes the id into the page's element, under the attribute name, before the parent's snapshot reads it", async () => {
    const events: string[] = [];
    const child: Fake = {
      name: "kid",
      marks: [],
      url: () => "http://f.test/kid",
      childFrames: () => [],
      evaluate: async () => 0,
      frameElement: async () => ({
        evaluate: async (fn: (e: unknown, a: [string, string]) => void, arg: [string, string]) => {
          fn({ setAttribute: (n: string, v: string) => events.push(`set ${n}=${v}`) }, arg);
        },
        dispose: async () => undefined,
      }),
    } as unknown as Fake;
    const top = frame("top", [child]);
    await snapshotFrames(top, async (f) => {
      events.push(`snap ${f.name}`);
      return snap(f);
    }, { warn: () => undefined });
    expect(events).toEqual([`set ${FRAME_ATTRIBUTE}=f1`, "snap top", "snap kid"]);
  });

  it("leaves frames past the depth cap empty, with a warning", async () => {
    const d3 = frame("d3");
    const warnings: string[] = [];
    const tree = await snapshotFrames(frame("top", [frame("d1", [frame("d2", [d3])])]), snap, { maxDepth: 2, warn: (m) => warnings.push(m) });
    expect(warnings).toEqual(["frame http://f.test/d3: nested deeper than 2 frames; left empty"]);
    const d2 = tree.children.get("f1")!.children.get("f2")!;
    expect(d2.children.get("f3")).toBeNull();
    expect(d3.marks).toEqual([[FRAME_ATTRIBUTE, "f3"]]);
  });

  it("warns and goes on when a child cannot be located or snapshotted", async () => {
    const warnings: string[] = [];
    const tree = await snapshotFrames(frame("top", [frame("gone", [], { noElement: true }), frame("broken"), frame("ok")]), snap, {
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([
      "frame http://f.test/gone: could not be located (detached); left empty",
      "frame http://f.test/broken: could not be captured (Execution context was destroyed); left empty",
    ]);
    expect([...tree.children.entries()].map(([id, c]) => [id, c?.snap.title ?? null])).toEqual([
      ["f1", null],
      ["f2", "ok"],
    ]);
  });

  it("leaves a frame that never answers empty, and goes on with the others", async () => {
    vi.useFakeTimers();
    const warnings: string[] = [];
    const busy = frame("busy", [frame("inner")], { silent: true });
    const unloaded = frame("unloaded", [], { silent: true, url: "" });
    const done = snapshotFrames(frame("top", [busy, unloaded, frame("ok")]), snap, { warn: (m) => warnings.push(m) });
    await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
    const tree = await done;
    expect(warnings).toEqual(["frame http://f.test/busy: did not answer within 5 s; left empty"]);
    expect([...tree.children.entries()].map(([id, c]) => [id, c?.snap.title ?? null])).toEqual([
      ["f1", null],
      ["f3", "ok"],
    ]);
  });

  it("gives up on a frame that stops answering in its snapshot, but never on the page", async () => {
    vi.useFakeTimers();
    const warnings: string[] = [];
    const slow = (f: Fake) => {
      if (f.name === "stuck") return new Promise<Snapshot>(() => undefined);
      return f.name === "top" ? new Promise<Snapshot>((resolve) => setTimeout(() => resolve(snap(f)), 2 * SNAPSHOT_DEADLINE_MS)) : snap(f);
    };
    const marking = frame("marking", [frame("inner", [], { stuckElement: true })]);
    const done = snapshotFrames(frame("top", [frame("stuck"), marking, frame("ok")]), slow, { warn: (m) => warnings.push(m) });
    await vi.advanceTimersByTimeAsync(4 * SNAPSHOT_DEADLINE_MS);
    const tree = await done;
    expect(warnings).toEqual(["stuck", "marking"].map((name) => `frame http://f.test/${name}: could not be captured (no answer within 60 s); left empty`));
    expect([...tree.children.entries()].map(([id, c]) => [id, c?.snap.title ?? null])).toEqual([
      ["f1", null],
      ["f2", null],
      ["f3", "ok"],
    ]);
  });

  it.each<[string, Parameters<typeof frame>[2] & object, number, string]>([
    ["could not be located", { noElement: true }, 5, "could not be located (detached)"],
    ["is nested too deep", {}, 0, "nested deeper than 0 frames"],
    ["never answers", { silent: true }, 5, "did not answer within 5 s"],
    ["could not be captured", {}, 5, "could not be captured (Execution context was destroyed)"],
  ])("leaves what a data: frame holds out of the warning that it %s", async (_, o, maxDepth, why) => {
    vi.useFakeTimers();
    const warnings: string[] = [];
    const done = snapshotFrames(frame("top", [frame("broken", [], { ...o, url: SECRET_FRAME })]), snap, { maxDepth, warn: (m) => warnings.push(m) });
    await vi.advanceTimersByTimeAsync(FRAME_DEADLINE_MS);
    await done;
    expect(warnings).toEqual([`frame data:text/html: ${why}; left empty`]);
  });
});

it.each([
  ["https://a.test/x?q=data:,y", "https://a.test/x?q=data:,y"],
  ["/a,b", "/a,b"],
  ["data:text/html;base64,c2VjcmV0", "data:text/html;base64"],
  [" \u0001DATA:text/html,s3cret", "DATA:text/html"],
  ["da\nta:text/html,s3cret", "data:text/html"],
  ["data:s3cret", "data:"],
])("names the frame %j in a warning as %j", (url, name) => {
  expect(frameName(url)).toBe(name);
});
