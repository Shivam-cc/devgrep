import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats, type Dir } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore, { type Ignore } from "ignore";
import { storageDirectory } from "./storage";

/** These independent switches broaden only their named exclusion category. */
export type FilesystemPolicy = {
  hidden?: boolean;
  noIgnore?: boolean;
  includeDependencies?: boolean;
  includeSensitive?: boolean;
  /** Root-relative gitignore patterns that only narrow eligibility; repository rules cannot re-admit them. */
  exclude?: readonly string[];
};
export type Snapshot = Readonly<{ path: string; contentHash: string; source: string }>;
export type FilesystemIssue = {
  kind: "unreadable" | "changed" | "resource_limit" | "interrupted";
  path: string;
};
type Excluded = { status: "excluded"; reason: string };
type Issue = { status: "issue"; issue: FilesystemIssue };
export type SnapshotResult = { status: "ok"; snapshot: Snapshot } | Excluded | Issue;
/** Guarded metadata of a file when its content hash was verified. `settled` says it may vouch for the file later. */
export type FileState = Readonly<{
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  settled: boolean;
}>;
export type VerifyResult =
  | { status: "fresh"; state: FileState; reread: boolean }
  | { status: "stale" }
  | Excluded
  | Issue;
export type ConfirmResult = { status: "confirmed" } | { status: "unconfirmed" };
export type DirectoryEntry = { path: string; kind: "file" | "directory"; bytes?: number };
export type DirectoryPage = {
  entries: DirectoryEntry[];
  /** Per-reason counts of entries this page skipped; a skipped directory counts once. */
  excluded: Record<string, number>;
  nextCursor?: string;
  issues: FilesystemIssue[];
};

/** Exact default name policy. Dot paths require hidden independently of the other switches. */
export const filesystemDefaults = Object.freeze({
  dependencyDirectories: [
    "node_modules",
    "vendor",
    "venv",
    ".venv",
    ".tox",
    "__pycache__",
    "dist",
    "build",
    "coverage",
    "target",
    ".next",
    ".nuxt",
    ".turbo",
  ] as readonly string[],
  sensitiveNames: [
    "credentials",
    "credentials.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".netrc",
    ".npmrc",
    ".pypirc",
  ] as readonly string[],
  sensitiveSuffixes: [".pem", ".key", ".p12", ".pfx"] as readonly string[],
  pageSize: 128,
  maxOpenDirectories: 64,
  maxFileBytes: 16 * 1024 * 1024,
  maxIgnoreBytes: 1024 * 1024,
});
export type FilesystemOptions = {
  root: string;
  policy?: FilesystemPolicy;
  /** Additional absolute credential/cache locations. Always excluded. */
  protectedPaths?: readonly string[];
  limits?: Partial<
    Pick<
      typeof filesystemDefaults,
      "pageSize" | "maxOpenDirectories" | "maxFileBytes" | "maxIgnoreBytes"
    >
  >;
  signal?: AbortSignal;
};

/** The ignore rules in effect at one directory, and the rule files (or their absence) they were read from. */
type Scope = {
  directory: string;
  git?: Ignore;
  search?: Ignore;
  watched: Array<{ absolute: string; stat?: BigIntStats }>;
  /** Whether this directory was a repository boundary, which resets the git rules above it. Not set at the root. */
  boundary?: boolean;
};
/** The state of a walk from the root: the directory reached so far and the rules above and at it. */
type Walk = { directory: string; scopes: Scope[] };
type Eligible = {
  status: "eligible";
  path: string;
  absolute: string;
  stat: BigIntStats;
  ancestors: Array<{ path: string; stat: BigIntStats }>;
};
type Admitted = Eligible & { scopes: Scope[] };
type Eligibility = Admitted | Excluded | Issue;
type Cursor = { directory: string; handle: Dir; identity: Eligible; walk: Walk };
const excluded = (reason: string): Excluded => ({ status: "excluded", reason });
const issue = (kind: FilesystemIssue["kind"], path: string): Issue => ({
  status: "issue",
  issue: { kind, path },
});
function same(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}
/** A file modified more recently than this before it was read cannot certify its own metadata. */
const metadataSettleMs = 2000;
const maxVerifiedStates = 100_000;
function sameState(state: FileState, stat: BigIntStats) {
  return (
    state.dev === stat.dev &&
    state.ino === stat.ino &&
    state.size === stat.size &&
    state.mtimeNs === stat.mtimeNs &&
    state.ctimeNs === stat.ctimeNs
  );
}
function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function errorKind(error: unknown): FilesystemIssue["kind"] {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ? "changed" : "unreadable";
}
function isSensitive(name: string) {
  const lower = name.toLowerCase();
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    filesystemDefaults.sensitiveNames.includes(lower) ||
    filesystemDefaults.sensitiveSuffixes.some((suffix) => lower.endsWith(suffix))
  );
}

