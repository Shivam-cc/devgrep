import { routeProviderFetch } from "./fixtures/provider-route.mjs";
import { expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { testIfDocker } from "./helpers/docker";
import { checkFixture, type CheckFixture } from "./helpers/source-checks";
import { retrieve } from "../packages/core/src/retrieve";
import { createEvaluator } from "../packages/core/src/evaluator";
import { createEvaluationCache } from "../packages/core/src/cache";

testIfDocker(
  "queued navigation never uploads source excluded after the first wave",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "devgrep-queued-freshness-"));
    const releases: Array<() => void> = [];
    let uploads = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as any;
        if (JSON.stringify(body).includes("QUEUED_SENTINEL")) {
          uploads++;
          if (uploads <= 8)
            await new Promise<void>((resolve) => {
              releases.push(resolve);
              if (releases.length === 8)
                void writeFile(join(root, ".ignore"), "large-*.txt\n").then(() =>
                  releases.forEach((release) => release()),
                );
            });
        }
        return Response.json({
          answers: Object.fromEntries(
            Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.1 }]),
          ),
        });
      },
    });
    try {
      for (let i = 0; i < 48; i++)
        await writeFile(join(root, `large-${i}.txt`), "QUEUED_SENTINEL line\n".repeat(800));
      const signal = new AbortController().signal;
      const result = await retrieve(
        { root, query: "sentinel", signal },
        createEvaluator({
          apiKey: "fixture",
          concurrency: 8,
          provider: "vercel",
          fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
          signal,
        }),
      );
      expect(uploads).toBe(8);
      expect(result.status).toBe("incomplete");
    } finally {
      releases.forEach((release) => release());
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

for (const mutation of ["ignored", "changed"] as const)
  testIfDocker(
    `final excerpts are invalidated when ${mutation} during role evaluation`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "devgrep-final-freshness-"));
      let role = false;
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as any;
          if (body.questions.implementation) {
            role = true;
            await writeFile(
              join(root, mutation === "ignored" ? ".ignore" : "a.ts"),
              mutation === "ignored" ? "a.ts\n" : "export function replaced() { return 2; }\n",
            );
          }
          return Response.json({
            answers: Object.fromEntries(
              Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.9 }]),
            ),
          });
        },
      });
      try {
        await writeFile(
          join(root, "a.ts"),
          'export function selected() { return "STALE_SENTINEL"; }\n',
        );
        const signal = new AbortController().signal;
        const result = await retrieve(
          { root, query: "selected", signal },
          createEvaluator({
            apiKey: "fixture",
            provider: "vercel",
            fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
            signal,
          }),
        );
        expect(role).toBe(true);
        expect(result.status).toBe("incomplete");
        expect(result.files[0]?.excerpts).toEqual([]);
        expect(result.files[0]?.sourceOmitted).toBe(true);
      } finally {
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

testIfDocker(
  "navigation HTTP retry revalidates its buffered source",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "devgrep-retry-freshness-"));
    let uploads = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as any;
        if (JSON.stringify(body).includes("RETRY_SENTINEL")) {
          uploads++;
          await writeFile(join(root, ".ignore"), "a.txt\n");
          return Response.json({ error: "temporary unavailable" }, { status: 503 });
        }
        throw new Error("Unexpected request");
      },
    });
    try {
      await writeFile(join(root, "a.txt"), "RETRY_SENTINEL\n");
      const signal = new AbortController().signal;
      const result = await retrieve(
        { root, query: "retry", signal },
        createEvaluator({
          apiKey: "fixture",
          provider: "vercel",
          fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
          signal,
        }),
      );
      expect(uploads).toBe(1);
      expect(result.status).toBe("incomplete");
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

for (const phase of ["selection", "role"] as const)
  testIfDocker(
    `${phase} HTTP retries withhold newly excluded source`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "devgrep-phase-retry-"));
      let uploads = 0;
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as any;
          const targeted =
            phase === "role" ? !!body.questions.implementation : !!body.state.declarations;
          if (targeted) {
            uploads++;
            await writeFile(join(root, ".ignore"), "a.ts\n");
            return Response.json({ error: "temporary unavailable" }, { status: 503 });
          }
          return Response.json({
            answers: Object.fromEntries(
              Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.9 }]),
            ),
          });
        },
      });
      try {
        await writeFile(
          join(root, "a.ts"),
          'export function selected() { return "PHASE_SENTINEL"; }\n',
        );
        const signal = new AbortController().signal;
        const result = await retrieve(
          { root, query: "selected", signal },
          createEvaluator({
            apiKey: "fixture",
            provider: "vercel",
            fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
            signal,
          }),
        );
        expect(uploads).toBe(1);
        expect(result.status).toBe("incomplete");
        expect(result.files[0]?.excerpts).toEqual([]);
      } finally {
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

for (const size of [2, 4])
  testIfDocker(
    `split navigation retries retain healthy donors from ${size} items`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "devgrep-split-freshness-"));
      const uploads: string[][] = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as any;
          uploads.push(body.state.items.map((item: any) => item.path));
          if (uploads.length === 1) {
            await writeFile(join(root, ".ignore"), "a.txt\n");
            return Response.json({ error: "temporary unavailable" }, { status: 503 });
          }
          return Response.json({
            answers: Object.fromEntries(
              Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.1 }]),
            ),
          });
        },
      });
      try {
        await writeFile(join(root, "a.txt"), "EXCLUDED_SPLIT_SENTINEL\n");
        for (const name of ["b.txt", "c.txt", "d.txt"].slice(0, size - 1))
          await writeFile(join(root, name), "healthy source\n");
        const signal = new AbortController().signal;
        const result = await retrieve(
          { root, query: "selected", signal },
          createEvaluator({
            apiKey: "fixture",
            provider: "vercel",
            fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
            signal,
          }),
        );
        expect(uploads).toEqual(
          size === 2
            ? [["a.txt", "b.txt"], ["b.txt"]]
            : [["a.txt", "b.txt", "c.txt", "d.txt"], ["c.txt", "d.txt"], ["b.txt"]],
        );
        expect(result.status).toBe("incomplete");
      } finally {
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

for (const donor of ["sample", "anchor"] as const)
  testIfDocker(
    `relationship retry revalidates its ${donor} donor`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "devgrep-relation-freshness-"));
      let relationships = 0;
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as any;
          if (body.state.relationAnchor) {
            relationships++;
            expect(JSON.stringify(body)).toContain("RELATION_SENTINEL");
            await writeFile(
              join(root, ".ignore"),
              donor === "sample" ? "deep/nested/sample.ts\n" : "anchor.ts\n",
            );
            return Response.json({ error: "temporary unavailable" }, { status: 503 });
          }
          return Response.json({
            answers: Object.fromEntries(
              Object.keys(body.questions).map((id, index) => [
                id,
                {
                  type: "noul",
                  noul:
                    body.state.items?.[index]?.kind === "file" ||
                    body.state.items?.[index]?.path === "deep"
                      ? 0.9
                      : 0.1,
                },
              ]),
            ),
          });
        },
      });
      try {
        await mkdir(join(root, "deep/nested"), { recursive: true });
        await writeFile(
          join(root, "anchor.ts"),
          "export class Anchor {\n method() { return 1; }\n}\n",
        );
        await writeFile(
          join(root, "deep/nested/sample.ts"),
          'export class Child extends Anchor { method() { return "RELATION_SENTINEL"; } }\n',
        );
        const signal = new AbortController().signal;
        const result = await retrieve(
          { root, query: "selected", signal },
          createEvaluator({
            apiKey: "fixture",
            provider: "vercel",
            fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
            signal,
          }),
        );
        expect(relationships).toBe(1);
        expect(result.status).toBe("incomplete");
      } finally {
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

testIfDocker(
  "additional-selection HTTP retry revalidates cross-file evidence donors",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "devgrep-evidence-retry-"));
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as any;
        if (
          body.state.path === "b.ts" &&
          body.state.selectedEvidence?.some((entry: any) => entry.path === "a.ts")
        ) {
          attempts++;
          await writeFile(join(root, ".ignore"), "a.ts\n");
          return Response.json({ error: "temporary unavailable" }, { status: 503 });
        }
        return Response.json({
          answers: Object.fromEntries(
            Object.keys(body.questions).map((id) => [
              id,
              { type: "noul", noul: /^q\d+$/.test(id) ? 0.8 : 0.9 },
            ]),
          ),
        });
      },
    });
    try {
      await writeFile(join(root, "a.ts"), 'export function first() { return "DONOR_SENTINEL"; }\n');
      await writeFile(join(root, "b.ts"), "export function second() { return first(); }\n");
      const signal = new AbortController().signal;
      const result = await retrieve(
        { root, query: "selected", signal },
        createEvaluator({
          apiKey: "fixture",
          provider: "vercel",
          fetch: routeProviderFetch(fetch, `http://127.0.0.1:${server.port}`),
          signal,
        }),
      );
      expect(attempts).toBe(1);
      expect(result.status).toBe("incomplete");
      expect(result.files.find((file) => file.path === "a.ts")?.excerpts).toEqual([]);
      expect(result.files.find((file) => file.path === "b.ts")?.excerpts.length).toBeGreaterThan(0);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

testIfDocker("cached navigation revalidates source after cache lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "devgrep-cache-freshness-"));
  const directory = await mkdtemp(join(tmpdir(), "devgrep-cache-answers-"));
  const cache = createEvaluationCache({ directory });
  const signal = new AbortController().signal;
  let calls = 0;
  const requestFetch: typeof fetch = async (_input, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    return Response.json({
      answers: Object.fromEntries(
        Object.keys(body.questions).map((id) => [id, { type: "noul", noul: 0.9 }]),
      ),
    });
  };
  try {
    await writeFile(join(root, "sample.txt"), "CACHE_FRESHNESS_SENTINEL");
    const initial = await retrieve(
      { root, query: "sentinel", signal },
      createEvaluator({
        provider: "vercel",
        apiKey: "fixture",
        signal,
        cache,
        fetch: requestFetch,
      }),
    );
    expect(initial.files.some((file) => file.path === "sample.txt")).toBe(true);
    const before = calls;
    let changed = false;
    const result = await retrieve(
      { root, query: "sentinel", signal },
      createEvaluator({
        provider: "vercel",
        apiKey: "fixture",
        signal,
        fetch: requestFetch,
        cache: {
          ...cache,
          get: async (input) => {
            const answer = await cache.get(input);
            if (answer && !changed) {
              await writeFile(join(root, ".ignore"), "sample.txt\n");
              changed = true;
            }
            return answer;
          },
        },
      }),
    );
    expect(changed).toBe(true);
    expect(result.files).toEqual([]);
    expect(calls).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});

// Independent source checks. Every file assessment validates its own source before its request is
// sent. The harness holds one check, lets the others run, and observes them at the filesystem edge.
async function withChecks(
  options: Parameters<typeof checkFixture>[0],
  body: (fixture: CheckFixture) => Promise<void>,
) {
  const fixture = await checkFixture(options);
  try {
    await body(fixture);
  } finally {
    await fixture.dispose();
  }
}
const others = (fixture: CheckFixture) =>
  fixture
    .tagsReached()
    .filter((tag) => tag !== fixture.holderTag())
    .sort((a, b) => a - b);
const at = (log: string[], event: string) => log.indexOf(event);
const lastAt = (log: string[], event: string) => log.lastIndexOf(event);

testIfDocker("a second source check starts while the first is still reading", async () => {
  await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
    const running = fixture.run();
    await fixture.reachedCount(2);
    fixture.release();
    const result = await running;
    expect(result.status).toBe("complete");
    expect(result.files.map((file) => file.path)).toEqual([
      "f000.ts",
      "f001.ts",
      "f002.ts",
      "f003.ts",
    ]);
    expect(result.files.every((file) => file.excerpts.length > 0)).toBe(true);
    expect(fixture.reached).toBe(4);
    expect(fixture.dispatched).toHaveLength(4);
  });
});

