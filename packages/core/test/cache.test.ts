import { posix, testIfDocker as test } from "../../../test/helpers/docker";
import { afterEach, expect, spyOn } from "bun:test";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
  chmod,
  mkdir,
  symlink,
} from "node:fs/promises";
import * as fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvaluationCache, type CacheInput } from "../src/cache";

const roots: string[] = [];
const restores: Array<() => void> = [];
const releases: Array<() => void> = [];
const outstanding: Array<Promise<unknown>> = [];
afterEach(async () => {
  // A failed test can leave a pass held and saves waiting; free and finish them before the
  // filesystem spies and the fixture go away.
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(outstanding.splice(0));
  for (const restore of restores.splice(0)) restore();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "devgrep-cache-"));
  roots.push(root);
  return join(root, "cache");
}
const input = {
  namespace: {
    model: "jev",
    provider: "gateway",
    policyVersion: "policy1",
    promptVersion: "prompt1",
  },
  request: {
    state: {
      source: "SOURCE_SENTINEL private code",
      credential: "API_KEY_SENTINEL",
      path: "source.ts",
    },
    questions: ["question1", "question2"],
  },
} satisfies CacheInput;

test("exact requests reuse numeric answers without persisting source or credentials", async () => {
  const dir = await directory();
  const cache = createEvaluationCache({ directory: dir });
  expect(await cache.get(input)).toBeUndefined();
  await cache.put(input, { question1: 0.75, question2: 0 });
  expect(await cache.get(input)).toEqual({ question1: 0.75, question2: 0 });
  const names = await readdir(join(dir, "entries"));
  expect(names.every((name) => /^[a-f0-9]{64}\.json$/.test(name))).toBe(true);
  const saved = await readFile(join(dir, "entries", names[0]!), "utf8");
  expect(saved).not.toContain("SOURCE_SENTINEL");
  expect(saved).not.toContain("source.ts");
  expect(saved).not.toContain("API_KEY_SENTINEL");
  if (posix) {
    expect((await stat(join(dir, "entries", names[0]!))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  }
  expect(cache.stats()).toEqual({ hits: 1, misses: 1, issues: [] });
});

test("source, path, query, ordered questions and namespace changes cannot reuse another request", async () => {
  const cache = createEvaluationCache({ directory: await directory() });
  await cache.put(input, { question1: 0.8 });
  const variants: CacheInput[] = [
    {
      ...input,
      request: {
        ...input.request,
        state: { ...input.request.state, source: "different same-size source" },
      },
    },
    {
      ...input,
      request: { ...input.request, state: { ...input.request.state, path: "other.ts" } },
    },
    { ...input, request: { ...input.request, questions: ["question2", "question1"] } },
    { ...input, request: { ...input.request, query: "different question" } },
    ...["model", "provider", "endpoint", "protocol", "policyVersion", "promptVersion"].map(
      (name) => ({
        ...input,
        namespace: { ...input.namespace, [name]: "changed" },
      }),
    ),
  ];
  for (const variant of variants) expect(await cache.get(variant)).toBeUndefined();
  expect(await cache.get(input)).toEqual({ question1: 0.8 });
});

test("TTL expiry and disabled caching are misses without filesystem side effects", async () => {
  let clock = 1000;
  const dir = await directory();
  const cache = createEvaluationCache({ directory: dir, ttlMs: 100, now: () => clock });
  await cache.put(input, { question1: 0.5 });
  clock = 1099;
  expect(await cache.get(input)).toEqual({ question1: 0.5 });
  clock = 1100;
  expect(await cache.get(input)).toBeUndefined();
  expect(cache.stats().issues).toEqual([]);
  const disabledDir = await directory();
  const disabled = createEvaluationCache({ directory: disabledDir, enabled: false });
  await disabled.put(input, { question1: 0.9 });
  expect(await disabled.get(input)).toBeUndefined();
  expect(await stat(disabledDir).catch(() => undefined)).toBeUndefined();
  const bypass = createEvaluationCache({
    directory: dir,
    enabled: false,
    ttlMs: 100,
    now: () => 1050,
  });
  expect(await bypass.get(input)).toBeUndefined();
  await bypass.clear();
  await bypass.clear();
  expect(await readdir(dir)).toEqual([]);
});

test("corrupt, incompatible and unreadable entries degrade to counted misses", async () => {
  const dir = await directory();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(input, { question1: 0.8 });
  const file = join(dir, "entries", (await readdir(join(dir, "entries")))[0]!);
  for (const contents of [
    "{broken",
    JSON.stringify({ schema: 1, createdAt: Date.now(), answers: { question1: "not numeric" } }),
    JSON.stringify({ schema: 100, createdAt: Date.now(), answers: { question1: 1 } }),
  ]) {
    await writeFile(file, contents);
    expect(await cache.get(input)).toBeUndefined();
  }
  await cache.put(input, { question1: 0.2 });
  if (posix) {
    await chmod(file, 0);
    try {
      expect(await cache.get(input)).toBeUndefined();
    } finally {
      await chmod(file, 0o600);
    }
  }
  expect(cache.stats().issues).toEqual([
    { kind: "cache_corrupt", count: 3 },
    ...(posix ? [{ kind: "cache_unavailable", count: 1 }] : []),
  ]);
  expect(await cache.get(input)).toEqual({ question1: 0.2 });
});

test("concurrent writers publish complete answers and clear permits later fresh writes", async () => {
  const dir = await directory();
  const caches = [
    createEvaluationCache({ directory: dir }),
    createEvaluationCache({ directory: dir }),
  ];
  await Promise.all(
    caches.map((cache, index) => cache.put(input, { question1: index, question2: 1 - index })),
  );
  const value = await caches[0]!.get(input);
  expect([
    { question1: 0, question2: 1 },
    { question1: 1, question2: 0 },
  ]).toContainEqual(value);
  await Promise.all([
    caches[0]!.clear(),
    caches[1]!.put(input, { question1: 0.5 }),
    caches[0]!.get(input),
  ]);
  await caches[1]!.put(input, { question1: 0.25 });
  expect(await caches[0]!.get(input)).toEqual({ question1: 0.25 });
  await caches[0]!.clear();
  await caches[0]!.clear();
  expect(await caches[1]!.get(input)).toBeUndefined();
});

test("byte bounds retain valid entries and oversized answers bypass persistence visibly", async () => {
  const dir = await directory();
  const cache = createEvaluationCache({ directory: dir, maxBytes: 180 });
  for (let index = 0; index < 8; index++)
    await cache.put({ ...input, request: { index } }, { question1: index / 8 });
  const names = await readdir(join(dir, "entries"));
  let bytes = 0;
  for (const name of names) {
    const file = join(dir, "entries", name);
    bytes += (await stat(file)).size;
    expect(JSON.parse(await readFile(file, "utf8")).answers.question1).toBeGreaterThanOrEqual(0);
  }
  expect(bytes).toBeLessThanOrEqual(180);
  expect(bytes).toBeGreaterThan(0);
  await cache.put(input, { ["large".repeat(100)]: 1 });
  expect(await cache.get(input)).toBeUndefined();
  expect(cache.stats().issues).toEqual([{ kind: "cache_limit", count: 1 }]);
});

test("clear removes an abandoned detached generation even when no active entries remain", async () => {
  const dir = await directory();
  const detached = join(dir, ".cleared-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  await mkdir(detached, { recursive: true });
  await writeFile(join(detached, "old.json"), "old answer");
  const cache = createEvaluationCache({ directory: dir });
  await cache.clear();
  expect(await readdir(dir)).toEqual([]);
});

test("unavailable or symlinked cache locations never throw or modify the target", async () => {
  const target = await directory();
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "sentinel"), "DO_NOT_TOUCH");
  const alias = await directory();
  await symlink(target, alias, "junction");
  const cache = createEvaluationCache({ directory: alias });
  expect(await cache.get(input)).toBeUndefined();
  await cache.put(input, { question1: 1 });
  await cache.clear();
  expect(await readFile(join(target, "sentinel"), "utf8")).toBe("DO_NOT_TOUCH");
  expect(await readdir(target)).toEqual(["sentinel"]);
  expect(cache.stats().issues).toEqual([{ kind: "cache_unavailable", count: 3 }]);
});

// --- Amortized maintenance -------------------------------------------------------------------
// Observed at the filesystem edge: a "walk" is one opendir of the entries directory.
const entryFile = /entries[\\/][a-f0-9]{64}\.json$/;
const MiB = 1024 * 1024;
function watch() {
  const realOpendir = fsp.opendir;
  const realLstat = fsp.lstat;
  const realOpen = fsp.open;
  const realRename = fsp.rename;
  const events: string[] = [];
  let staged = 0;
  const stagedWaiters: Array<{ count: number; resolve: () => void }> = [];
  let onRename: ((to: string) => Promise<void>) | undefined;
  let gate: Promise<void> | undefined;
  let held = 0;
  let failWalks = 0;
  let onLstat: ((path: string) => Promise<void>) | undefined;
  let onOpen: ((path: string) => Promise<void>) | undefined;
  const isEntries = (path: unknown) => String(path).endsWith("entries");
  const opendir = spyOn(fsp, "opendir").mockImplementation((async (
    path: never,
    ...rest: never[]
  ) => {
    if (isEntries(path)) {
      events.push("walk");
      if (failWalks > 0) {
        failWalks--;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      if (gate) {
        held++;
        await gate;
      }
    }
    return (realOpendir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never);
  const lstat = spyOn(fsp, "lstat").mockImplementation((async (path: never, ...rest: never[]) => {
    if (entryFile.test(String(path))) {
      events.push(`lstat ${String(path)}`);
      await onLstat?.(String(path));
    }
    return (realLstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never);
  const open = spyOn(fsp, "open").mockImplementation((async (path: never, ...rest: never[]) => {
    if (entryFile.test(String(path))) {
      events.push(`open ${String(path)}`);
      await onOpen?.(String(path));
    }
    const handle = await (realOpen as (...args: unknown[]) => Promise<{ close(): Promise<void> }>)(
      path,
      ...rest,
    );
    if (/\.pending-/.test(String(path))) {
      // A save has finished writing its pending file once this handle is closed.
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        staged++;
        for (const waiter of stagedWaiters.filter((entry) => staged >= entry.count))
          waiter.resolve();
      };
    }
    return handle;
  }) as never);
  const rename = spyOn(fsp, "rename").mockImplementation((async (from: never, to: never) => {
    const target = String(to);
    if (entryFile.test(target)) {
      events.push(`rename:start ${target}`);
      await onRename?.(target);
    }
    const result = await (realRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    if (entryFile.test(target)) events.push(`rename:done ${target}`);
    return result;
  }) as never);
  restores.push(() => {
    opendir.mockRestore();
    lstat.mockRestore();
    open.mockRestore();
    rename.mockRestore();
  });
  return {
    events,
    get walks() {
      return events.filter((event) => event === "walk").length;
    },
    get entryOperations() {
      return events.filter((event) => event.startsWith("lstat") || event.startsWith("open")).length;
    },
    /** Walks that reach the entries directory wait here until release(). */
    hold() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      held = 0;
      const open = () => {
        gate = undefined;
        release();
      };
      releases.push(open);
      return open;
    },
    heldWalks: () => held,
    failNextWalks(count: number) {
      failWalks = count;
    },
    onLstat(handler: (path: string) => Promise<void>) {
      onLstat = handler;
    },
    onOpen(handler: (path: string) => Promise<void>) {
      onOpen = handler;
    },
    onRename(handler: (to: string) => Promise<void>) {
      onRename = handler;
    },
    /** Saves that have finished writing their pending file, so far. */
    get staged() {
      return staged;
    },
    /** Resolves once this many saves in all have finished writing their pending file. */
    stagedCount(count: number) {
      if (staged >= count) return Promise.resolve();
      return new Promise<void>((resolve) => stagedWaiters.push({ count, resolve }));
    },
  };
}
async function settle(until: () => boolean) {
  // Filesystem completions arrive from the OS, so wait on real timers; the cap only bounds a failing run.
  for (let turn = 0; turn < 1000 && !until(); turn++)
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  expect(until()).toBe(true);
}
const digest = (seed: string | number) =>
  createHash("sha256").update(String(seed)).digest("hex") + ".json";
async function populate(dir: string, entries: Array<{ name: string; createdAt: number }>) {
  await mkdir(join(dir, "entries"), { recursive: true });
  for (const { name, createdAt } of entries)
    await writeFile(
      join(dir, "entries", name),
      JSON.stringify({ schema: 1, createdAt, answers: { q: 0.5 } }),
    );
}
/** The smallest cap whose eviction budget (cap minus its margin of min(1 MiB, cap / 8)) holds `budget` bytes. */
function capFor(budget: number) {
  let cap = budget;
  while (cap - Math.min(MiB, Math.floor(cap / 8)) < budget) cap++;
  return cap;
}
const request = (index: number | string) => ({ ...input, request: { index } });
const big = (index: number, size = 100_000) => ({ [`k${index}`.padEnd(size, "x")]: 1 });
/** The entry file a key is stored in, found by saving it alone in a scratch cache. */
async function entryNameFor(key: CacheInput) {
  const dir = await directory();
  await createEvaluationCache({ directory: dir }).put(key, { q: 0.5 });
  const names = await readdir(join(dir, "entries"));
  expect(names).toHaveLength(1);
  return names[0]!;
}
/** A gate a test opens explicitly; it is also opened if the test fails, so held work can finish. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  releases.push(open);
  return { open, opened };
}
/** Counts resolved promises, so a test can wait for "all but the save that started the pass". */
function track(promises: Array<Promise<unknown>>) {
  const state = { count: 0 };
  outstanding.push(...promises);
  for (const promise of promises) void promise.then(() => state.count++);
  return state;
}
async function diskBytes(dir: string) {
  let total = 0;
  for (const name of await readdir(join(dir, "entries")))
    total += (await stat(join(dir, "entries", name))).size;
  return total;
}
async function entrySize() {
  const dir = await directory();
  await createEvaluationCache({ directory: dir, now: () => 1000 }).put(request("size"), { q: 0.5 });
  return diskBytes(dir);
}

test("hundreds of small puts walk the cache once instead of once per put", async () => {
  const dir = await directory();
  await populate(
    dir,
    Array.from({ length: 400 }, (_, index) => ({ name: digest(index), createdAt: Date.now() })),
  );
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  for (let index = 0; index < 300; index++) await cache.put(request(index), { q: index / 1000 });
  expect(seen.walks).toBe(1);
  // One pass over the 400 + 1 entries and one destination check per put, not 300 passes.
  expect(seen.entryOperations).toBeLessThan(2 * (401 + 300));
  for (const index of [0, 150, 299])
    expect(await cache.get(request(index))).toEqual({ q: index / 1000 });
  expect(cache.stats().issues).toEqual([]);
});

test("concurrent first puts share one initial walk", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await Promise.all(Array.from({ length: 300 }, (_, index) => cache.put(request(index), { q: 1 })));
  expect(seen.walks).toBe(1);
  expect((await readdir(join(dir, "entries"))).length).toBe(300);
  expect(await cache.get(request(123))).toEqual({ q: 1 });
});

test("maintenance runs once about 1 MiB has been written since the last pass, not before", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), big(0));
  const firstSize = await diskBytes(dir);
  expect(seen.walks).toBe(1);
  let total = firstSize;
  for (let index = 1; index < 40; index++) {
    const before = seen.walks;
    await cache.put(request(index), big(index));
    const written = (await diskBytes(dir)) - firstSize;
    total = written;
    if (written < MiB) expect(seen.walks).toBe(1);
    else {
      expect(before).toBe(1);
      expect(seen.walks).toBe(2);
      break;
    }
  }
  expect(total).toBeGreaterThanOrEqual(MiB);
  // The counter starts over after a pass.
  await cache.put(request("after"), big(99));
  expect(seen.walks).toBe(2);
});

test("a failed write is not counted and leaves no pending file", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), { q: 1 });
  const rename = spyOn(fsp, "rename").mockRejectedValue(new Error("EIO"));
  restores.push(() => rename.mockRestore());
  for (let index = 0; index < 12; index++) await cache.put(request(index), big(index));
  rename.mockRestore();
  expect(cache.stats().issues).toEqual([{ kind: "cache_unavailable", count: 12 }]);
  expect(await readdir(join(dir, "entries"))).toHaveLength(1);
  // 1.2 MB were attempted; only the 0.5 MB that landed may count toward the next pass.
  for (let index = 0; index < 5; index++) await cache.put(request(`ok${index}`), big(index));
  expect(seen.walks).toBe(1);
});

