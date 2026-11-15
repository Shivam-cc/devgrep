// Harness for source-freshness tests: it runs a real retrieval with a mocked provider and observes
// each source check (one `beforeAttempt` invocation of a file assessment) at the filesystem edge.
// Checks are numbered in the order `beforeAttempt` is invoked, which is the order their verdicts are
// released, and told apart with AsyncLocalStorage, so no production hook is needed. Waiting is done on
// observable events: a check reached the hold point, a request reached the provider, or a check
// finished validating. No outcome depends on an elapsed interval; the only timers are short polls
// whose iteration cap fails a run in which an awaited event never happens.
//
// "Finished validating" is inferred: every filesystem call a check makes is observed, calls follow one
// another through microtasks only, and a validation always ends with a look at its source file, so a check
// with nothing in flight whose last completed call was that look, and which starts nothing for a whole
// event-loop turn, is waiting for its turn. `log` records the explicit events: invoked, released,
// rejected, read, dispatch.
import { spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fsp from "node:fs/promises";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvaluator } from "../../packages/core/src/evaluator";
import { retrieve } from "../../packages/core/src/retrieve";

type Op = (...args: unknown[]) => Promise<unknown>;
type Check = {
  path?: string;
  pending: number;
  activity: number;
  reads: number;
  bytes: number;
  lstats: number;
  /** What the most recently completed filesystem call was: a look at a source file, or anything else. */
  lastDone?: "source-lstat" | "other";
};
export type CheckOptions = {
  files: number;
  /** Where the first check stops: inside a content read, or at its first look at the file's metadata. */
  holdAt?: "read" | "metadata";
  /** Treat every evaluator call as a check, not only file assessments. */
  allCalls?: boolean;
  /** Move the clock far enough ahead that files count as long settled (their metadata can be trusted). */
  settled?: boolean;
  /** Also log every filesystem call a check makes (op:N), to tell validation work from work in its turn. */
  traceOps?: boolean;
  /** Source of each file; defaults to a small function. */
  source?: (index: number) => string;
};

