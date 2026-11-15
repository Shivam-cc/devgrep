// Filesystem-operation benchmark for the answer cache, source freshness checks and directory listing.
// Local fixtures and a mocked provider only; no network. Run: bun test/perf/io-counts.bench.ts
// Counts are the evidence; wall-clock times are supporting only and vary between runs.
//
// What the counters cover. Only fs/promises lstat, realpath, opendir and open, and FileHandle.read, are
// observed. Handle stat, close and every other call are not counted, so `lstats` is not a total of the
// metadata operations made. A source file is only ever opened to read its content (the metadata recheck
// of a verified file uses lstat), so `contentOpens` counts content reads.
//
// What the numbers do not show. They describe these fixtures only: 30 small files (or 1,500 listed
// entries), one mocked provider that answers every question alike, a local disk, one platform per run.
// They are not a claim about other repositories, other edit patterns, other platforms or real providers.
// The rows that depend on file age move with how long a run takes, so repeat runs differ.
//
// To compare with the base commit, copy this one file into a checkout of that commit and run it from
// the checkout's root. The last scenario needs test/helpers/source-checks.ts and is skipped without it.
//
// Scenarios, each labelled with the file age that decides whether metadata can vouch for a file:
//   cache-small-puts                          amortized cache maintenance in a long-lived instance
//   cache-expired-entries                     expiry cleanup on the first save of a new cache instance only
//   directory-listing                         one wide, nested directory (lstats per entry)
//   retrieval-files-settled-before-search     files last modified 2.5 s before the search starts
//   retrieval-files-edited-just-before-search the same files searched immediately after being written
//   waiting-check-settled-source-changes      a settled source changes while its check waits its turn
// ageAtFirstReadMs reports the actual age of each file's last change when the search first read it, and
// ageMatchesLabel whether that fits the label (a row where it is false does not measure what it says).
// Files younger than 2 s when read cannot vouch for themselves, so they are reread by later checks until
// they settle. The last scenario separates work done while validating from work done in the ordered turn;
// its counters see only filesystem calls made inside source checks, not the search's other reads.
import { spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvaluationCache } from "../../packages/core/src/cache";
import { createEvaluator } from "../../packages/core/src/evaluator";
import { createFilesystem } from "../../packages/core/src/filesystem";
import { retrieve } from "../../packages/core/src/retrieve";

const checksHelper = new URL("../helpers/source-checks.ts", import.meta.url);
// The age at which a file can vouch for itself; mirrors metadataSettleMs in filesystem.ts.
const settleMs = 2000;