test("overwriting one key does not inflate the size estimate", async () => {
  const size = await entrySize();
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({
    directory: dir,
    maxBytes: size * 3,
    now: () => 1000,
  });
  for (let index = 0; index < 30; index++) await cache.put(request("same"), { q: index % 2 });
  expect(seen.walks).toBe(1);
  expect(await readdir(join(dir, "entries"))).toHaveLength(1);
  expect(await cache.get(request("same"))).toEqual({ q: 1 });
});

test("sequential saves never leave the cache above its cap and still avoid a walk per save", async () => {
  const size = await entrySize();
  const maxBytes = size * 80;
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, maxBytes, now: () => 1000 });
  for (let index = 0; index < 200; index++) {
    await cache.put(request(index), { q: 0.5 });
    expect(await diskBytes(dir)).toBeLessThanOrEqual(maxBytes);
  }
  // A pass evicts below the cap by a margin, so the next pass is a margin's worth of saves away.
  expect(seen.walks).toBeGreaterThan(1);
  expect(seen.walks).toBeLessThan(30);
  expect(cache.stats().issues).toEqual([]);
});

test("the cap is soft while a pass runs: other writers are not held and the pass restores the bound", async () => {
  const size = await entrySize();
  const maxBytes = size * 10;
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, maxBytes, now: () => 1000 });
  await cache.put(request("first"), { q: 0.5 });
  const release = seen.hold();
  const puts = Array.from({ length: 40 }, (_, index) => cache.put(request(index), { q: 0.5 }));
  await settle(() => seen.heldWalks() === 1);
  // Every writer except the one that started the pass finishes without waiting for it.
  const done = track(puts);
  await settle(() => done.count === 39);
  expect(seen.walks).toBe(2);
  expect(seen.heldWalks()).toBe(1);
  expect(await diskBytes(dir)).toBeGreaterThan(maxBytes);
  release();
  await Promise.all(puts);
  expect(seen.walks).toBe(2);
  expect(await diskBytes(dir)).toBeLessThanOrEqual(maxBytes);
});