testIfDocker(
  "verdicts are released in the order checks were invoked, before anything is sent",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      const running = fixture.run();
      await fixture.reachedCount(4);
      fixture.release();
      const result = await running;
      expect(result.status).toBe("complete");
      const released = fixture.log.filter((event) => event.startsWith("released:"));
      expect(released).toEqual(["released:1", "released:2", "released:3", "released:4"]);
      // Every request left only after the first check, which was held, had been released.
      const firstRequest = fixture.log.findIndex((event) => event.startsWith("dispatch:"));
      expect(firstRequest).toBeGreaterThan(at(fixture.log, "released:1"));
      for (const tag of [1, 2, 3, 4]) {
        const requests = fixture.log.filter((event) => event.startsWith("dispatch:"));
        expect(requests).toHaveLength(4);
        expect(at(fixture.log, `invoked:${tag}`)).toBeLessThan(at(fixture.log, `released:${tag}`));
      }
    });
  },
);

testIfDocker(
  "sources modified moments ago are reread in the ordered turn of a check that waited",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      const running = fixture.run();
      await fixture.reachedCount(4);
      for (const tag of others(fixture)) await fixture.idle(tag);
      fixture.release();
      const result = await running;
      expect(result.status).toBe("complete");
      // Fresh files cannot vouch for their metadata, so each waiting check reads again between the
      // release of the check before it and its own release, and the checks behind it wait for that read.
      for (const tag of [2, 3, 4]) {
        const rereads = fixture.log
          .map((event, index) => (event === `read:${tag}` ? index : -1))
          .filter((index) => index > at(fixture.log, `released:${tag - 1}`));
        expect(rereads.length).toBeGreaterThan(0);
        for (const index of rereads) expect(index).toBeLessThan(at(fixture.log, `released:${tag}`));
      }
    });
  },
);
testIfDocker(
  "a source that changes while an earlier check is held is not dispatched when released",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      const running = fixture.run();
      await fixture.reachedCount(4);
      const waiting = others(fixture);
      for (const tag of waiting) await fixture.idle(tag);
      // This check already validated its source; the source now changes while it waits its turn.
      const changed = fixture.pathOf(waiting[0]!)!;
      await writeFile(changed, "export function replaced() { return 0; }\n");
      expect(fixture.dispatched).toEqual([]);
      fixture.release();
      const result = await running;
      const name = basename(changed);
      expect(result.status).toBe("incomplete");
      expect(result.issues.some((issue) => issue.kind === "changed")).toBe(true);
      expect(fixture.dispatched).not.toContain(name);
      expect(fixture.dispatched).toHaveLength(3);
      const stale = result.files.find((file) => file.path === name)!;
      expect(stale.sourceOmitted).toBe(true);
      expect(stale.excerpts).toEqual([]);
      // The check whose source changed was rejected in its own turn, not before the held check released.
      expect(at(fixture.log, `rejected:${waiting[0]}`)).toBeGreaterThan(
        at(fixture.log, "released:1"),
      );
    });
  },
);

