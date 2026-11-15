import { basename, extname } from "node:path";
import type { DirectoryEntry, FilesystemReader, Snapshot } from "./filesystem";
import { EvaluationFailure, type EvaluationRequest } from "./evaluator";
import { inspect, pythonPreview, sourceForUnit, splitSource } from "./source";
import {
  navigationRequest,
  type DirectoryPreview,
  type FilePreview,
  type NavigationItem,
} from "./requests";
// Bound per-stage source work; the evaluator separately caps shared provider attempts.
export const stageWorkers = 32;
export const relevanceBoundary = 0.5;
export const weakScoreCeiling = 0.6;
const minimumPositiveScores = 32;
export const navigationByteBudget = 8_000_000;
export function navigationAdmissions<T extends { score: number }>(
  classified: T[],
  hasStrongEvidence: boolean,
) {
  const suppressWeak =
    !hasStrongEvidence &&
    classified.filter(({ score }) => score > relevanceBoundary && score < weakScoreCeiling)
      .length >= minimumPositiveScores;
  return {
    admitted: classified.filter(
      ({ score }) => score >= weakScoreCeiling || (!suppressWeak && score > relevanceBoundary),
    ),
    suppressWeak,
  };
}

export type Donor = { path: string; contentHash: string };
export type Candidate = Donor & { score: number };
export type Anchor = { path: string; classes: string[] };
export type DiscoveryContext = {
  query: string;
  signal: AbortSignal;
  reader: Pick<FilesystemReader, "readSnapshot" | "listPage" | "closeCursor">;
  /** Records a finding; terminal kinds also stop the search. */
  issue(kind: string, count?: number, message?: string): void;
  /** The search's live stop state, shared with every later stage. Read it when needed; never copy it. */
  search: { readonly stopped: boolean; stop(): void };
  /** Paths whose source has been read, for the result's inspected-file count. */
  inspected: Set<string>;
  /** Admitted files. Discovery adds to it; later stages read it. */
  candidates: Map<string, Candidate>;
  /** Rereads a source and compares its content hash to the one discovery recorded. */
  unchanged(source: Donor): Promise<Snapshot | undefined>;
  /** Evaluates a navigation request after validating the sources it was built from. */
  evaluate(request: EvaluationRequest, sources: Donor[]): Promise<Record<string, number>>;
  /** Reads one confident-looking source early so a large navigation budget can stop (selection-owned). */
  probe(
    choices: Array<{ item: NavigationItem; score: number }>,
    finalProbe?: boolean,
  ): Promise<void>;
};

/**
 * Hierarchical discovery: lists directories, previews files and directories, scores the previews
 * and admits candidates. It owns the state those steps share; stages that follow read it.
 */