test("a file published while a pass runs is counted once", async () => {
  const size = await entrySize();
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, maxBytes: size * 40, now: () => 1000 });
  await cache.put(request("first"), { q: 0.5 });
  for (let index = 0; index < 29; index++) await cache.put(request(`fill${index}`), { q: 0.5 });
  expect(seen.walks).toBe(1);
  const release = seen.hold();
  const puts = Array.from({ length: 20 }, (_, index) => cache.put(request(index), { q: 0.5 }));
  await settle(() => seen.heldWalks() === 1);
  const done = track(puts);
  await settle(() => done.count === 19);
  release();
  await Promise.all(puts);
  expect(seen.walks).toBe(2);
  // The pass kept at most the cap; the nine files published while it waited are in that total.
  // Counting them again would put the next save over the cap and walk the cache for no growth.
  await cache.put(request("next"), { q: 0.5 });
  expect(seen.walks).toBe(2);
});

const grown = { ["x".repeat(60_000)]: 1 };

test("saves of one key publish one at a time", async () => {
  const key = await entryNameFor(request("key"));
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, maxBytes: 100_000, now: () => 1000 });
  await cache.put(request("first"), { q: 0.5 });
  await cache.put(request("key"), { q: 0.5 });
  const before = seen.events.length;
  const staged = seen.staged;
  // The first save to reach the entry is held after measuring it, just before it replaces it.
  const replacing = gate();
  const atRename = gate();
  let held = false;
  seen.onRename(async (to) => {
    if (!to.endsWith(key) || held) return;
    held = true;
    atRename.open();
    await replacing.opened;
  });
  const saves = [cache.put(request("key"), grown), cache.put(request("key"), grown)];
  track(saves);
  await atRename.opened;
  // Both saves have written their pending file, so the second one is ready to measure the entry.
  await seen.stagedCount(staged + 2);
  replacing.open();
  await Promise.all(saves);
  const order = seen.events
    .slice(before)
    .filter((event) => event.endsWith(key))
    .map((event) => (event.startsWith("lstat") ? "measure" : event.split(" ")[0]));
  // The second save measured only after the first had replaced the entry, and so saw the new size.
  expect(order).toEqual([
    "measure",
    "rename:start",
    "rename:done",
    "measure",
    "rename:start",
    "rename:done",
  ]);
  expect(cache.stats().issues).toEqual([]);
});