/** One invocation-scoped owner for eligibility, metadata reads, enumeration and content snapshots. */
export async function createFilesystem(options: FilesystemOptions) {
  const root = await realpath(resolve(options.root));
  const rootStat = await lstat(root, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error("Search root must be a directory");
  const policy = Object.freeze({ ...options.policy });
  const excludeRules = policy.exclude?.length ? ignore().add(policy.exclude) : undefined;
  const limits = { ...filesystemDefaults, ...options.limits };
  for (const name of [
    "pageSize",
    "maxOpenDirectories",
    "maxFileBytes",
    "maxIgnoreBytes",
  ] as const) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 1)
      throw new Error(`Invalid filesystem limit: ${name}`);
  }
  const protectedPaths = await Promise.all(
    [storageDirectory("config"), storageDirectory("cache"), ...(options.protectedPaths ?? [])].map(
      async (path) => {
        const absolute = resolve(path);
        try {
          return await realpath(absolute);
        } catch {
          return absolute;
        }
      },
    ),
  );
  const cursors = new Map<string, Cursor>();
  let closed = false;
  let openingDirectories = 0;

  function pathName(path: string) {
    if (isAbsolute(path)) return undefined;
    const absolute = resolve(root, path);
    return within(root, absolute)
      ? { absolute, path: relative(root, absolute).split(sep).join("/") }
      : undefined;
  }
  function stopped(path: string): Issue | undefined {
    return closed || options.signal?.aborted ? issue("interrupted", path) : undefined;
  }
  function hardExcluded(path: string) {
    return (
      path.split(sep).includes(".git") ||
      protectedPaths.some((protectedPath) => within(protectedPath, path))
    );
  }
  async function stable(identity: Eligible) {
    for (const ancestor of identity.ancestors) {
      const current = await lstat(ancestor.path, { bigint: true });
      // Child modifications legitimately change a directory's timestamps; its identity must stay fixed.
      if (
        !current.isDirectory() ||
        current.dev !== ancestor.stat.dev ||
        current.ino !== ancestor.stat.ino
      )
        return false;
    }
    return (
      same(identity.stat, await lstat(identity.absolute, { bigint: true })) &&
      (await realpath(identity.absolute)) === identity.absolute
    );
  }
  async function readBytes(
    identity: Eligible,
    ceiling: number,
  ): Promise<{ status: "ok"; bytes: Buffer } | Issue> {
    const interrupted = stopped(identity.path);
    if (interrupted) return interrupted;
    if (identity.stat.size > BigInt(ceiling)) return issue("resource_limit", identity.path);
    let handle;
    try {
      // NONBLOCK prevents a concurrent replacement with a FIFO from hanging the process.
      handle = await open(
        identity.absolute,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || !same(identity.stat, before)) return issue("changed", identity.path);
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const interruption = stopped(identity.path);
        if (interruption) return interruption;
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, ceiling - total + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > ceiling) return issue("resource_limit", identity.path);
        chunks.push(chunk.subarray(0, bytesRead));
      }
      if (!same(before, await handle.stat({ bigint: true })) || !(await stable(identity)))
        return issue("changed", identity.path);
      return { status: "ok", bytes: Buffer.concat(chunks, total) };
    } catch (error) {
      return issue(errorKind(error), identity.path);
    } finally {
      await handle?.close();
    }
  }
  // Search-local reuse; eviction only requires reparsing, never changes eligibility.
  const ruleCache = new Map<string, { stat: BigIntStats; rules: Ignore }>();
  type RuleFile = { rules?: Ignore; stat?: BigIntStats };
  async function ruleFile(directory: string, name: string): Promise<RuleFile | Issue> {
    const absolute = join(directory, name);
    try {
      const stat = await lstat(absolute, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) {
        ruleCache.delete(absolute);
        return {};
      }
      const cached = ruleCache.get(absolute);
      if (cached && same(cached.stat, stat)) {
        if (
          !(await stable({
            status: "eligible",
            path: relative(root, absolute),
            absolute,
            stat,
            ancestors: [],
          }))
        )
          return issue("changed", relative(root, absolute));
        ruleCache.delete(absolute);
        ruleCache.set(absolute, cached);
        return { rules: cached.rules, stat };
      }
      const bytes = await readBytes(
        { status: "eligible", path: relative(root, absolute), absolute, stat, ancestors: [] },
        limits.maxIgnoreBytes,
      );
      if (bytes.status === "issue") return bytes;
      try {
        const rules = ignore().add(new TextDecoder("utf-8", { fatal: true }).decode(bytes.bytes));
        ruleCache.delete(absolute);
        ruleCache.set(absolute, { stat, rules });
        if (ruleCache.size > 64) ruleCache.delete(ruleCache.keys().next().value!);
        return { rules, stat };
      } catch {
        return issue("unreadable", relative(root, absolute));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        ruleCache.delete(absolute);
        return {};
      }
      return issue(errorKind(error), relative(root, absolute));
    }
  }
  /** Whether a directory is the root of a nested repository: a `.git` that is a directory or a file. */
  async function isBoundary(directory: string) {
    try {
      const git = await lstat(join(directory, ".git"));
      return git.isDirectory() || git.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  }
  /** Adds the rules in effect at the walk's directory; a nested repository drops the git rules above it. */
  async function enterDirectory(walk: Walk, path: string): Promise<Issue | undefined> {
    if (policy.noIgnore) return;
    const directory = walk.directory;
    let boundary: boolean | undefined;
    if (directory !== root) {
      try {
        boundary = await isBoundary(directory);
      } catch (error) {
        return issue(errorKind(error), path);
      }
      if (boundary) for (const scope of walk.scopes) delete scope.git;
    }
    const git = await ruleFile(directory, ".gitignore");
    if ("status" in git) return git;
    const search = await ruleFile(directory, ".ignore");
    if ("status" in search) return search;
    walk.scopes.push({
      directory,
      git: git.rules,
      search: search.rules,
      watched: [
        { absolute: join(directory, ".gitignore"), stat: git.stat },
        { absolute: join(directory, ".ignore"), stat: search.stat },
      ],
      boundary,
    });
  }
  /**
   * Whether the rule files a walk read still look the way they did (or are still absent), and whether each
   * directory is still, or still is not, a repository boundary. Only that decision matters for inherited
   * rules, so a different kind of `.git`, or changes inside one, do not count.
   */
  async function rulesStable(walk: Walk) {
    for (const scope of walk.scopes) {
      if (scope.boundary !== undefined) {
        try {
          if ((await isBoundary(scope.directory)) !== scope.boundary) return false;
        } catch {
          return false;
        }
      }
      for (const { absolute, stat } of scope.watched) {
        try {
          const current = await lstat(absolute, { bigint: true });
          const file = current.isFile() && !current.isSymbolicLink();
          if (file ? !stat || !same(stat, current) : stat !== undefined) return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || stat !== undefined)
            return false;
        }
      }
    }
    return true;
  }
  /**
   * One child's own checks, given the rules established for its directory. Throws on I/O errors.
   * The name policy and the lstat come first; ignore rules are applied in order, nearest last.
   */
  async function admitChild(
    walk: Walk,
    name: string,
    rootRelative: string,
  ): Promise<Excluded | { status: "ok"; absolute: string; stat: BigIntStats }> {
    const absolute = join(walk.directory, name);
    if (hardExcluded(absolute)) return excluded("protected");
    if (!policy.hidden && name.startsWith(".")) return excluded("hidden");
    if (!policy.includeSensitive && isSensitive(name)) return excluded("sensitive_name");
    const stat = await lstat(absolute, { bigint: true });
    if (stat.isSymbolicLink()) return excluded("symlink");
    if (!stat.isDirectory() && !stat.isFile()) return excluded("special_file");
    if (
      stat.isDirectory() &&
      !policy.includeDependencies &&
      filesystemDefaults.dependencyDirectories.includes(name)
    )
      return excluded("dependency");
    let ignored = false;
    for (const scope of walk.scopes) {
      const candidate =
        relative(scope.directory, absolute).split(sep).join("/") + (stat.isDirectory() ? "/" : "");
      for (const matcher of [scope.git, scope.search]) {
        if (!matcher) continue;
        const result = matcher.test(candidate);
        if (result.ignored) ignored = true;
        else if (result.unignored) ignored = false;
      }
    }
    if (ignored) return excluded("ignored");
    if (excludeRules?.ignores(rootRelative + (stat.isDirectory() ? "/" : "")))
      return excluded("exclude_pattern");
    return { status: "ok", absolute, stat };
  }
  async function eligibility(input: string, allowMissing = false): Promise<Eligibility> {
    const named = pathName(input);
    if (!named) return excluded("outside_root");
    const interruption = stopped(named.path);
    if (interruption) return interruption;
    if (hardExcluded(named.absolute)) return excluded("protected");
    const components = named.path ? named.path.split("/") : [];
    const walk: Walk = { directory: root, scopes: [] };
    const ancestors: Eligible["ancestors"] = [];
    try {
      const currentRoot = await lstat(root, { bigint: true });
      if (
        !currentRoot.isDirectory() ||
        currentRoot.ino !== rootStat.ino ||
        currentRoot.dev !== rootStat.dev
      )
        return issue("changed", named.path);
      if (!components.length)
        return { status: "eligible", ...named, stat: currentRoot, ancestors, scopes: walk.scopes };
      ancestors.push({ path: root, stat: currentRoot });
      for (let index = 0; index < components.length; index++) {
        const rules = await enterDirectory(walk, named.path);
        if (rules) return rules;
        const admitted = await admitChild(
          walk,
          components[index]!,
          components.slice(0, index + 1).join("/"),
        );
        if (admitted.status !== "ok") return admitted;
        if (index === components.length - 1)
          return {
            status: "eligible",
            ...named,
            stat: admitted.stat,
            ancestors,
            scopes: walk.scopes,
          };
        if (!admitted.stat.isDirectory()) return excluded("not_directory");
        ancestors.push({ path: admitted.absolute, stat: admitted.stat });
        walk.directory = admitted.absolute;
      }
      return excluded("outside_root");
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT")
        return excluded("missing");
      return issue(errorKind(error), named.path);
    }
  }
  async function lookupFile(path: string) {
    const result = await eligibility(path, true);
    if (result.status !== "eligible") return result;
    return result.stat.isFile() ? { status: "file" as const } : excluded("not_file");
  }
  // Search-local record of the last content hash verified for a path and the guarded metadata it was
  // verified against. Only a hash and a few numbers are kept, never content. Eviction costs a reread.
  const verifiedStates = new Map<string, { contentHash: string; state: FileState }>();
  function remember(path: string, contentHash: string, stat: BigIntStats, startedAt: number) {
    const latest = Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
    const state: FileState = Object.freeze({
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      // Timestamps are coarse and a file can change twice within one tick, so a file touched shortly
      // before it was read cannot vouch for itself. A zero inode means the platform gave no identity.
      settled: stat.ino !== 0n && startedAt - latest >= metadataSettleMs,
    });
    verifiedStates.delete(path);
    verifiedStates.set(path, { contentHash, state });
    if (verifiedStates.size > maxVerifiedStates)
      verifiedStates.delete(verifiedStates.keys().next().value!);
    return state;
  }
  async function readEligible(
    admitted: Eligible,
    path: string,
    startedAt: number,
  ): Promise<{ status: "ok"; snapshot: Snapshot; state: FileState } | Excluded | Issue> {
    const read = await readBytes(admitted, limits.maxFileBytes);
    if (read.status !== "ok") return read;
    const current = await eligibility(path);
    if (current.status !== "eligible") return current;
    if (!same(admitted.stat, current.stat)) return issue("changed", admitted.path);
    if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(read.bytes.toString("latin1")))
      return excluded("binary");
    let source: string;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
    } catch {
      return excluded("invalid_utf8");
    }
    if (!policy.includeSensitive && /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(source))
      return excluded("private_key");
    const contentHash = createHash("sha256").update(read.bytes).digest("hex");
    return {
      status: "ok",
      snapshot: Object.freeze({ path: admitted.path, source, contentHash }),
      state: remember(admitted.path, contentHash, current.stat, startedAt),
    };
  }
  async function readSnapshot(path: string): Promise<SnapshotResult> {
    const startedAt = Date.now();
    const admitted = await eligibility(path);
    if (admitted.status !== "eligible") return admitted;
    if (!admitted.stat.isFile()) return excluded("not_file");
    const result = await readEligible(admitted, path, startedAt);
    return result.status === "ok" ? { status: "ok", snapshot: result.snapshot } : result;
  }
  /**
   * Compares a file with a content hash recorded earlier. Eligibility is always rechecked; the content
   * is reread unless guarded metadata still matches a state already verified against this same hash.
   * A content change that preserves every compared field (identity, size, both timestamps) can go
   * unseen: this is a shortcut for rechecks, not a guarantee.
   */
  async function verify(path: string, expectedHash: string): Promise<VerifyResult> {
    const startedAt = Date.now();
    const admitted = await eligibility(path);
    if (admitted.status !== "eligible") return admitted;
    if (!admitted.stat.isFile()) return excluded("not_file");
    const known = verifiedStates.get(admitted.path);
    if (
      known?.contentHash === expectedHash &&
      known.state.settled &&
      sameState(known.state, admitted.stat)
    )
      return { status: "fresh", state: known.state, reread: false };
    const result = await readEligible(admitted, path, startedAt);
    if (result.status !== "ok") return result;
    // The recorded hash, not whatever the file holds now, decides freshness.
    return result.snapshot.contentHash === expectedHash
      ? { status: "fresh", state: result.state, reread: true }
      : { status: "stale" };
  }
  /** Cheap final check that a verified state still describes the file, with eligibility rechecked. */
  async function confirm(path: string, state: FileState): Promise<ConfirmResult> {
    if (!state.settled) return { status: "unconfirmed" };
    const admitted = await eligibility(path);
    return admitted.status === "eligible" &&
      admitted.stat.isFile() &&
      sameState(state, admitted.stat)
      ? { status: "confirmed" }
      : { status: "unconfirmed" };
  }
  async function discard(token: string) {
    const cursor = cursors.get(token);
    cursors.delete(token);
    if (cursor) await cursor.handle.close();
  }
  /** Consume a cursor serially; closeCursor releases a deliberately pruned directory without draining it. */
  async function listPage(path = ".", token?: string): Promise<DirectoryPage> {
    const entries: DirectoryEntry[] = [];
    const excluded: Record<string, number> = {};
    const issues: FilesystemIssue[] = [];
    const named = pathName(path);
    if (!named) return { entries, excluded, issues };
    let cursor = token ? cursors.get(token) : undefined;
    if (token && (!cursor || cursor.directory !== named.path))
      throw new Error("Invalid directory cursor");
    try {
      if (!cursor) {
        const admitted = await eligibility(path);
        if (admitted.status === "issue") return { entries, excluded, issues: [admitted.issue] };
        if (admitted.status !== "eligible" || !admitted.stat.isDirectory())
          return { entries, excluded, issues };
        if (cursors.size + openingDirectories >= limits.maxOpenDirectories)
          return { entries, excluded, issues: [issue("resource_limit", named.path).issue] };
        // The rules above and at this directory are read once; each child then gets only its own checks.
        const walk: Walk = { directory: admitted.absolute, scopes: admitted.scopes };
        const rules = await enterDirectory(walk, named.path);
        if (rules) return { entries, excluded, issues: [rules.issue] };
        openingDirectories++;
        try {
          cursor = {
            directory: named.path,
            handle: await opendir(admitted.absolute, { bufferSize: limits.pageSize }),
            identity: admitted,
            walk,
          };
        } finally {
          openingDirectories--;
        }
        if (stopped(named.path)) {
          await cursor.handle.close();
          return { entries, excluded, issues: [issue("interrupted", named.path).issue] };
        }
        token = randomUUID();
        cursors.set(token, cursor);
      }
      if (
        stopped(named.path) ||
        !(await stable(cursor.identity)) ||
        !(await rulesStable(cursor.walk))
      ) {
        issues.push(issue(stopped(named.path) ? "interrupted" : "changed", named.path).issue);
        await discard(token!);
        return { entries, excluded, issues };
      }
      for (let scanned = 0; scanned < limits.pageSize; scanned++) {
        const entry = await cursor.handle.read();
        if (!entry) {
          const unchanged = (await stable(cursor.identity)) && (await rulesStable(cursor.walk));
          await discard(token!);
          return unchanged
            ? { entries, excluded, issues }
            : {
                entries: [],
                excluded: {},
                issues: [...issues, issue("changed", named.path).issue],
              };
        }
        const relativePath = named.path ? `${named.path}/${entry.name}` : entry.name;
        let admitted: Awaited<ReturnType<typeof admitChild>> | Issue | undefined =
          stopped(relativePath);
        if (!admitted) {
          try {
            admitted = await admitChild(cursor.walk, entry.name, relativePath);
          } catch (error) {
            admitted = issue(errorKind(error), relativePath);
          }
        }
        if (admitted.status === "issue") {
          issues.push(admitted.issue);
          if (admitted.issue.kind === "interrupted") {
            await discard(token!);
            return { entries, excluded, issues };
          }
        } else if (admitted.status === "ok")
          entries.push(
            admitted.stat.isDirectory()
              ? { path: relativePath, kind: "directory" }
              : { path: relativePath, kind: "file", bytes: Number(admitted.stat.size) },
          );
        else excluded[admitted.reason] = (excluded[admitted.reason] ?? 0) + 1;
      }
      if (!(await stable(cursor.identity)) || !(await rulesStable(cursor.walk))) {
        await discard(token!);
        return {
          entries: [],
          excluded: {},
          issues: [...issues, issue("changed", named.path).issue],
        };
      }
      return { entries, excluded, nextCursor: token, issues };
    } catch (error) {
      if (token) await discard(token);
      return {
        entries: [],
        excluded: {},
        issues: [...issues, issue(errorKind(error), named.path).issue],
      };
    }
  }
  async function close() {
    closed = true;
    ruleCache.clear();
    verifiedStates.clear();
    await Promise.all([...cursors.keys()].map(discard));
  }
  return { root, readSnapshot, verify, confirm, lookupFile, listPage, closeCursor: discard, close };
}
export type FilesystemReader = Awaited<ReturnType<typeof createFilesystem>>;
