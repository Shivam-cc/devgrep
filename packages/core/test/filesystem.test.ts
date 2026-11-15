import { posix, testIfDocker as test, testIfDockerPosix } from "../../../test/helpers/docker";
import { afterEach, expect, spyOn } from "bun:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  rename,
  symlink,
  chmod,
  open,
  utimes,
  readdir,
} from "node:fs/promises";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystem } from "../src/filesystem";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(files: Record<string, string | Uint8Array>) {
  const root = await mkdtemp(join(tmpdir(), "devgrep-filesystem-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

test("one reader excludes ignored, hidden, dependent, sensitive and binary content from plain roots", async () => {
  const root = await fixture({
    ".gitignore": "ignored.txt\n",
    "visible.ts": "export const answer = 42;\n",
    "ignored.txt": "IGNORE_SENTINEL",
    ".hidden": "HIDDEN_SENTINEL",
    "node_modules/pkg.js": "DEPENDENCY_SENTINEL",
    "credentials.json": "SECRET_SENTINEL",
    "key.txt": "-----BEGIN PRIVATE KEY-----\nSECRET",
    binary: new Uint8Array([0, 255]),
  });
  const reader = await createFilesystem({ root });
  try {
    expect(await reader.readSnapshot("visible.ts")).toMatchObject({
      status: "ok",
      snapshot: { path: "visible.ts", source: "export const answer = 42;\n" },
    });
    for (const path of [
      "ignored.txt",
      ".hidden",
      "node_modules/pkg.js",
      "credentials.json",
      "key.txt",
      "binary",
    ]) {
      expect(await reader.readSnapshot(path)).toMatchObject({ status: "excluded" });
    }
  } finally {
    await reader.close();
  }
});

test("closer ignore rules and same-scope .ignore overrides apply, while excluded parents cannot be rescued", async () => {
  const root = await fixture({
    ".gitignore": "*.txt\nblocked/\n!keep.txt\n",
    ".ignore": "keep.txt\n!search.txt\n",
    "keep.txt": "hidden by search rules",
    "search.txt": "allowed by search rules",
    "child/.gitignore": "!local.txt\n",
    "child/local.txt": "local exception",
    "child/other.txt": "ancestor exclusion",
    "blocked/.gitignore": "!inside.ts\n",
    "blocked/inside.ts": "still blocked",
    "nested/.git": "gitdir: elsewhere",
    "nested/value.txt": "repository resets git rules",
    "nested/keep.txt": "search rules remain",
  });
  const reader = await createFilesystem({ root });
  try {
    for (const path of ["search.txt", "child/local.txt", "nested/value.txt"])
      expect(await reader.readSnapshot(path)).toMatchObject({ status: "ok" });
    for (const path of ["keep.txt", "child/other.txt", "blocked/inside.ts", "nested/keep.txt"])
      expect(await reader.readSnapshot(path)).toMatchObject({
        status: "excluded",
        reason: "ignored",
      });
  } finally {
    await reader.close();
  }
});

test("pages advance past excluded entries, preserve unusual names, and release completed cursors", async () => {
  const root = await fixture({
    ".gitignore": "skip*\n",
    skip1: "excluded",
    skip2: "excluded",
    "a.ts": "a",
    ...(posix ? { "line\nbreak.ts": "b" } : {}),
    "last.ts": "c",
  });
  const reader = await createFilesystem({ root, limits: { pageSize: 1, maxOpenDirectories: 1 } });
  try {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listPage(".", cursor);
      expect(page.issues).toEqual([]);
      names.push(...page.entries.map((entry) => entry.path));
      cursor = page.nextCursor;
    } while (cursor);
    expect(names.sort()).toEqual(["a.ts", "last.ts", ...(posix ? ["line\nbreak.ts"] : [])]);
    expect((await reader.listPage()).issues).toEqual([]);
  } finally {
    await reader.close();
  }
});

test("policy overrides are independent and never admit protected storage or binary bytes", async () => {
  const root = await fixture({
    ".gitignore": "plain\n",
    plain: "ignored",
    ".env": "secret",
    "node_modules/a": "dependency",
    "cache/a": "persisted",
    ".git/config": "metadata",
    binary: new Uint8Array([0]),
    "ordinary.key": "key",
    "key-source": "-----BEGIN RSA PRIVATE KEY-----\nsecret",
  });
  const broad = await createFilesystem({
    root,
    protectedPaths: [join(root, "cache")],
    policy: { hidden: true, noIgnore: true, includeDependencies: true, includeSensitive: true },
  });
  try {
    for (const path of ["plain", ".env", "node_modules/a", "ordinary.key", "key-source"])
      expect(await broad.readSnapshot(path)).toMatchObject({ status: "ok" });
    for (const path of ["cache/a", ".git/config", "binary"])
      expect(await broad.readSnapshot(path)).toMatchObject({ status: "excluded" });
  } finally {
    await broad.close();
  }
  for (const policy of [
    { hidden: true },
    { noIgnore: true },
    { includeSensitive: true },
    { includeDependencies: true },
  ]) {
    const reader = await createFilesystem({ root, policy });
    try {
      expect((await reader.readSnapshot("plain")).status).toBe(
        "noIgnore" in policy ? "ok" : "excluded",
      );
      expect((await reader.readSnapshot("ordinary.key")).status).toBe(
        "includeSensitive" in policy ? "ok" : "excluded",
      );
      expect((await reader.readSnapshot("node_modules/a")).status).toBe(
        "includeDependencies" in policy ? "ok" : "excluded",
      );
      expect((await reader.readSnapshot(".env")).status).toBe("excluded");
    } finally {
      await reader.close();
    }
  }
});

test("pages count skipped entries by reason and report file sizes", async () => {
  const root = await fixture({
    ".gitignore": "ignored.txt\n",
    "ignored.txt": "ignored",
    "node_modules/pkg.js": "dependency",
    ".env": "secret",
    "sized.ts": "12345",
    "dir/inner.ts": "x",
  });
  const reader = await createFilesystem({ root });
  try {
    const page = await reader.listPage();
    expect(page.entries.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "dir", kind: "directory" },
      { path: "sized.ts", kind: "file", bytes: 5 },
    ]);
    expect(page.excluded).toEqual({ hidden: 2, ignored: 1, dependency: 1 });
  } finally {
    await reader.close();
  }
});

