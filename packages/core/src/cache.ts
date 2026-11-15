import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, opendir, rename, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };
export type CacheInput = {
  request: JsonValue;
  namespace: { model: string; provider: string; policyVersion: string; [key: string]: string };
};
export type CacheAnswers = Record<string, number>;
export type CacheIssue = "cache_unavailable" | "cache_corrupt" | "cache_limit";
export type CacheOptions = {
  /** Caller supplies the storage location; this directory contains only devgrep cache data. */
  directory: string;
  enabled?: boolean;
  ttlMs?: number;
  maxBytes?: number;
  now?: () => number;
};
const schema = 1;
const entryName = /^[a-f0-9]{64}\.json$/;
const pendingName = /^\.pending-[a-f0-9-]+$/;
/** Successfully written bytes that trigger a maintenance pass. The cap is soft; see `headroom`. */
const maintenanceBytes = 1024 * 1024;
const createdAtPrefix = new RegExp(
  `^\\{"schema":${schema},"createdAt":(-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)[,}]`,
);

function validAnswers(value: unknown): value is CacheAnswers {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((answer) => typeof answer === "number" && Number.isFinite(answer))
  );
}
function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Answer-only, best-effort storage; the evaluator must validate success before calling put. */
export function createEvaluationCache(options: CacheOptions) {
  const directory = resolve(options.directory);
  const entries = join(directory, "entries");
  const enabled = options.enabled !== false;
  const ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const now = options.now ?? Date.now;
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  )
    throw new Error("Invalid cache limits");
  const maxEntryBytes = Math.min(maxBytes, 1024 * 1024);
  const issues = new Map<CacheIssue, number>();
  let hits = 0,
    misses = 0;
  function warn(kind: CacheIssue) {
    issues.set(kind, (issues.get(kind) ?? 0) + 1);
  }
  function key(input: CacheInput) {
    // Preserve request/question ordering. Only this digest, never the serialized request, reaches disk.
    return createHash("sha256")
      .update(JSON.stringify([schema, input.namespace, input.request]))
      .digest("hex");
  }
  async function checkDirectory(path: string, create: boolean) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Cache path is not a directory");
    if (create && (info.mode & 0o777) !== 0o700) await chmod(path, 0o700);
  }
  async function prepare(create: boolean) {
    await checkDirectory(directory, create);
    await checkDirectory(entries, create);
  }
  async function get(input: CacheInput): Promise<CacheAnswers | undefined> {
    if (!enabled) {
      misses++;
      return undefined;
    }
    let handle;
    try {
      await prepare(false);
      handle = await open(
        join(entries, `${key(input)}.json`),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxEntryBytes) {
        warn("cache_corrupt");
        misses++;
        return undefined;
      }
      const buffer = Buffer.allocUnsafe(maxEntryBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, null);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (length > maxEntryBytes) {
        warn("cache_corrupt");
        misses++;
        return undefined;
      }
      let value;
      try {
        value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)),
        );
      } catch {
        warn("cache_corrupt");
        misses++;
        return undefined;
      }
      if (
        value?.schema !== schema ||
        typeof value.createdAt !== "number" ||
        !Number.isFinite(value.createdAt) ||
        !validAnswers(value.answers)
      ) {
        warn("cache_corrupt");
        misses++;
        return undefined;
      }
      const age = now() - value.createdAt;
      if (age < 0 || age >= ttlMs) {
        misses++;
        return undefined;
      }
      hits++;
      return value.answers;
    } catch (error) {
      if (!missing(error)) warn("cache_unavailable");
      misses++;
      return undefined;
    } finally {
      try {
        await handle?.close();
      } catch {
        warn("cache_unavailable");
      }
    }
  }
  async function remove(path: string) {
    try {
      await unlink(path);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  // The entry's creation time sits at the start of every payload, so expiry needs no full read.
  async function createdAt(path: string): Promise<number | undefined | "vanished"> {
    let handle;
    try {
      handle = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const buffer = Buffer.alloc(128);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const match = createdAtPrefix.exec(buffer.toString("latin1", 0, bytesRead));
      return match ? Number(match[1]) : undefined;
    } catch (error) {
      if (missing(error)) return "vanished";
      throw error;
    } finally {
      await handle?.close().catch(() => warn("cache_unavailable"));
    }
  }
  // The byte cap is a soft limit enforced by amortized passes, not a hard ceiling:
  //  - A pass evicts to `maxBytes - headroom`; the next one starts when this instance's estimate of the
  //    cache size passes `maxBytes`, so one pass serves about `headroom` bytes of growth. With a single
  //    writer that completes each save before the next, the cache is under `maxBytes` whenever a save
  //    returns; it is briefly over while the save that crosses the cap runs its pass.
  //  - The save that starts a pass waits for it; other writers are not held. Saves finishing while a
  //    pass runs, saves in flight, and other processes can all add bytes the estimate does not yet
  //    include; a pass reconciles the estimate with the disk.
  //  - A pass also runs after about `maintenanceBytes` of successfully written bytes, replacements
  //    included. Expiry cleanup is best effort and only a pass does it, started only by a save: a
  //    long-lived instance can keep an expired entry until about that much more has been written, and an
  //    instance that never saves reclaims nothing. A new instance reclaims on its first successful save,
  //    if that pass succeeds. Size is tracked separately (`since.bytes`), so replacing an entry never
  //    counts as growth.
  // The estimate is per instance and approximate. Bounded known errors: a save racing a pass can be
  // counted or missed once by up to its own size, and saves from other processes appear only at the next pass.
  const headroom = Math.min(maintenanceBytes, Math.floor(maxBytes / 8));
  let retained: number | undefined;
  let since = { bytes: 0, written: 0 };
  let pass: Promise<void> | undefined;
  let generation = 0;
  // While a pass runs: entries this instance published since it began, so the pass counts each once.
  let published: Map<string, { size: number; net: number }> | undefined;
  const publishing = new Map<string, Promise<void>>();
  /** Saves of one key run one at a time so each sees the size the previous one left; other keys stay concurrent. */
  async function exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
    const previous = publishing.get(name);
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    publishing.set(name, turn);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (publishing.get(name) === turn) publishing.delete(name);
    }
  }
  function account(name: string, bytes: number, net: number) {
    since.bytes += net;
    // Housekeeping is paced by successful writes, replacements included; size is tracked by `net`.
    since.written += bytes;
    const prior = published?.get(name);
    published?.set(name, { size: bytes, net: (prior?.net ?? 0) + net });
  }
  async function existingSize(path: string) {
    try {
      const info = await lstat(path);
      return info.isFile() ? info.size : 0;
    } catch {
      return 0;
    }
  }
  /** One streaming pass: reclaim expired entries, then keep entries in scan order up to the byte budget. Returns bytes kept. */
  async function sweep(started: number) {
    // Streaming retention bounds memory even with many tiny entries. Eviction is deliberately not LRU.
    const budget = maxBytes - headroom;
    let retainedBytes = 0;
    // An entry this instance published during the pass is already in `since`; the pass counts it, so
    // take it out of `since` and use the size that was published rather than the one measured earlier.
    const taken = (name: string) => {
      const entry = started === generation ? published?.get(name) : undefined;
      if (!entry) return undefined;
      published!.delete(name);
      since.bytes -= entry.net;
      return entry;
    };
    const scan = await opendir(entries);
    for await (const entry of scan) {
      if (!entryName.test(entry.name) && !pendingName.test(entry.name)) continue;
      const path = join(entries, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (pendingName.test(entry.name)) {
          // Abandoned publications after a crash must not accumulate forever; current writes get an hour.
          if (Date.now() - info.mtimeMs > 60 * 60 * 1000) await remove(path);
          continue;
        }
        const created = await createdAt(path);
        const publishedEntry = taken(entry.name);
        if (created === "vanished") continue;
        const size = publishedEntry?.size ?? info.size;
        const expired = created !== undefined && now() - created >= ttlMs;
        if (expired || retainedBytes + size > budget) {
          try {
            await remove(path);
            continue;
          } catch {
            warn("cache_unavailable");
          }
        }
        retainedBytes += size;
      } catch (error) {
        taken(entry.name);
        if (!missing(error)) warn("cache_unavailable");
      }
    }
    return retainedBytes;
  }
  function maintain() {
    const started = generation;
    const prior = since;
    since = { bytes: 0, written: 0 };
    published = new Map();
    pass = sweep(started)
      .then(
        (kept) => {
          if (started === generation) retained = kept;
        },
        (error) => {
          // Nothing was reconciled; keep what was written so the next put tries again.
          if (started === generation)
            since = { bytes: prior.bytes + since.bytes, written: prior.written + since.written };
          throw error;
        },
      )
      .finally(() => {
        pass = undefined;
        published = undefined;
      });
    return pass;
  }
  function maintenanceDue() {
    return (
      retained === undefined ||
      since.written >= maintenanceBytes ||
      retained + since.bytes > maxBytes
    );
  }
  async function cleanupDetached() {
    const scan = await opendir(directory);
    for await (const entry of scan) {
      if (!/^\.cleared-[a-f0-9-]+$/.test(entry.name)) continue;
      try {
        await rm(join(directory, entry.name), { recursive: true, force: true });
      } catch (error) {
        if (!missing(error)) warn("cache_unavailable");
      }
    }
  }
  async function put(input: CacheInput, answers: CacheAnswers): Promise<void> {
    if (!enabled) return;
    let temporary: string | undefined;
    let handle;
    try {
      if (!validAnswers(answers)) {
        warn("cache_corrupt");
        return;
      }
      const payload = JSON.stringify({ schema, createdAt: now(), answers });
      if (Buffer.byteLength(payload) > maxEntryBytes) {
        warn("cache_limit");
        return;
      }
      const name = `${key(input)}.json`;
      const destination = join(entries, name);
      await prepare(true);
      await cleanupDetached();
      temporary = join(entries, `.pending-${randomUUID()}`);
      handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      await handle.writeFile(payload);
      await handle.close();
      handle = undefined;
      const bytes = Buffer.byteLength(payload);
      const staged = temporary;
      await exclusive(name, async () => {
        const replaced = await existingSize(destination);
        await rename(staged, destination);
        temporary = undefined;
        account(name, bytes, bytes - replaced);
      });
      if (!pass && maintenanceDue()) await maintain();
    } catch {
      warn("cache_unavailable");
    } finally {
      try {
        await handle?.close();
      } catch {
        warn("cache_unavailable");
      }
      if (temporary) {
        try {
          await remove(temporary);
        } catch {
          warn("cache_unavailable");
        }
      }
    }
  }
  async function clear(): Promise<void> {
    generation++;
    retained = undefined;
    since = { bytes: 0, written: 0 };
    // Detach the current generation atomically. Later writers create a new one; no global lock or pause.
    const detached = join(directory, `.cleared-${randomUUID()}`);
    try {
      await checkDirectory(directory, false);
      try {
        await checkDirectory(entries, false);
        await rename(entries, detached);
      } catch (error) {
        if (!missing(error)) throw error;
      }
      await cleanupDetached();
    } catch (error) {
      if (!missing(error)) warn("cache_unavailable");
    }
  }
  function stats() {
    return { hits, misses, issues: [...issues].map(([kind, count]) => ({ kind, count })) };
  }
  return { get, put, clear, stats };
}
export type EvaluationCache = ReturnType<typeof createEvaluationCache>;