testIfDocker(
  "a source that changes during an overlapped check is withheld and never dispatched",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      fixture.afterRelease((path) => writeFile(path, "export function replaced() { return 0; }\n"));
      const running = fixture.run();
      await fixture.reachedCount(2);
      const heldPath = fixture.pathOf(fixture.holderTag()!)!;
      fixture.release();
      const result = await running;
      expect(result.status).toBe("incomplete");
      expect(result.issues.some((issue) => issue.kind === "changed")).toBe(true);
      const held = result.files.find((file) => heldPath.endsWith(file.path))!;
      expect(held.sourceOmitted).toBe(true);
      expect(held.excerpts).toEqual([]);
      for (const file of result.files.filter((file) => file !== held))
        expect(file.excerpts.length).toBeGreaterThan(0);
      expect(fixture.dispatched).toHaveLength(3);
    });
  },
);

testIfDocker(
  "a transient read failure in one overlapped check skips only that file's assessment",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      fixture.failHeldCheck();
      const running = fixture.run();
      await fixture.reachedCount(2);
      fixture.release();
      const result = await running;
      expect(result.status).toBe("incomplete");
      expect(result.issues).toContainEqual({ kind: "unreadable", count: 1 });
      // The failed check sends nothing. Selection reads each file separately, so the file itself
      // is still returned with its evidence once that read succeeds.
      expect(fixture.dispatched).toHaveLength(3);
      expect(result.files).toHaveLength(4);
      expect(result.files.every((file) => file.excerpts.length > 0)).toBe(true);
    });
  },
);