test("exclude patterns only narrow eligibility, even with --no-ignore and repository negations", async () => {
  const root = await fixture({
    ".gitignore": "!keep.test.ts\n",
    "src/app.ts": "application",
    "src/app.test.ts": "test",
    "keep.test.ts": "repository negation",
    "admin/page.ts": "admin",
    "admin/nested/deep.ts": "nested admin",
    "docs/guide.md": "guide",
  });
  const reader = await createFilesystem({ root, policy: { exclude: ["*.test.ts", "admin/"] } });
  try {
    for (const path of ["src/app.ts", "docs/guide.md"])
      expect(await reader.readSnapshot(path)).toMatchObject({ status: "ok" });
    for (const path of ["src/app.test.ts", "keep.test.ts", "admin/page.ts", "admin/nested/deep.ts"])
      expect(await reader.readSnapshot(path)).toMatchObject({
        status: "excluded",
        reason: "exclude_pattern",
      });
    expect((await reader.listPage()).entries.map((entry) => entry.path).sort()).toEqual([
      "docs",
      "src",
    ]);
  } finally {
    await reader.close();
  }
  const unignored = await createFilesystem({
    root,
    policy: { noIgnore: true, exclude: ["docs/**"] },
  });
  try {
    expect(await unignored.readSnapshot("docs/guide.md")).toMatchObject({
      status: "excluded",
      reason: "exclude_pattern",
    });
    expect(await unignored.readSnapshot("src/app.test.ts")).toMatchObject({ status: "ok" });
  } finally {
    await unignored.close();
  }
});

test("root normalization does not follow descendant links or special files and permission errors stay issues", async () => {
  const root = await fixture({ visible: "ok", unreadable: "unreadable sentinel" });
  const outside = await fixture({ outside: "OUTSIDE_SENTINEL" });
  // POSIX ignores the type; Windows junctions need no symlink privilege.
  await symlink(outside, join(root, "escape"), "junction");
  await symlink(root, join(root, "cycle"), "junction");
  if (posix) {
    await chmod(join(root, "unreadable"), 0);
    const fifo = Bun.spawnSync(["mkfifo", join(root, "pipe")]);
    expect(fifo.exitCode).toBe(0);
  }
  const reader = await createFilesystem({ root });
  try {
    for (const path of [
      "escape/outside",
      "cycle/visible",
      ...(posix ? ["pipe"] : []),
      "../outside",
      join(outside, "outside"),
    ])
      expect(await reader.readSnapshot(path)).toMatchObject({ status: "excluded" });
    if (posix)
      expect(await reader.readSnapshot("unreadable")).toMatchObject({
        status: "issue",
        issue: { kind: "unreadable" },
      });
    expect(await reader.readSnapshot("visible")).toMatchObject({ status: "ok" });
  } finally {
    await reader.close();
  }
});