async function turn() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
/** Polls for an event that must happen; the iteration cap only bounds a run where it never does. */
async function until(condition: () => boolean, what: string) {
  for (let polls = 0; !condition(); polls++) {
    if (polls > 5000) throw new Error(`Never reached: ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

export async function checkFixture(options: CheckOptions) {
  const root = await mkdtemp(join(tmpdir(), "devgrep-checks-"));
  const names: string[] = [];
  for (let index = 0; index < options.files; index++) {
    const name = `f${String(index).padStart(3, "0")}.ts`;
    names.push(name);
    await writeFile(
      join(root, name),
      options.source?.(index) ?? `export function record${index}() { return ${index}; }\n`,
    );
  }
  const controller = new AbortController();
  const context = new AsyncLocalStorage<number>();
  const checks = new Map<number, Check>();
  const handlePaths = new WeakMap<object, string>();
  const reached = new Set<number>();
  const dispatched: string[] = [];
  /** Explicit events in the order they happened: invoked:N, released:N, rejected:N, read:N, dispatch:path. */
  const log: string[] = [];
  let dispatchedAfterAbort = 0;
  // The first check invoked is first in the release order, so holding it holds back every other check.
  const holder = options.holdAt ? 1 : undefined;
  let peakReads = 0;
  let readsInFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let afterGate: ((path: string) => Promise<void>) | undefined;
  let failHeld = false;
  let running: Promise<Awaited<ReturnType<typeof retrieve>>> | undefined;

  const state = (tag: number) => {
    let check = checks.get(tag);
    if (!check)
      checks.set(tag, (check = { pending: 0, activity: 0, reads: 0, bytes: 0, lstats: 0 }));
    return check;
  };
  /** Runs one filesystem call on behalf of the current check, if there is one. */
  async function observed<T>(
    tag: number | undefined,
    work: () => Promise<T>,
    before?: (check: Check) => Promise<void>,
    sourceLook = false,
  ): Promise<T> {
    if (tag === undefined) return work();
    const check = state(tag);
    check.activity++;
    check.pending++;
    if (options.traceOps) log.push(`op:${tag}`);
    try {
      await before?.(check);
      return await work();
    } finally {
      check.pending--;
      check.lastDone = sourceLook ? "source-lstat" : "other";
    }
  }
  const isSource = (path: unknown) => /f\d{3}\.ts$/.test(String(path));

  const probe = await open(join(root, names[0]!));
  const prototype = Object.getPrototypeOf(probe);
  const originals = { read: prototype.read, stat: prototype.stat, close: prototype.close };
  await probe.close();
  const realLstat = fsp.lstat as Op;
  const realRealpath = fsp.realpath as Op;
  const realOpen = fsp.open as unknown as (...args: unknown[]) => Promise<object>;
  const realNow = Date.now.bind(Date);
  const clock = options.settled
    ? spyOn(Date, "now").mockImplementation(() => realNow() + 3_600_000)
    : undefined;

  const spies = [
    spyOn(fsp, "lstat").mockImplementation(((path: never, ...rest: never[]) => {
      const tag = context.getStore();
      return observed(
        tag,
        () => realLstat(path, ...rest),
        async (check) => {
          if (!isSource(path)) return;
          check.lstats++;
          check.path ??= String(path);
          if (options.holdAt === "metadata") {
            reached.add(tag!);
            if (holder === tag) {
              await gate;
              if (failHeld) throw Object.assign(new Error("EIO"), { code: "EIO" });
              await afterGate?.(String(path));
            }
          }
        },
        isSource(path),
      );
    }) as never),
    spyOn(fsp, "realpath").mockImplementation(((path: never, ...rest: never[]) =>
      observed(context.getStore(), () => realRealpath(path, ...rest))) as never),
    spyOn(fsp, "open").mockImplementation((async (path: never, ...rest: never[]) => {
      const handle = await observed(context.getStore(), () => realOpen(path, ...rest));
      handlePaths.set(handle, String(path));
      return handle;
    }) as never),
    spyOn(prototype, "read").mockImplementation(async function (this: object, ...args: unknown[]) {
      const tag = context.getStore();
      if (tag !== undefined && isSource(handlePaths.get(this))) {
        log.push(`read:${tag}`);
        state(tag).reads++;
        readsInFlight++;
        peakReads = Math.max(peakReads, readsInFlight);
      }
      try {
        return await observed(
          tag,
          async () => {
            const result = await originals.read.apply(this, args);
            if (tag !== undefined && isSource(handlePaths.get(this)))
              state(tag).bytes += result.bytesRead;
            return result;
          },
          async () => {
            if (tag === undefined || !isSource(handlePaths.get(this))) return;
            reached.add(tag);
            if (options.holdAt !== "read") return;
            if (holder === tag) {
              state(tag).path ??= handlePaths.get(this);
              await gate;
              if (failHeld) throw Object.assign(new Error("EIO"), { code: "EIO" });
              await afterGate?.(handlePaths.get(this)!);
            }
          },
        );
      } finally {
        if (tag !== undefined && isSource(handlePaths.get(this))) readsInFlight--;
      }
    }),
    spyOn(prototype, "stat").mockImplementation(function (this: object, ...args: unknown[]) {
      return observed(context.getStore(), () => originals.stat.apply(this, args));
    }),
    spyOn(prototype, "close").mockImplementation(function (this: object, ...args: unknown[]) {
      return observed(context.getStore(), () => originals.close.apply(this, args));
    }),
  ];

  const real = createEvaluator({
    provider: "vercel",
    apiKey: "fixture",
    signal: controller.signal,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (controller.signal.aborted) dispatchedAfterAbort++;
      if ("priority" in body.questions) {
        dispatched.push(body.state?.path ?? "");
        log.push(`dispatch:${body.state?.path ?? ""}`);
      }
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.9 }]),
        ),
      });
    },
  });
  let invoked = 0;
  const evaluator = {
    get requests() {
      return real.requests;
    },
    evaluate: ((
      request: { questions: object },
      policy?: { beforeAttempt?: () => Promise<void> },
    ) => {
      const before = policy?.beforeAttempt;
      if (!before || !(options.allCalls || "priority" in request.questions))
        return real.evaluate(request as never, policy as never);
      // Number each check when the evaluator asks for it; its filesystem work runs in that context.
      const numbered = () => {
        const tag = ++invoked;
        log.push(`invoked:${tag}`);
        return context.run(tag, before).then(
          () => {
            log.push(`released:${tag}`);
          },
          (error) => {
            log.push(`rejected:${tag}`);
            throw error;
          },
        );
      };
      return real.evaluate(request as never, { ...policy, beforeAttempt: numbered } as never);
    }) as typeof real.evaluate,
  };
  return {
    root,
    controller,
    dispatched,
    log,
    release: () => release(),
    get dispatchedAfterAbort() {
      return dispatchedAfterAbort;
    },
    get peakReads() {
      return peakReads;
    },
    /** Checks that have reached the hold point (a content read, or a first look at metadata). */
    get reached() {
      return reached.size;
    },
    /** Path of the file a check looked at first. */
    pathOf: (tag: number) => checks.get(tag)?.path,
    tagsReached: () => [...reached],
    holderTag: () => holder,
    /** Filesystem calls made by one check, or by all of them. */
    operations: (tag?: number) =>
      tag === undefined
        ? [...checks.values()].reduce((sum, check) => sum + check.activity, 0)
        : (checks.get(tag)?.activity ?? 0),
    /** Bytes returned by content reads of source files. */
    contentBytes: (tag?: number) =>
      tag === undefined
        ? [...checks.values()].reduce((sum, check) => sum + check.bytes, 0)
        : (checks.get(tag)?.bytes ?? 0),
    contentReads: (tag?: number) =>
      tag === undefined
        ? [...checks.values()].reduce((sum, check) => sum + check.reads, 0)
        : (checks.get(tag)?.reads ?? 0),
    afterRelease(handler: (path: string) => Promise<void>) {
      afterGate = handler;
    },
    /** The held check fails with an I/O error as soon as it is released. */
    failHeldCheck() {
      failHeld = true;
    },
    /** Resolves when `count` file assessments have reached the provider. */
    dispatchReached(count: number) {
      return until(() => dispatched.length >= count, `${count} requests at the provider`);
    },
    /** Resolves once `count` checks reached the hold point. */
    async reachedCount(count: number) {
      await until(() => reached.size >= count, `${count} checks at the hold point`);
    },
    /**
     * Resolves when the check has finished validating and is waiting for its turn: nothing in flight, its
     * last completed call was a look at its source, and it started nothing for a whole event-loop turn.
     */
    async idle(tag: number) {
      const check = state(tag);
      for (let turns = 0; turns < 100_000; turns++) {
        const activity = check.activity;
        await turn();
        if (check.pending === 0 && check.activity === activity && check.lastDone === "source-lstat")
          return;
      }
      throw new Error(`Check ${tag} never finished validating`);
    },
    run() {
      running = retrieve({ root, query: "record behavior", signal: controller.signal }, evaluator);
      return running;
    },
    async dispose() {
      release();
      // Let an outstanding retrieval finish before the spies and the fixture go away.
      await running?.catch(() => {});
      for (const spy of spies) spy.mockRestore();
      clock?.mockRestore();
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type CheckFixture = Awaited<ReturnType<typeof checkFixture>>;