test("overwriting one key repeatedly is counted as one entry, not as growth each time", async () => {
  const dir = await directory();
  const seen = watch();
  // 60 KB twice more would pass this cap if each overwrite were counted as growth.
  const cache = createEvaluationCache({ directory: dir, maxBytes: 100_000, now: () => 1000 });
  await cache.put(request("first"), { q: 0.5 });
  await cache.put(request("key"), { q: 0.5 });
  for (let index = 0; index < 4; index++)
    await cache.put(request("key"), { ["x".repeat(60_000)]: index });
  expect(await diskBytes(dir)).toBeLessThan(70_000);
  expect(seen.walks).toBe(1);
  expect(cache.stats().issues).toEqual([]);
});

test("a save of one key is not held back by a slow save of another", async () => {
  const slow = await entryNameFor(request("slow"));
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), { q: 0.5 });
  const replacing = gate();
  const atRename = gate();
  seen.onRename(async (to) => {
    if (!to.endsWith(slow)) return;
    atRename.open();
    await replacing.opened;
  });
  const held = cache.put(request("slow"), { q: 1 });
  track([held]);
  await atRename.opened;
  // This resolves while the other save is stopped at its rename.
  await cache.put(request("other"), { q: 2 });
  expect(await cache.get(request("other"))).toEqual({ q: 2 });
  expect(await cache.get(request("slow"))).toBeUndefined();
  replacing.open();
  await held;
  expect(await cache.get(request("slow"))).toEqual({ q: 1 });
});