test("snapshots preserve exact source and change hashes for same-size edits with restored mtime", async () => {
  const root = await fixture({ "source.ts": "\uFEFFconst x = 1;\r\n" });
  const reader = await createFilesystem({ root });
  try {
    const first = await reader.readSnapshot("source.ts");
    expect(first).toMatchObject({ status: "ok", snapshot: { source: "\uFEFFconst x = 1;\r\n" } });
    const handle = await open(join(root, "source.ts"));
    const before = await handle.stat();
    await handle.close();
    await writeFile(join(root, "source.ts"), "\uFEFFconst x = 2;\r\n");
    await utimes(join(root, "source.ts"), before.atime, before.mtime);
    const second = await reader.readSnapshot("source.ts");
    if (first.status !== "ok" || second.status !== "ok")
      throw new Error("Expected eligible snapshots");
    expect(second.snapshot.contentHash).not.toBe(first.snapshot.contentHash);
    expect(first.snapshot.source).toBe("\uFEFFconst x = 1;\r\n");
    expect(second.snapshot.source).toBe("\uFEFFconst x = 2;\r\n");
  } finally {
    await reader.close();
  }
});

test("an observable same-size change between OS reads is incomplete", async () => {
  const root = await fixture({ changing: "original bytes" });
  // Two real writes can share a tmpfs clock tick; pin the initial mtime so this writer is observable.
  await utimes(join(root, "changing"), 0, 0);
  const probe = await open(join(root, "changing"));
  const prototype = Object.getPrototypeOf(probe);
  const originalRead = prototype.read;
  await probe.close();
  let injected = false;
  // Interpose only at the OS-read boundary: a deterministic concurrent writer, not a reader-internal hook.
  const read = spyOn(prototype, "read").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const result = await originalRead.apply(this, args);
    if (!injected) {
      injected = true;
      await writeFile(join(root, "changing"), "modified bytes");
    }
    return result;
  });
  const reader = await createFilesystem({ root });
  try {
    expect(await reader.readSnapshot("changing")).toMatchObject({
      status: "issue",
      issue: { kind: "changed" },
    });
  } finally {
    read.mockRestore();
    await reader.close();
  }
});

test("limits and directory changes are visible issues, and fresh queries observe ignore edits and additions", async () => {
  const root = await fixture({ one: "12345", "sub/a": "a", ".ignore": "later\n" });
  const reader = await createFilesystem({
    root,
    limits: { pageSize: 1, maxOpenDirectories: 1, maxFileBytes: 4 },
  });
  try {
    expect(await reader.readSnapshot("one")).toMatchObject({
      status: "issue",
      issue: { kind: "resource_limit" },
    });
    const first = await reader.listPage();
    expect(first.nextCursor).toBeDefined();
    expect((await reader.listPage("sub")).issues).toEqual([
      { kind: "resource_limit", path: "sub" },
    ]);
    await writeFile(join(root, "later"), "yes");
    expect((await reader.listPage(".", first.nextCursor)).issues).toEqual([
      { kind: "changed", path: "" },
    ]);
    expect(await reader.readSnapshot("later")).toMatchObject({
      status: "excluded",
      reason: "ignored",
    });
    await writeFile(join(root, ".ignore"), "");
    expect(await reader.readSnapshot("later")).toMatchObject({
      status: "ok",
      snapshot: { source: "yes" },
    });
  } finally {
    await reader.close();
  }
});

test("one reader observes same-size ignore edits with restored timestamps and recreated rules", async () => {
  const root = await fixture({ ".ignore": "a.txt\n", "a.txt": "a", "b.txt": "b" });
  const rules = join(root, ".ignore");
  const stamp = new Date("2020-01-01T00:00:00Z");
  await utimes(rules, stamp, stamp);
  const reader = await createFilesystem({ root });
  try {
    expect(await reader.readSnapshot("a.txt")).toMatchObject({
      status: "excluded",
      reason: "ignored",
    });
    expect(await reader.readSnapshot("b.txt")).toMatchObject({
      status: "ok",
      snapshot: { source: "b" },
    });
    await writeFile(rules, "b.txt\n");
    await utimes(rules, stamp, stamp);
    expect(await reader.readSnapshot("a.txt")).toMatchObject({
      status: "ok",
      snapshot: { source: "a" },
    });
    expect(await reader.readSnapshot("b.txt")).toMatchObject({
      status: "excluded",
      reason: "ignored",
    });
    await rm(rules);
    expect(await reader.readSnapshot("b.txt")).toMatchObject({
      status: "ok",
      snapshot: { source: "b" },
    });
    await writeFile(rules, "a.txt\n");
    expect(await reader.readSnapshot("a.txt")).toMatchObject({
      status: "excluded",
      reason: "ignored",
    });
  } finally {
    await reader.close();
  }
});