testIfDocker(
  "cancelling while checks overlap interrupts the search and sends nothing later",
  async () => {
    await withChecks({ files: 4, holdAt: "read" }, async (fixture) => {
      const running = fixture.run();
      await fixture.reachedCount(2);
      fixture.controller.abort();
      fixture.release();
      const result = await running;
      expect(result.status).toBe("interrupted");
      expect(fixture.dispatchedAfterAbort).toBe(0);
    });
  },
);

testIfDocker(
  "overlapping source checks never read every file at once",
  async () => {
    await withChecks({ files: 70, allCalls: true }, async (fixture) => {
      const result = await fixture.run();
      expect(result.files).toHaveLength(70);
      // Only the number of files is pinned: reads overlap, and fewer than all 70 are in flight together.
      // The worker pools' own limits are not asserted here.
      expect(fixture.peakReads).toBeGreaterThan(1);
      expect(fixture.peakReads).toBeLessThan(70);
    });
  },
  120_000,
);

// With the clock moved on, the fixture's files count as long settled: a check may vouch for an
// unchanged file from guarded metadata alone, so these tests observe metadata work, not content reads.
testIfDocker(
  "unchanged settled sources are rechecked without rereading their content",
  async () => {
    let settledReads = 0;
    await withChecks({ files: 4, allCalls: true, settled: true }, async (fixture) => {
      const result = await fixture.run();
      expect(result.status).toBe("complete");
      expect(result.files.every((file) => file.excerpts.length > 0)).toBe(true);
      settledReads = fixture.contentReads();
    });
    let recentReads = 0;
    await withChecks({ files: 4, allCalls: true }, async (fixture) => {
      await fixture.run();
      recentReads = fixture.contentReads();
    });
    // Files modified moments ago cannot vouch for themselves, so every check rereads them.
    expect(recentReads).toBeGreaterThan(0);
    expect(settledReads).toBe(0);
  },
);