test("a save that replaces an entry the pass already inspected keeps the size exact", async () => {
  const key = await entryNameFor(request("key"));
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, maxBytes: 1_500_000, now: () => 1000 });
  await cache.put(request("key"), { q: 0.5 });
  let hold: Promise<void> | undefined;
  let reached!: () => void;
  const inspected = new Promise<void>((resolve) => {
    reached = resolve;
  });
  seen.onOpen(async (path) => {
    // The pass has measured the small entry and is about to read its creation time.
    if (hold && path.endsWith(key)) {
      reached();
      await hold;
    }
  });
  let release!: () => void;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  // Twelve 90 KB saves pass 1 MiB written and start the held pass.
  const filler = [];
  for (let index = 0; index < 12; index++)
    filler.push(cache.put(request(index), big(index, 90_000)));
  track(filler);
  await inspected;
  await cache.put(request("key"), big(99, 90_000));
  release();
  await Promise.all(filler);
  expect(seen.walks).toBe(2);
  // 13 entries of 90 KB are now on disk. The cap is passed with the 17th, not the 16th or 18th.
  for (let index = 0; index < 3; index++)
    await cache.put(request(`more${index}`), big(100 + index, 90_000));
  expect(seen.walks).toBe(2);
  await cache.put(request("more3"), big(103, 90_000));
  expect(seen.walks).toBe(3);
});