test("protected storage remains excluded when explicit root resolves through its alias", async () => {
  const store = await fixture({ credential: "NEVER_UPLOAD" });
  const root = await fixture({});
  await symlink(store, join(root, "alias"), "junction");
  const reader = await createFilesystem({
    root: store,
    protectedPaths: [join(root, "alias")],
    policy: { hidden: true, noIgnore: true, includeSensitive: true, includeDependencies: true },
  });
  try {
    expect(await reader.readSnapshot("credential")).toMatchObject({
      status: "excluded",
      reason: "protected",
    });
  } finally {
    await reader.close();
  }
});

test("discarding a pruned directory releases its cursor and cancellation stops subsequent work", async () => {
  const root = await fixture({ "a/file": "a", "b/file": "b" });
  const controller = new AbortController();
  const reader = await createFilesystem({
    root,
    signal: controller.signal,
    limits: { pageSize: 1, maxOpenDirectories: 1 },
  });
  try {
    const a = await reader.listPage("a");
    expect(a.nextCursor).toBeDefined();
    await reader.closeCursor(a.nextCursor!);
    expect((await reader.listPage("b")).issues).toEqual([]);
    controller.abort();
    expect(await reader.readSnapshot("a/file")).toMatchObject({
      status: "issue",
      issue: { kind: "interrupted" },
    });
  } finally {
    await reader.close();
  }
});

test("valid UTF-8 control-byte binary and invalid UTF-8 remain excluded under every override", async () => {
  const root = await fixture({
    control: new Uint8Array([1, 2, 3]),
    invalid: new Uint8Array([255]),
    plain: "one\ttwo\r\nthree\f",
    unicode: "雪 café 😀",
    ...Object.fromEntries(
      [...Array.from({ length: 32 }, (_, code) => code), 127]
        .filter((code) => ![9, 10, 12, 13].includes(code))
        .map((code) => [`control-${code}`, new Uint8Array([65, code, 66])]),
    ),
  });
  const reader = await createFilesystem({
    root,
    policy: { hidden: true, noIgnore: true, includeDependencies: true, includeSensitive: true },
  });
  try {
    expect(await reader.readSnapshot("control")).toMatchObject({
      status: "excluded",
      reason: "binary",
    });
    for (const code of [...Array.from({ length: 32 }, (_, code) => code), 127]) {
      if ([9, 10, 12, 13].includes(code)) continue;
      expect(await reader.readSnapshot(`control-${code}`)).toMatchObject({
        status: "excluded",
        reason: "binary",
      });
    }
    expect(await reader.readSnapshot("unicode")).toMatchObject({
      status: "ok",
      snapshot: { source: "雪 café 😀" },
    });
    expect(await reader.readSnapshot("invalid")).toMatchObject({
      status: "excluded",
      reason: "invalid_utf8",
    });
    expect(await reader.readSnapshot("plain")).toMatchObject({
      status: "ok",
      snapshot: { source: "one\ttwo\r\nthree\f" },
    });
  } finally {
    await reader.close();
  }
});

// --- Fingerprint reuse -----------------------------------------------------------------------
// verify() compares a file with the content hash discovery recorded. It may skip rereading the
// content only when guarded metadata matches a state it already verified and that state had settled.
/** Counts content reads of the fixture's .ts files; reads of ignore files do not count. */
async function countedReads<T>(work: () => Promise<T>) {
  const probe = await open(__filename);
  const prototype = Object.getPrototypeOf(probe);
  const originalRead = prototype.read;
  await probe.close();
  const realOpen = fsp.open as unknown as (...args: unknown[]) => Promise<object>;
  const paths = new WeakMap<object, string>();
  let reads = 0;
  const opened = spyOn(fsp, "open").mockImplementation((async (path: never, ...rest: never[]) => {
    const handle = await realOpen(path, ...rest);
    paths.set(handle, String(path));
    return handle;
  }) as never);
  const spy = spyOn(prototype, "read").mockImplementation(async function (
    this: object,
    ...args: unknown[]
  ) {
    if (paths.get(this)?.endsWith(".ts")) reads++;
    return originalRead.apply(this, args);
  });
  try {
    const value = await work();
    return { value, reads };
  } finally {
    spy.mockRestore();
    opened.mockRestore();
  }
} /** A clock an hour ahead: files written by the test count as long settled, so their metadata can be trusted. */
function settledClock() {
  const real = Date.now.bind(Date);
  return spyOn(Date, "now").mockImplementation(() => real() + 3_600_000);
}
async function verified(root: string, path = "a.ts") {
  const reader = await createFilesystem({ root });
  const result = await reader.readSnapshot(path);
  if (result.status !== "ok") throw new Error("fixture file must be readable");
  return { reader, hash: result.snapshot.contentHash };
}