export function createDiscovery(context: DiscoveryContext) {
  const {
    query,
    signal,
    reader,
    issue,
    search,
    inspected,
    candidates,
    unchanged,
    evaluate,
    probe,
  } = context;
  const visited = new Set<string>();
  const pruned = new Map<string, NavigationItem>();
  const previews = new Map<string, FilePreview>();
  const donors = new WeakMap<NavigationItem, Donor[]>();
  const anchors = new WeakMap<Anchor, Donor>();
  function buffered(item: NavigationItem, sources: Donor[]) {
    donors.set(
      item,
      sources.map(({ path, contentHash }) => ({ path, contentHash })),
    );
    return item;
  }
  let entriesSeen = 0;
  let navigationBytes = 0;
  let positiveScoresSeen = 0;
  let strongScoreSeen = false;
  let confidentSourceSeen = false;
  async function snapshot(path: string) {
    const result = await reader.readSnapshot(path);
    if (result.status === "issue") {
      issue(result.issue.kind);
      return;
    }
    if (result.status === "excluded") return;
    inspected.add(path);
    return result.snapshot;
  }
  async function score(items: NavigationItem[], anchor?: Anchor) {
    const results: Array<{ item: NavigationItem; score: number }> = [];
    const batches: NavigationItem[][] = [];
    let batch: NavigationItem[] = [];
    for (const item of items) {
      if (Buffer.byteLength(JSON.stringify(navigationRequest(query, [item], anchor))) > 38_000) {
        issue("request-size");
        continue;
      }
      if (
        batch.length &&
        (batch.length >= 128 ||
          Buffer.byteLength(JSON.stringify(navigationRequest(query, [...batch, item], anchor))) >
            38_000)
      ) {
        batches.push(batch);
        batch = [];
      }
      batch.push(item);
    }
    if (batch.length) batches.push(batch);
    let budgetPaused = false;
    async function scoreGroup(group: NavigationItem[]) {
      try {
        const request = navigationRequest(query, group, anchor);
        const requestBytes = Buffer.byteLength(JSON.stringify(request));
        if (
          !confidentSourceSeen &&
          positiveScoresSeen >= minimumPositiveScores &&
          navigationBytes + requestBytes > navigationByteBudget
        ) {
          batches.unshift(group);
          budgetPaused = true;
          return;
        }
        navigationBytes += requestBytes;
        const sources = group.flatMap((item) => donors.get(item) ?? []);
        if (anchor) sources.push(anchors.get(anchor)!);
        const scores = await evaluate(request, sources);
        group.forEach((item, index) => {
          const probability = scores[`q${index}`]!;
          if (probability >= weakScoreCeiling) strongScoreSeen = true;
          if (probability > relevanceBoundary) positiveScoresSeen++;
          results.push({ item, score: probability });
        });
        await probe(group.map((item, index) => ({ item, score: scores[`q${index}`]! })));
      } catch (error) {
        if (
          error instanceof EvaluationFailure &&
          (error.kind === "source-invalid" || (error.kind === "provider" && error.splitEligible)) &&
          group.length > 1
        ) {
          const middle = Math.ceil(group.length / 2);
          batches.push(group.slice(0, middle), group.slice(middle));
        } else if (!(error instanceof EvaluationFailure && error.kind === "source-invalid"))
          issue(
            error instanceof EvaluationFailure ? error.kind : "provider",
            1,
            error instanceof EvaluationFailure ? error.message : undefined,
          );
      }
    }
    // Failed groups append their halves to the same queue. A recovered parent is
    // not incomplete; only an exhausted leaf or a terminal failure records an issue.
    // A pending group may still contain a strong match, so finish in-flight work
    // before reporting that the budget was reached without confident source.
    while (batches.length && !search.stopped && !signal.aborted) {
      await new Promise<void>((resolve, reject) => {
        let active = 0;
        let rejected = false;
        function pump() {
          if (rejected) return;
          while (
            active < stageWorkers &&
            batches.length &&
            !budgetPaused &&
            !search.stopped &&
            !signal.aborted
          ) {
            const group = batches.shift()!;
            active++;
            scoreGroup(group).then(
              () => {
                active--;
                pump();
              },
              (error) => {
                rejected = true;
                reject(error);
              },
            );
          }
          if (active === 0) resolve();
        }
        pump();
      });
      if (search.stopped || signal.aborted || !budgetPaused) break;
      if (!confidentSourceSeen) await probe(results, true);
      if (search.stopped || signal.aborted) break;
      if (!confidentSourceSeen) {
        issue("low_confidence_budget");
        search.stop();
      }
      budgetPaused = false;
    }
    return results;
  }
  async function previewDirectory(path: string): Promise<DirectoryPreview | undefined> {
    const preview: DirectoryPreview = {
      entries: [],
      truncated: false,
      sampledFiles: 0,
      sampledDirectories: 0,
      sampledExtensions: {},
    };
    let cursor: string | undefined;
    let bytes = 0;
    try {
      do {
        const page = await reader.listPage(path, cursor);
        cursor = page.nextCursor;
        for (const entry of page.issues) issue(entry.kind);
        if (page.issues.length) return;
        for (const entry of page.entries) {
          const child = { name: basename(entry.path), kind: entry.kind };
          const size = Buffer.byteLength(JSON.stringify(child));
          if (preview.entries.length >= 64 || bytes + size > 4096) {
            preview.truncated = true;
            break;
          }
          preview.entries.push(child);
          bytes += size;
          if (entry.kind === "directory") preview.sampledDirectories++;
          else {
            preview.sampledFiles++;
            const extension = extname(entry.path) || "[no extension]";
            preview.sampledExtensions[extension] = (preview.sampledExtensions[extension] ?? 0) + 1;
          }
        }
        if (preview.truncated) break;
      } while (cursor && !search.stopped);
      if (cursor) preview.truncated = true;
    } finally {
      if (cursor) await reader.closeCursor(cursor);
    }
    preview.entries.sort((a, b) => a.name.localeCompare(b.name));
    return preview;
  }
  async function withDirectoryContent(item: NavigationItem): Promise<NavigationItem> {
    const preview = {
      ...item.childPreview!,
      contentSamples: [] as NonNullable<DirectoryPreview["contentSamples"]>,
    };
    const sources: Donor[] = [];
    const children = preview.entries.filter((child) => child.kind === "file");
    const perFile = Math.max(80, Math.floor(16000 / Math.max(1, children.length)));
    for (const child of children) {
      if (search.stopped) break;
      const snapshotValue = await snapshot(`${item.path}/${child.name}`);
      if (!snapshotValue || Buffer.byteLength(snapshotValue.source) > 1_000_000) continue;
      sources.push({ path: snapshotValue.path, contentHash: snapshotValue.contentHash });
      const source = snapshotValue.source;
      const part = Math.floor(perFile / 3);
      const offsets = [
        0,
        Math.max(0, Math.floor(source.length / 2) - Math.floor(part / 2)),
        Math.max(0, source.length - part),
      ];
      preview.contentSamples.push({
        name: child.name,
        truncated: source.length > perFile,
        source:
          source.length <= perFile
            ? source
            : offsets
                .map((start) => `[character offset ${start}]\n${source.slice(start, start + part)}`)
                .join("\n...\n"),
      });
    }
    while (
      Buffer.byteLength(JSON.stringify(preview)) > 28000 &&
      preview.contentSamples.some((sample) => sample.source.length > 80)
    ) {
      for (const sample of preview.contentSamples) {
        sample.source = sample.source.slice(
          0,
          Math.max(80, Math.floor(sample.source.length * 0.8)),
        );
        sample.truncated = true;
      }
    }
    return buffered({ ...item, childPreview: preview }, sources);
  }
  async function previewFile(source: Snapshot): Promise<FilePreview> {
    const bytes = Buffer.from(source.source);
    let text = new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, 16384), {
      stream: bytes.length > 16384,
    });
    let truncated = bytes.length > 16384;
    while (Buffer.byteLength(JSON.stringify(text)) > 24000) {
      let end = Math.floor(text.length * 0.75);
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      text = text.slice(0, end);
      truncated = true;
    }
    const preview: FilePreview = {
      sizeBytes: bytes.length,
      extension: extname(source.path),
      text,
      previewBytes: Buffer.byteLength(text),
      truncated,
      range: "opening bytes",
      declarations: [],
      declarationIndexTruncated: false,
    };
    if (truncated && /\.pyi?$/.test(source.path) && bytes.length <= 1_000_000) {
      const sampled = await pythonPreview(source, query, 16384, signal);
      if (
        sampled?.truncated &&
        sampled.text &&
        Buffer.byteLength(sampled.text) <= 16384 &&
        Buffer.byteLength(JSON.stringify(sampled.text)) <= 24000
      ) {
        preview.text = sampled.text;
        preview.previewBytes = sampled.previewBytes;
        preview.range = "sampled source ranges";
      }
    }
    if (
      truncated &&
      /\.(?:pyi?|[cm]?[jt]s|[jt]sx|go|rs)$/.test(source.path) &&
      bytes.length <= 1_000_000
    ) {
      const syntax = await inspect(source, {
        signal: signal,
        maxUnitBytes: Math.max(4, bytes.length),
      });
      preview.declarations = syntax.units
        .filter((unit) => !unit.partial)
        .map((unit) => ({ name: unit.name, ...unit.range }));
      while (preview.declarations.length && Buffer.byteLength(JSON.stringify(preview)) > 32000) {
        preview.declarations.pop();
        preview.declarationIndexTruncated = true;
      }
    }
    return preview;
  }
  async function discover(seeds: string[], anchor?: Anchor) {
    const directories = [...seeds];
    while (directories.length && !search.stopped && entriesSeen < 100_000) {
      const level = directories.splice(0).map((path) => ({ path, depth: 0 }));
      const items: NavigationItem[] = [];
      const hashes = new Map<string, string>();
      for (let index = 0; index < level.length && !search.stopped; index++) {
        const current = level[index]!;
        if (entriesSeen >= 100_000) {
          issue("resource_limit");
          break;
        }
        if (visited.has(current.path)) continue;
        visited.add(current.path);
        const entries: DirectoryEntry[] = [];
        let cursor: string | undefined;
        try {
          do {
            const page = await reader.listPage(current.path, cursor);
            cursor = page.nextCursor;
            for (const entry of page.issues) issue(entry.kind);
            entries.push(...page.entries);
            if (
              entriesSeen + entries.length > 100_000 ||
              (cursor && entriesSeen + entries.length === 100_000)
            ) {
              issue("resource_limit");
              break;
            }
          } while (cursor && !search.stopped);
        } finally {
          if (cursor) await reader.closeCursor(cursor);
        }
        for (const entry of entries.sort((a, b) => a.path.localeCompare(b.path))) {
          if (search.stopped) break;
          if (entriesSeen++ >= 100_000) {
            issue("resource_limit");
            break;
          }
          if (entry.kind === "directory") {
            if (current.depth === 0) level.push({ path: entry.path, depth: 1 });
            else {
              const childPreview = await previewDirectory(entry.path);
              if (!childPreview) continue;
              const item: NavigationItem = { path: entry.path, kind: "directory", childPreview };
              items.push(anchor ? await withDirectoryContent(item) : item);
            }
          } else {
            const source = await snapshot(entry.path);
            if (!source) continue;
            hashes.set(entry.path, source.contentHash);
            const filePreview = await previewFile(source);
            previews.set(entry.path, filePreview);
            // A file over the selection ceiling is still scored from its preview; the result reports it.
            if (Buffer.byteLength(source.source) > 1_000_000) issue("resource_limit");
            items.push(buffered({ path: entry.path, kind: "file", filePreview }, [source]));
          }
        }
      }
      const previewsToScore: NavigationItem[] = [];
      const previewsToExpand: NavigationItem[] = [];
      for (const item of items) {
        if (
          item.kind === "file" &&
          item.filePreview &&
          item.filePreview.sizeBytes <= 1_000_000 &&
          Buffer.byteLength(JSON.stringify(navigationRequest(query, [item], anchor))) > 38_000
        )
          previewsToExpand.push(item);
        else previewsToScore.push(item);
      }
      const classified = await score(previewsToScore, anchor);
      const remaining: NavigationItem[] = [];
      for (const item of previewsToExpand) {
        const filePreview = item.filePreview!;
        const source = await unchanged({ path: item.path, contentHash: hashes.get(item.path)! });
        if (!source) continue;
        // Requests too large for preview scoring are split into bounded chunks.
        // Otherwise admission uses the preview; unseen source may still be relevant.
        for (const chunk of splitSource(source, 12_000)) {
          const text = sourceForUnit(source, chunk);
          remaining.push(
            buffered(
              {
                path: item.path,
                kind: "file",
                filePreview: {
                  sizeBytes: filePreview.sizeBytes,
                  extension: filePreview.extension,
                  text,
                  previewBytes: Buffer.byteLength(text),
                  truncated: true,
                  range: "sampled source ranges",
                },
              },
              [source],
            ),
          );
        }
      }
      classified.push(...(await score(remaining, anchor)));
      const { admitted, suppressWeak } = navigationAdmissions(classified, strongScoreSeen);
      for (const { item, score: probability } of admitted) {
        if (item.kind === "directory") {
          directories.push(item.path);
        } else {
          const prior = candidates.get(item.path);
          if (!prior || probability > prior.score)
            candidates.set(item.path, {
              path: item.path,
              contentHash: hashes.get(item.path)!,
              score: probability,
            });
        }
      }
      for (const { item, score: probability } of classified)
        if (
          item.kind === "directory" &&
          (probability <= relevanceBoundary || (suppressWeak && probability < weakScoreCeiling)) &&
          !anchor
        )
          pruned.set(item.path, item);
    }
    if (directories.length) issue("resource_limit");
  }
  return {
    discover,
    score,
    withDirectoryContent,
    previews,
    pruned,
    donors,
    anchors,
    get strongScoreSeen() {
      return strongScoreSeen;
    },
    get confidentSourceSeen() {
      return confidentSourceSeen;
    },
    set confidentSourceSeen(value: boolean) {
      confidentSourceSeen = value;
    },
  };
}
export type Discovery = ReturnType<typeof createDiscovery>;