test("a pass that began before clear cannot restore the old accounting", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), big(0, 1000));
  const release = seen.hold();
  const puts = Array.from({ length: 11 }, (_, index) =>
    cache.put(request(index), big(index, 100_000)),
  );
  const done = track(puts);
  await settle(() => seen.heldWalks() === 1);
  await settle(() => done.count === 10);
  await cache.clear();
  // This save creates the new generation while the old pass is still waiting to read it.
  await cache.put(request("fresh"), big(7, 1000));
  release();
  await Promise.all(puts);
  expect(seen.walks).toBe(2);
  // The old pass described a cache that no longer exists, so this cache starts from nothing again.
  await cache.put(request("after"), big(50, 1000));
  expect(seen.walks).toBe(3);
});
test("a threshold crossed during a pass is handled by exactly one further pass", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), { q: 1 });
  const release = seen.hold();
  const trigger = Array.from({ length: 11 }, (_, index) => cache.put(request(index), big(index)));
  await settle(() => seen.heldWalks() === 1);
  const done = track(trigger);
  await settle(() => done.count === 10);
  // 1.1 MB more is written while the pass waits: that alone is a pass worth of growth.
  for (let index = 0; index < 11; index++)
    await cache.put(request(`during${index}`), big(50 + index));
  expect(seen.walks).toBe(2);
  release();
  await Promise.all(trigger);
  await cache.put(request("next"), { q: 1 });
  expect(seen.walks).toBe(3);
  await cache.put(request("after"), { q: 1 });
  expect(seen.walks).toBe(3);
});