test("a settled file whose guarded metadata is unchanged is verified without rereading it", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    const { value, reads } = await countedReads(() => reader.verify("a.ts", hash));
    expect(reads).toBe(0);
    expect(value).toMatchObject({ status: "fresh", reread: false });
    // Reusing a verification does not make it permanent: the next change is still seen.
    await writeFile(join(root, "a.ts"), "export const a = 2;\n");
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("a file modified moments before it was read cannot vouch for its metadata", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const { reader, hash } = await verified(root);
  try {
    const { value, reads } = await countedReads(() => reader.verify("a.ts", hash));
    expect(reads).toBeGreaterThan(0);
    expect(value).toMatchObject({ status: "fresh", reread: true });
  } finally {
    await reader.close();
  }
});

test("edits are detected whether or not the size or modification time changes", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const stamp = new Date("2020-01-01T00:00:00Z");
  await utimes(join(root, "a.ts"), stamp, stamp);
  const { reader, hash } = await verified(root);
  try {
    // Same size and the modification time put back exactly: only the change time gives it away.
    await writeFile(join(root, "a.ts"), "export const a = 2;\n");
    await utimes(join(root, "a.ts"), stamp, stamp);
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
    await writeFile(join(root, "a.ts"), "export const a = 22;\n");
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});
test("metadata that changes while the content does not costs one reread, then is trusted again", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    const later = new Date(Date.now() - 10_000);
    await utimes(join(root, "a.ts"), later, later);
    const first = await countedReads(() => reader.verify("a.ts", hash));
    expect(first.value).toMatchObject({ status: "fresh", reread: true });
    expect(first.reads).toBeGreaterThan(0);
    const second = await countedReads(() => reader.verify("a.ts", hash));
    expect(second.value).toMatchObject({ status: "fresh", reread: false });
    expect(second.reads).toBe(0);
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("deletion and atomic replacement are caught, and replacement with identical bytes is reread", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    await writeFile(join(root, "next.tmp"), "export const a = 1;\n");
    await rename(join(root, "next.tmp"), join(root, "a.ts"));
    const same = await countedReads(() => reader.verify("a.ts", hash));
    expect(same.value).toMatchObject({ status: "fresh", reread: true });
    expect(same.reads).toBeGreaterThan(0);
    await writeFile(join(root, "next.tmp"), "export const a = 9;\n");
    await rename(join(root, "next.tmp"), join(root, "a.ts"));
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
    await rm(join(root, "a.ts"));
    expect(await reader.verify("a.ts", hash)).toMatchObject({
      status: "issue",
      issue: { kind: "changed" },
    });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

testIfDockerPosix("a verified file replaced by a symlink is excluded, never reused", async () => {
  const root = await fixture({
    "a.ts": "export const a = 1;\n",
    "other.ts": "export const a = 1;\n",
  });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    await rm(join(root, "a.ts"));
    await symlink(join(root, "other.ts"), join(root, "a.ts"));
    expect(await reader.verify("a.ts", hash)).toMatchObject({
      status: "excluded",
      reason: "symlink",
    });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("eligibility is checked on every verification, so a new ignore rule or secret name wins over reuse", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    await writeFile(join(root, ".ignore"), "a.ts\n");
    const { value, reads } = await countedReads(() => reader.verify("a.ts", hash));
    expect(value).toMatchObject({ status: "excluded", reason: "ignored" });
    expect(reads).toBe(0);
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("the recorded fingerprint stays the standard: changed content is never adopted as fresh", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    await writeFile(join(root, "a.ts"), "export const a = 2;\n");
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
    // The reader has now seen and verified the new bytes, yet the original hash still does not match.
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "stale" });
    await writeFile(join(root, "a.ts"), "export const a = 1;\n");
    expect(await reader.verify("a.ts", hash)).toMatchObject({ status: "fresh" });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("a file system that reports no inode is never trusted for reuse", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const probe = await open(join(root, "a.ts"));
  const prototype = Object.getPrototypeOf(probe);
  const originalStat = prototype.stat;
  await probe.close();
  const realLstat = fsp.lstat as (...args: unknown[]) => Promise<object>;
  const withoutInode = (stat: object) =>
    Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 0n });
  // Every stat reports inode 0, the way a file system without file ids would.
  const lstat = spyOn(fsp, "lstat").mockImplementation((async (path: never, ...rest: never[]) =>
    withoutInode(await realLstat(path, ...rest))) as never);
  const stat = spyOn(prototype, "stat").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    return withoutInode(await originalStat.apply(this, args));
  });
  try {
    const { reader, hash } = await verified(root);
    try {
      const { value, reads } = await countedReads(() => reader.verify("a.ts", hash));
      expect(value).toMatchObject({ status: "fresh", reread: true });
      expect(reads).toBeGreaterThan(0);
    } finally {
      await reader.close();
    }
  } finally {
    stat.mockRestore();
    lstat.mockRestore();
    clock.mockRestore();
  }
});
test("a change between the OS reads of a verification is reported, not trusted", async () => {
  const root = await fixture({ "a.ts": "original bytes" });
  const { reader, hash } = await verified(root);
  const probe = await open(join(root, "a.ts"));
  const prototype = Object.getPrototypeOf(probe);
  const originalRead = prototype.read;
  await probe.close();
  let injected = false;
  const read = spyOn(prototype, "read").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const result = await originalRead.apply(this, args);
    if (!injected) {
      injected = true;
      await writeFile(join(root, "a.ts"), "modified bytes");
    }
    return result;
  });
  try {
    expect(await reader.verify("a.ts", hash)).toMatchObject({
      status: "issue",
      issue: { kind: "changed" },
    });
  } finally {
    read.mockRestore();
    await reader.close();
  }
});