const cacheEntry = /entries[\\/][a-f0-9]{64}\.json$/;
const realOpen = fsp.open;
const realOpendir = fsp.opendir;
const realLstat = fsp.lstat;
const realRealpath = fsp.realpath;
const counts = {
  walks: 0,
  opendirs: 0,
  cacheLstats: 0,
  cacheOpens: 0,
  lstats: 0,
  realpaths: 0,
  sourceOpens: new Map<string, number>(),
  ageAtFirstRead: [] as number[],
  reads: 0,
  bytes: 0,
};
const paths = new WeakMap<object, string>();
const probeRoot = await mkdtemp(join(tmpdir(), "devgrep-bench-probe-"));
await writeFile(join(probeRoot, "probe"), "probe");
const probe = await realOpen(join(probeRoot, "probe"));
const handlePrototype = Object.getPrototypeOf(probe);
const realRead = handlePrototype.read;
await probe.close();
await rm(probeRoot, { recursive: true, force: true });
const spies = [];
spies.push(
  spyOn(fsp, "opendir").mockImplementation((async (path: never, ...rest: never[]) => {
    counts.opendirs++;
    if (String(path).endsWith("entries")) counts.walks++;
    return (realOpendir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never),
  spyOn(fsp, "lstat").mockImplementation((async (path: never, ...rest: never[]) => {
    if (cacheEntry.test(String(path))) counts.cacheLstats++;
    else counts.lstats++;
    return (realLstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never),
  spyOn(fsp, "realpath").mockImplementation((async (path: never, ...rest: never[]) => {
    counts.realpaths++;
    return (realRealpath as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never),
  spyOn(fsp, "open").mockImplementation((async (path: never, ...rest: never[]) => {
    const handle = await (realOpen as (...args: unknown[]) => Promise<object>)(path, ...rest);
    const name = String(path);
    if (cacheEntry.test(name)) counts.cacheOpens++;
    else if (name.includes("devgrep-bench-src") && /\.ts$/.test(name)) {
      if (!counts.sourceOpens.has(name)) {
        // How long ago the file was last modified or changed when it is first read.
        const info = await (
          realLstat as (...args: unknown[]) => Promise<{ mtimeMs: number; ctimeMs: number }>
        )(name);
        counts.ageAtFirstRead.push(Date.now() - Math.max(info.mtimeMs, info.ctimeMs));
      }
      counts.sourceOpens.set(name, (counts.sourceOpens.get(name) ?? 0) + 1);
      paths.set(handle, name);
    }
    return handle;
  }) as never),
  spyOn(handlePrototype, "read").mockImplementation(async function (
    this: object,
    ...args: unknown[]
  ) {
    const result = await realRead.apply(this, args);
    if (paths.has(this)) {
      counts.reads++;
      counts.bytes += result.bytesRead;
    }
    return result;
  }),
);
const restoreSpies = () => spies.forEach((spy) => spy.mockRestore());
function reset() {
  counts.walks = counts.opendirs = counts.cacheLstats = counts.cacheOpens = 0;
  counts.lstats = counts.realpaths = counts.reads = counts.bytes = 0;
  counts.sourceOpens.clear();
  counts.ageAtFirstRead.length = 0;
}
const now = () => Math.round(performance.now());
const report = (scenario: string, fixture: object, measured: object) =>
  console.log(JSON.stringify({ scenario, fixture, ...measured }));
const hash = (seed: string | number) => createHash("sha256").update(String(seed)).digest("hex");
const namespace = { model: "m", provider: "p", policyVersion: "1" };

async function populate(dir: string, count: number, createdAt: number, tag: string) {
  await mkdir(join(dir, "entries"), { recursive: true });
  const body = JSON.stringify({ schema: 1, createdAt, answers: { q: 0.5 } });
  for (let i = 0; i < count; i++)
    await writeFile(join(dir, "entries", `${hash(`${tag}${i}`)}.json`), body);
}

const root = await mkdtemp(join(tmpdir(), "devgrep-bench-src-"));
try {
  // Cache: small saves into a populated cache.
  const live = join(root, "cache-live");
  await populate(live, 2000, Date.now(), "live");
  reset();
  const cache = createEvaluationCache({ directory: live });
  let started = now();
  for (let i = 0; i < 300; i++) await cache.put({ namespace, request: { i } }, { q: 1 });
  report(
    "cache-small-puts",
    { existingEntries: 2000, puts: 300 },
    {
      entryWalks: counts.walks,
      entryLstats: counts.cacheLstats,
      entryOpens: counts.cacheOpens,
      // Every directory opened for reading: whole-cache walks plus the cache root, read on each save.
      opendirs: counts.opendirs,
      ms: now() - started,
    },
  );
  // Cache: expired entries.
  const expired = join(root, "cache-expired");
  await populate(expired, 500, Date.now() - 8 * 24 * 60 * 60 * 1000, "old");
  reset();
  const cache2 = createEvaluationCache({ directory: expired });
  started = now();
  for (let i = 0; i < 100; i++) await cache2.put({ namespace, request: { e: i } }, { q: 1 });
  report(
    "cache-expired-entries",
    { expired: 500, puts: 100, instances: 1 },
    {
      entryWalks: counts.walks,
      entryLstats: counts.cacheLstats,
      entryOpens: counts.cacheOpens,
      opendirs: counts.opendirs,
      filesAfter: (await readdir(join(expired, "entries"))).length,
      ms: now() - started,
    },
  );

  // Directory eligibility: one wide directory below nested ignore files.
  const wide = join(root, "wide");
  const leaf = join(wide, "a", "b", "c", "d");
  await mkdir(leaf, { recursive: true });
  for (const directory of [
    wide,
    join(wide, "a"),
    join(wide, "a", "b"),
    join(wide, "a", "b", "c"),
    leaf,
  ])
    await writeFile(join(directory, ".gitignore"), "*.log\n");
  for (let i = 0; i < 1500; i++) await writeFile(join(leaf, `file${i}.ts`), "x\n");
  const reader = await createFilesystem({ root: wide });
  reset();
  started = now();
  let listed = 0;
  let cursor: string | undefined;
  do {
    const page = await reader.listPage("a/b/c/d", cursor);
    listed += page.entries.length;
    cursor = page.nextCursor;
  } while (cursor);
  await reader.close();
  report(
    "directory-listing",
    { entries: 1500, depth: 4, ignoreFilesPerLevel: 1 },
    {
      listed,
      lstats: counts.lstats,
      lstatsPerEntry: Math.round((counts.lstats / listed) * 10) / 10,
      realpaths: counts.realpaths,
      opendirs: counts.opendirs,
      ms: now() - started,
    },
  );
  // Retrieval: discovery plus repeated freshness checks over 30 source files. The two scenarios differ
  // only in how long ago the files were written when the search starts, which decides whether their
  // metadata can vouch for them (a file modified within the last two seconds before it is read cannot).
  async function retrievalScenario(label: string, waitMs: number, files: "settled" | "recent") {
    const source = join(root, `source-${label}`);
    const sizes: number[] = [];
    for (let group = 0; group < 3; group++)
      await mkdir(join(source, `pkg${group}`), { recursive: true });
    for (let i = 0; i < 30; i++) {
      const body = `export function record${i}() { return ${i}; }\n`.repeat(i < 2 ? 4000 : 40);
      sizes.push(Buffer.byteLength(body));
      await writeFile(join(source, `pkg${i % 3}`, `f${String(i).padStart(3, "0")}.ts`), body);
    }
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const controller = new AbortController();
    const evaluator = createEvaluator({
      provider: "vercel",
      apiKey: "fixture",
      signal: controller.signal,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        return Response.json({
          answers: Object.fromEntries(
            Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.9 }]),
          ),
        });
      },
    });
    reset();
    started = now();
    const result = await retrieve(
      { root: source, query: "record behavior", signal: controller.signal },
      evaluator,
    );
    const opens = [...counts.sourceOpens.values()];
    const total = opens.reduce((sum, value) => sum + value, 0);
    const fileBytes = sizes.reduce((sum, value) => sum + value, 0);
    const ages = counts.ageAtFirstRead;
    report(
      label,
      { files: 30, totalFileBytes: fileBytes, requests: result.counts.requests },
      {
        status: result.status,
        // Age of each file's last modification or change when the search first read it.
        ageAtFirstReadMs: {
          min: Math.round(Math.min(...ages)),
          max: Math.round(Math.max(...ages)),
        },
        ageMatchesLabel:
          files === "settled" ? Math.min(...ages) >= settleMs : Math.max(...ages) < settleMs,
        distinctFilesOpened: opens.length,
        contentOpens: total,
        repeatOpens: total - opens.length,
        readCalls: counts.reads,
        bytesRead: counts.bytes,
        bytesPerFileByte: Math.round((counts.bytes / fileBytes) * 10) / 10,
        lstats: counts.lstats,
        realpaths: counts.realpaths,
        ms: now() - started,
      },
    );
  }
  await retrievalScenario("retrieval-files-settled-before-search", 2500, "settled");
  await retrievalScenario("retrieval-files-edited-just-before-search", 0, "recent");
  restoreSpies();

  // A settled source changes while its check waits behind a held check: the check's own turn rereads it.
  // Uses the freshness test harness, which numbers checks in the order their verdicts are released.
  if (existsSync(checksHelper)) {
    const { checkFixture }: typeof import("../helpers/source-checks") = await import(
      checksHelper.href
    );
    const files = 16;
    const fixture = await checkFixture({
      files,
      holdAt: "metadata",
      settled: true,
      traceOps: true,
    });
    try {
      const running = fixture.run();
      await fixture.reachedCount(files);
      const waiting = fixture
        .tagsReached()
        .filter((tag) => tag !== fixture.holderTag())
        .sort((a, b) => a - b);
      for (const tag of waiting) await fixture.idle(tag);
      const validationOperations = fixture.operations() - fixture.operations(fixture.holderTag()!);
      const readsBeforeChange = fixture.contentReads();
      await writeFile(fixture.pathOf(waiting[0]!)!, "export function replaced() { return 0; }\n");
      started = now();
      fixture.release();
      const result = await running;
      const released = fixture.log.indexOf("released:1");
      const lane = fixture.log
        .slice(released)
        .filter((event) => event.startsWith("op:") && event !== "op:1");
      const fallbacks = waiting.filter((tag) => fixture.contentReads(tag) > 0);
      report(
        "waiting-check-settled-source-changes",
        {
          checks: files,
          waitingChecks: waiting.length,
          changedWhileWaiting: 1,
          metadataAge: "clock moved +1 h, so every file counts as settled",
        },
        {
          status: result.status,
          requestsSent: fixture.dispatched.length,
          // Everything below counts calls made inside source checks only, not the search's other reads.
          // The replacement file is 41 bytes, so checkBytesRead says nothing about a larger file's cost.
          checkContentReadsBeforeRelease: readsBeforeChange,
          checkContentReadCalls: fixture.contentReads(),
          checkBytesRead: fixture.contentBytes(),
          // Derived, not counted: waiting checks that made no content read, and those that made one.
          waitingChecksWithoutContentRead: waiting.length - fallbacks.length,
          waitingChecksWithContentRead: fallbacks.length,
          // Filesystem calls (lstat, realpath, open, read, stat, close), content-read calls included,
          // made while validating concurrently before the held check was released ...
          validationFsCallsPerCheck: Math.round((validationOperations / waiting.length) * 10) / 10,
          // ... and inside the ordered turns after it, where later verdicts wait for them.
          orderedTurnFsCalls: lane.length,
          orderedTurnFsCallsPerCheck: Math.round((lane.length / waiting.length) * 10) / 10,
          orderedTurnContentReadCalls: fixture.log
            .slice(released)
            .filter((event) => event.startsWith("read:") && event !== "read:1").length,
          ms: now() - started,
        },
      );
    } finally {
      await fixture.dispose();
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