test("writes made while a pass is running still count toward the next pass", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  await cache.put(request("first"), { q: 1 });
  const release = seen.hold();
  const trigger = Array.from({ length: 11 }, (_, index) => cache.put(request(index), big(index)));
  track(trigger);
  await settle(() => seen.heldWalks() === 1);
  expect(seen.walks).toBe(2);
  // 0.6 MB lands during the pass: below the threshold alone, so no pass of its own.
  for (let index = 0; index < 6; index++)
    await cache.put(request(`during${index}`), big(50 + index));
  expect(seen.walks).toBe(2);
  release();
  await Promise.all(trigger);
  expect(seen.walks).toBe(2);
  // 0.6 MB (during the pass) + 0.5 MB crosses 1 MiB only if the earlier writes were remembered.
  for (let index = 0; index < 5; index++)
    await cache.put(request(`after${index}`), big(80 + index));
  expect(seen.walks).toBe(3);
});
test("maintenance deletes entries expired at the TTL boundary and keeps the rest", async () => {
  const dir = await directory();
  await populate(dir, [
    { name: digest("expired"), createdAt: 4000 },
    { name: digest("live"), createdAt: 4001 },
    { name: digest("future"), createdAt: 6000 },
  ]);
  await writeFile(join(dir, "entries", digest("corrupt")), "{broken");
  const cache = createEvaluationCache({ directory: dir, ttlMs: 1000, now: () => 5000 });
  await cache.put(request("new"), { q: 1 });
  const names = await readdir(join(dir, "entries"));
  expect(names).not.toContain(digest("expired"));
  for (const kept of ["live", "future", "corrupt"]) expect(names).toContain(digest(kept));
  expect(names).toHaveLength(4);
  expect(await cache.get(request("new"))).toEqual({ q: 1 });
  expect(cache.stats().issues).toEqual([]);
});

test("expired entries do not use the byte budget", async () => {
  const size = await entrySize();
  const dir = await directory();
  await populate(dir, [
    ...Array.from({ length: 3 }, (_, index) => ({ name: digest(`old${index}`), createdAt: 4000 })),
    ...Array.from({ length: 3 }, (_, index) => ({ name: digest(`live${index}`), createdAt: 4500 })),
  ]);
  const cache = createEvaluationCache({
    directory: dir,
    ttlMs: 1000,
    maxBytes: capFor(size * 4),
    now: () => 5000,
  });
  await cache.put(request("new"), { q: 0.5 });
  const names = await readdir(join(dir, "entries"));
  // The budget holds exactly the 3 live entries and the new one.
  expect(names).toHaveLength(4);
  for (let index = 0; index < 3; index++) expect(names).toContain(digest(`live${index}`));
  expect(await cache.get(request("new"))).toEqual({ q: 0.5 });
});

test("over-budget eviction keeps the entries a pass meets first, as before", async () => {
  const size = await entrySize();
  const dir = await directory();
  await populate(
    dir,
    Array.from({ length: 6 }, (_, index) => ({ name: digest(`live${index}`), createdAt: 4500 })),
  );
  const seen = watch();
  const cache = createEvaluationCache({
    directory: dir,
    ttlMs: 1000,
    maxBytes: capFor(size * 4),
    now: () => 5000,
  });
  await cache.put(request("new"), { q: 0.5 });
  const scanned = seen.events
    .slice(seen.events.indexOf("walk"))
    .filter((event) => event.startsWith("lstat "))
    .map((event) => event.slice(6).split(/[\\/]/).pop()!);
  const kept = (await readdir(join(dir, "entries"))).sort();
  expect(scanned).toHaveLength(7);
  expect(kept).toEqual(scanned.slice(0, 4).sort());
  expect(await diskBytes(dir)).toBe(size * 4);
});
for (const phase of ["lstat", "open"] as const)
  test(`an entry that vanishes before its ${phase} during a pass is skipped silently`, async () => {
    const dir = await directory();
    await populate(
      dir,
      Array.from({ length: 5 }, (_, index) => ({ name: digest(index), createdAt: 4500 })),
    );
    const victim = join(dir, "entries", digest(2));
    const seen = watch();
    let vanished = 0;
    const vanish = async (path: string) => {
      if (path !== victim) return;
      vanished++;
      await rm(path, { force: true });
    };
    // Only the pass reaches the victim: the put never opens or inspects entries it did not write.
    if (phase === "lstat") seen.onLstat(vanish);
    else seen.onOpen(vanish);
    const cache = createEvaluationCache({ directory: dir, ttlMs: 1000, now: () => 5000 });
    await cache.put(request("new"), { q: 1 });
    expect(vanished).toBe(1);
    expect(await readdir(join(dir, "entries"))).toHaveLength(5);
    expect(await cache.get(request("new"))).toEqual({ q: 1 });
    expect(cache.stats().issues).toEqual([]);
  });