test("confirm vouches for a verified state only while guarded metadata still matches", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const clock = settledClock();
  const { reader, hash } = await verified(root);
  try {
    const result = await reader.verify("a.ts", hash);
    if (result.status !== "fresh") throw new Error("expected a fresh file");
    const { value, reads } = await countedReads(() => reader.confirm("a.ts", result.state));
    expect(value).toEqual({ status: "confirmed" });
    expect(reads).toBe(0);
    await writeFile(join(root, "a.ts"), "export const a = 2;\n");
    expect(await reader.confirm("a.ts", result.state)).toEqual({ status: "unconfirmed" });
  } finally {
    clock.mockRestore();
    await reader.close();
  }
});

test("a state read too soon after a modification is never confirmed from metadata", async () => {
  const root = await fixture({ "a.ts": "export const a = 1;\n" });
  const { reader, hash } = await verified(root);
  try {
    const result = await reader.verify("a.ts", hash);
    if (result.status !== "fresh") throw new Error("expected a fresh file");
    expect(await reader.confirm("a.ts", result.state)).toEqual({ status: "unconfirmed" });
  } finally {
    await reader.close();
  }
});

// --- Directory listing eligibility -----------------------------------------------------------
// A listing walks a directory once. Rules and ancestors are established when the directory is opened;
// each child then gets only its own checks. Results must equal what each child would get on its own.
async function lstatCalls<T>(work: () => Promise<T>) {
  const realLstat = fsp.lstat as (...args: unknown[]) => Promise<unknown>;
  let calls = 0;
  const spy = spyOn(fsp, "lstat").mockImplementation((async (path: never, ...rest: never[]) => {
    calls++;
    return realLstat(path, ...rest);
  }) as never);
  try {
    return { value: await work(), calls };
  } finally {
    spy.mockRestore();
  }
}
async function listAll(reader: Awaited<ReturnType<typeof createFilesystem>>, path: string) {
  const entries: string[] = [];
  const excluded: Record<string, number> = {};
  const issues: Array<{ kind: string; path: string }> = [];
  let cursor: string | undefined;
  do {
    const page = await reader.listPage(path, cursor);
    cursor = page.nextCursor;
    entries.push(...page.entries.map((entry) => entry.path));
    for (const [reason, count] of Object.entries(page.excluded))
      excluded[reason] = (excluded[reason] ?? 0) + count;
    issues.push(...page.issues);
  } while (cursor);
  return { entries, excluded, issues };
}

test("listing a wide nested directory costs about one stat per entry", async () => {
  const files: Record<string, string> = {
    ".gitignore": "*.log\n",
    "a/.gitignore": "*.tmp\n",
    "a/b/.ignore": "scratch\n",
    "a/b/c/.gitignore": "*.bak\n",
  };
  for (let index = 0; index < 200; index++) files[`a/b/c/f${index}.ts`] = "x\n";
  const root = await fixture(files);
  const reader = await createFilesystem({ root });
  try {
    const { value, calls } = await lstatCalls(() => listAll(reader, "a/b/c"));
    expect(value.entries).toHaveLength(200);
    expect(value.issues).toEqual([]);
    // One stat for each child plus the fixed cost of opening the directory and checking each page;
    // the same listing used to cost about twenty stats per child.
    expect(calls).toBeLessThan(200 * 1.5);
  } finally {
    await reader.close();
  }
});