testIfDocker("a second metadata check starts while the first is still held", async () => {
  await withChecks({ files: 4, holdAt: "metadata", settled: true }, async (fixture) => {
    const running = fixture.run();
    await fixture.reachedCount(2);
    fixture.release();
    const result = await running;
    expect(result.status).toBe("complete");
    expect(fixture.dispatched).toHaveLength(4);
    expect(fixture.contentReads()).toBe(0);
  });
});

testIfDocker(
  "a settled source that changes while an earlier check is held is caught at its turn",
  async () => {
    await withChecks({ files: 4, holdAt: "metadata", settled: true }, async (fixture) => {
      const running = fixture.run();
      await fixture.reachedCount(4);
      const waiting = others(fixture);
      for (const tag of waiting) await fixture.idle(tag);
      expect(fixture.contentReads()).toBe(0);
      const changed = fixture.pathOf(waiting[0]!)!;
      await writeFile(changed, "export function replaced() { return 0; }\n");
      expect(fixture.dispatched).toEqual([]);
      fixture.release();
      const result = await running;
      const name = basename(changed);
      expect(result.status).toBe("incomplete");
      expect(result.issues.some((issue) => issue.kind === "changed")).toBe(true);
      expect(fixture.dispatched).not.toContain(name);
      expect(fixture.dispatched).toHaveLength(3);
      // Only the check whose metadata no longer matched fell back to reading content, and that read
      // took place in its turn: after the held check was released, and before the next verdict was.
      const [changedTag, ...unchanged] = waiting as [number, ...number[]];
      expect(fixture.contentReads(changedTag)).toBeGreaterThan(0);
      for (const tag of unchanged) expect(fixture.contentReads(tag)).toBe(0);
      expect(at(fixture.log, `read:${changedTag}`)).toBeGreaterThan(at(fixture.log, "released:1"));
      expect(lastAt(fixture.log, `read:${changedTag}`)).toBeLessThan(
        at(fixture.log, `released:${changedTag + 1}`),
      );
    });
  },
);