test("a failed initial walk keeps the entry and the next put retries it", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir });
  seen.failNextWalks(1);
  await cache.put(request("one"), { q: 1 });
  expect(await cache.get(request("one"))).toEqual({ q: 1 });
  expect(cache.stats().issues).toEqual([{ kind: "cache_unavailable", count: 1 }]);
  await cache.put(request("two"), { q: 2 });
  await cache.put(request("three"), { q: 3 });
  expect(seen.walks).toBe(2);
  expect(cache.stats().issues).toEqual([{ kind: "cache_unavailable", count: 1 }]);
});

// --- Maintenance trigger -------------------------------------------------------------------------
// Contract: a pass runs after about 1 MiB of successfully written bytes since the last one, whether the
// writes add entries or replace them, so expired entries are reclaimed within that much write activity.
// Size accounting is separate: a replacement changes the estimate only by the size difference.
test("successful overwrites count as work: one pass per MiB written, with no growth to scan for", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, now: () => 1000 });
  await cache.put(request("key"), big(0));
  const size = await diskBytes(dir);
  const saves = 24;
  for (let index = 0; index < saves; index++) await cache.put(request("key"), big(0));
  const perPass = Math.ceil(MiB / size);
  expect(seen.walks).toBe(1 + Math.floor(saves / perPass));
  expect(await readdir(join(dir, "entries"))).toHaveLength(1);
  expect(await diskBytes(dir)).toBe(size);
  expect(cache.stats().issues).toEqual([]);
});

test("a long-lived cache that only overwrites still reclaims an unrelated expired entry", async () => {
  let clock = 1500;
  const dir = await directory();
  await populate(dir, [{ name: digest("unrelated"), createdAt: 1000 }]);
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, ttlMs: 1000, now: () => clock });
  await cache.put(request("hot"), big(0));
  expect(await readdir(join(dir, "entries"))).toContain(digest("unrelated"));
  expect(seen.walks).toBe(1);
  // Time passes and the unrelated entry expires; the instance keeps replacing its own.
  clock = 3000;
  const size = await diskBytes(dir);
  const perPass = Math.ceil(MiB / (size - 49));
  for (let index = 0; index < perPass - 1; index++) await cache.put(request("hot"), big(0));
  expect(seen.walks).toBe(1);
  expect(await readdir(join(dir, "entries"))).toContain(digest("unrelated"));
  await cache.put(request("hot"), big(0));
  expect(seen.walks).toBe(2);
  expect(await readdir(join(dir, "entries"))).not.toContain(digest("unrelated"));
  expect(await cache.get(request("hot"))).toEqual(big(0));
});

test("a failed overwrite is not counted and keeps the previous entry", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, now: () => 1000 });
  await cache.put(request("key"), { q: 0.25 });
  const rename = spyOn(fsp, "rename").mockRejectedValue(new Error("EIO"));
  restores.push(() => rename.mockRestore());
  for (let index = 0; index < 12; index++) await cache.put(request("key"), big(index));
  rename.mockRestore();
  expect(cache.stats().issues).toEqual([{ kind: "cache_unavailable", count: 12 }]);
  expect(await cache.get(request("key"))).toEqual({ q: 0.25 });
  // 1.2 MB were attempted; only what lands counts, so five saves of 100 KB stay under the threshold.
  for (let index = 0; index < 5; index++) await cache.put(request("key"), big(index));
  expect(seen.walks).toBe(1);
});

test("overwrites made while a pass runs still count toward exactly one further pass", async () => {
  const dir = await directory();
  const seen = watch();
  const cache = createEvaluationCache({ directory: dir, now: () => 1000 });
  await cache.put(request("key"), big(0));
  const size = await diskBytes(dir);
  const perPass = Math.ceil(MiB / size);
  const release = seen.hold();
  const starters = Array.from({ length: perPass }, () => cache.put(request("key"), big(0)));
  const done = track(starters);
  await settle(() => seen.heldWalks() === 1);
  await settle(() => done.count === perPass - 1);
  // A full pass worth of replacements lands while the pass waits.
  for (let index = 0; index < perPass; index++) await cache.put(request("key"), big(0));
  expect(seen.walks).toBe(2);
  release();
  await Promise.all(starters);
  await cache.put(request("key"), big(0));
  expect(seen.walks).toBe(3);
  await cache.put(request("key"), big(0));
  expect(seen.walks).toBe(3);
});