test("a listing gives every child the eligibility it would get on its own", async () => {
  const root = await fixture({
    ".gitignore": "*.log\n!keep.log\nblocked/\n",
    ".ignore": "searchonly.txt\n",
    "src/.gitignore": "*.gen.ts\n!wanted.gen.ts\n",
    "src/code.ts": "c",
    "src/make.gen.ts": "ignored by this directory",
    "src/wanted.gen.ts": "unignored by this directory",
    "src/debug.log": "ignored by the root",
    "src/keep.log": "unignored by the root",
    "src/.hidden.ts": "hidden",
    "src/credentials.json": "sensitive name",
    "src/searchonly.txt": "ignored by the root search rules",
    "src/node_modules/pkg.js": "dependency",
    "src/blocked/inside.ts": "excluded parent",
    "src/skipped.ts": "excluded by policy",
    "src/nested/.git": "gitdir: elsewhere",
    "src/nested/a.log": "a repository resets git rules",
    "src/nested/searchonly.txt": "search rules stay",
    "src/nested/b.ts": "b",
  });
  const reader = await createFilesystem({ root, policy: { exclude: ["src/skipped.ts"] } });
  try {
    for (const directory of ["src", "src/nested"]) {
      const listing = await listAll(reader, directory);
      const names = (await readdir(join(root, directory))).filter((name) => name !== ".git");
      const reasons: Record<string, number> = {};
      const listedFiles: string[] = [];
      for (const name of names) {
        const path = `${directory}/${name}`;
        const alone = await reader.lookupFile(path);
        if (alone.status === "file") listedFiles.push(path);
        else if (alone.status === "excluded" && alone.reason !== "not_file")
          reasons[alone.reason] = (reasons[alone.reason] ?? 0) + 1;
      }
      expect(listing.entries.filter((path) => !path.endsWith("pkg.js")).sort()).toEqual(
        [...listedFiles, ...listing.entries.filter((path) => !listedFiles.includes(path))].sort(),
      );
      for (const path of listedFiles) expect(listing.entries).toContain(path);
      expect(listing.issues).toEqual([]);
      // Directories are only listed or excluded, never stat-less: compare the per-reason counts of files.
      for (const [reason, count] of Object.entries(reasons))
        expect(listing.excluded[reason] ?? 0).toBeGreaterThanOrEqual(count);
    }
    const src = await listAll(reader, "src");
    expect(src.entries.sort()).toEqual(
      ["src/code.ts", "src/keep.log", "src/nested", "src/wanted.gen.ts"].sort(),
    );
    expect(src.excluded).toEqual({
      ignored: 4,
      hidden: 2,
      sensitive_name: 1,
      dependency: 1,
      exclude_pattern: 1,
    });
    const nested = await listAll(reader, "src/nested");
    // A nested repository resets the parents' git rules, but not their search rules.
    expect(nested.entries.sort()).toEqual(["src/nested/a.log", "src/nested/b.ts"]);
    expect(nested.excluded).toEqual({ ignored: 1, protected: 1 });
  } finally {
    await reader.close();
  }
});

testIfDockerPosix("a listing excludes symlinked children without following them", async () => {
  const root = await fixture({ "dir/real.ts": "r", "outside.ts": "o" });
  await symlink(join(root, "outside.ts"), join(root, "dir", "link.ts"));
  await symlink(join(root, "dir"), join(root, "dir", "loop"));
  const reader = await createFilesystem({ root });
  try {
    const listing = await listAll(reader, "dir");
    expect(listing.entries).toEqual(["dir/real.ts"]);
    expect(listing.excluded).toEqual({ symlink: 2 });
  } finally {
    await reader.close();
  }
});

test("a rule file edited between pages is reported as a change instead of applied to half a listing", async () => {
  const root = await fixture({
    ".ignore": "c.ts\n",
    "a.ts": "a",
    "b.ts": "b",
    "c.ts": "c",
    "d.ts": "d",
  });
  const reader = await createFilesystem({ root, limits: { pageSize: 2 } });
  try {
    const first = await reader.listPage(".");
    expect(first.nextCursor).toBeDefined();
    await writeFile(join(root, ".ignore"), "d.ts\n");
    const second = await reader.listPage(".", first.nextCursor);
    expect(second.entries).toEqual([]);
    expect(second.issues).toEqual([{ kind: "changed", path: "" }]);
    // The next listing starts from the rules as they are now.
    const fresh = await listAll(reader, ".");
    expect(fresh.entries.sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
  } finally {
    await reader.close();
  }
});

// --- Repository boundaries during a listing --------------------------------------------------
// A `.git` in a directory resets the Git ignore rules inherited from above it. A listing reads that
// decision once per directory it inherits from, so a boundary that appears, disappears or stops being
// recognized between pages must invalidate the listing rather than mix two rule contexts.
const boundaryFiles = {
  ".gitignore": "*.log\n",
  ".ignore": "search-only.txt\n",
  "a/b/x.log": "ignored by the git rule above the boundary",
  "a/b/keep.ts": "k",
  "a/b/more.ts": "m",
  "a/b/search-only.txt": "ignored by the search rules, which a boundary does not reset",
  "a/b/credentials.json": "sensitive name",
};
async function boundaryListing(root: string, change: () => Promise<void>, directory = "a/b") {
  const reader = await createFilesystem({ root, limits: { pageSize: 2 } });
  try {
    const first = await reader.listPage(directory);
    expect(first.nextCursor).toBeDefined();
    await change();
    const second = await reader.listPage(directory, first.nextCursor);
    const fresh = await listAll(reader, directory);
    return { second, fresh };
  } finally {
    await reader.close();
  }
}
const changedListing = { entries: [], issues: [{ kind: "changed", path: "a/b" }] };

test("a repository boundary created above a listed directory between pages invalidates the listing", async () => {
  const root = await fixture(boundaryFiles);
  const { second, fresh } = await boundaryListing(root, () =>
    writeFile(join(root, "a", ".git"), "gitdir: elsewhere"),
  );
  expect(second).toMatchObject(changedListing);
  // The next listing sees the boundary: the git rule is reset, the search rule and name policy are not.
  expect(fresh.entries.sort()).toEqual(["a/b/keep.ts", "a/b/more.ts", "a/b/x.log"]);
  expect(fresh.excluded).toEqual({ ignored: 1, sensitive_name: 1 });
  expect(fresh.issues).toEqual([]);
});

test("a repository boundary removed above a listed directory between pages invalidates the listing", async () => {
  const root = await fixture({ ...boundaryFiles, "a/.git": "gitdir: elsewhere" });
  const before = await createFilesystem({ root });
  const listed = await listAll(before, "a/b");
  await before.close();
  expect(listed.entries).toContain("a/b/x.log");
  const { second, fresh } = await boundaryListing(root, () => rm(join(root, "a", ".git")));
  expect(second).toMatchObject(changedListing);
  expect(fresh.entries.sort()).toEqual(["a/b/keep.ts", "a/b/more.ts"]);
  expect(fresh.excluded).toEqual({ ignored: 2, sensitive_name: 1 });
});

testIfDockerPosix(
  "a boundary that stops being recognized between pages invalidates the listing",
  async () => {
    const root = await fixture({ ...boundaryFiles, "a/.git": "gitdir: elsewhere", target: "t" });
    const { second, fresh } = await boundaryListing(root, async () => {
      // A symlink named .git is not a repository boundary, so the git rule above applies again.
      await rm(join(root, "a", ".git"));
      await symlink(join(root, "target"), join(root, "a", ".git"));
    });
    expect(second).toMatchObject(changedListing);
    expect(fresh.entries.sort()).toEqual(["a/b/keep.ts", "a/b/more.ts"]);
  },
);

test("a boundary that stays a boundary, or whose contents change, does not invalidate the listing", async () => {
  const root = await fixture({ ...boundaryFiles, "a/.git/HEAD": "ref: refs/heads/main" });
  const { second } = await boundaryListing(root, async () => {
    await writeFile(join(root, "a", ".git", "HEAD"), "ref: refs/heads/other");
    await writeFile(join(root, "a", ".git", "index"), "new file inside the repository");
  });
  expect(second.issues).toEqual([]);
  expect(
    second.entries.length + Object.values(second.excluded).reduce((sum, n) => sum + n, 0),
  ).toBeGreaterThan(0);
});

test("a boundary created inside the listed directory between pages invalidates the listing", async () => {
  const root = await fixture(boundaryFiles);
  const { second, fresh } = await boundaryListing(root, () =>
    writeFile(join(root, "a", "b", ".git"), "gitdir: elsewhere"),
  );
  expect(second).toMatchObject(changedListing);
  expect(fresh.entries.sort()).toEqual(["a/b/keep.ts", "a/b/more.ts", "a/b/x.log"]);
});
