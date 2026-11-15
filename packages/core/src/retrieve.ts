import { createFilesystem, type FileState, type Snapshot } from "./filesystem";
import { type EvaluationRequest, EvaluationFailure } from "./evaluator";
import { inspect } from "./source";
export { navigationByteBudget } from "./discovery";
import {
  createDiscovery,
  navigationAdmissions,
  relevanceBoundary,
  stageWorkers,
  weakScoreCeiling,
  type Anchor,
  type Candidate,
  type Donor,
} from "./discovery";
import { fileAssessmentRequest, type NavigationItem, type Evidence } from "./requests";
import {
  selectFile,
  wholeFileContextBytes,
  sourceBatchSize,
  sourceConfidenceBoundary,
  type SelectionResult,
} from "./selection";
import { localCallContext } from "./call-context";
import { selectTestBodies } from "./test-body-selection";
import { repositoryContext } from "./repository-context";
import type { Evaluator, FileEvidence, RetrievalResult, SearchInput } from "./types";
/** Traversal owns admission; every stage reads through the same eligibility policy. */
export async function retrieve(input: SearchInput, evaluator: Evaluator): Promise<RetrievalResult> {
  const reader = await createFilesystem({
    root: input.root,
    policy: input.policy,
    signal: input.signal,
    protectedPaths: input.protectedPaths,
  });
  const issues = new Map<string, number>();
  let providerFailure: string | undefined;
  const inspected = new Set<string>();
  const candidates = new Map<string, Candidate>();
  const files = new Map<string, FileEvidence>();
  const declarations = new Map<string, SelectionResult["declarations"]>();
  // The evaluator calls beforeAttempt for each attempt, and again whenever it loops after a rate-limit
  // wait. The checks behind those calls read concurrently, but their verdicts are released in the order
  // beforeAttempt was invoked. That is not the order evaluate() was called (cache lookups, provider slots
  // and rate waits come first) and it does not fix the order requests reach the provider.
  let verdictOrder: Promise<void> = Promise.resolve();
  async function freshEvaluation(request: EvaluationRequest, sources: Donor[], navigation = false) {
    const unique = [...new Map(sources.map((source) => [source.path, source])).values()];
    const validate = async () => {
      const verified: Array<{ source: Donor; state: FileState }> = [];
      for (const source of unique) {
        const result = await fresh(source);
        if (!result) throw new EvaluationFailure("source-invalid");
        verified.push({ source, state: result.state });
      }
      return verified;
    };
    const beforeAttempt = () => {
      // Concurrent checks only add to issue counts and replace a file's record with the same
      // omitted record; a check that passes writes nothing, so it cannot undo another's invalidation.
      // Overlap is bounded by the callers' worker pools and the evaluator's slots.
      const check = validate();
      check.catch(() => {});
      let finished = false;
      void check.then(
        () => (finished = true),
        () => {},
      );
      const verdict = verdictOrder.then(async () => {
        // A check that finished before its turn waited in the queue, and a source can change while it
        // waits. Each source is confirmed again here, inside the ordered turn, so later verdicts wait for it:
        // one eligibility walk per source, plus a content read where metadata cannot vouch for the file
        // (modified recently, changed, or no inode). A check that did not wait skips this.
        const waited = finished;
        const verified = await check;
        if (!waited) return;
        for (const { source, state } of verified) {
          if ((await reader.confirm(source.path, state)).status === "confirmed") continue;
          if (!(await fresh(source))) throw new EvaluationFailure("source-invalid");
        }
      });
      verdictOrder = verdict.then(
        () => {},
        () => {},
      );
      return verdict;
    };
    return evaluator.evaluate(request, { navigation, beforeAttempt });
  }
  const sourceProbes = new Set<string>();
  const firstSelections = new Map<string, { contentHash: string; selection: SelectionResult }>();
  let stop = false;
  function issue(kind: string, count = 1, message?: string) {
    if (kind === "provider") providerFailure ??= message;
    issues.set(kind, (issues.get(kind) ?? 0) + count);
    if (["authentication", "request-limit", "cancelled", "interrupted"].includes(kind)) stop = true;
  }
  const search = {
    get stopped() {
      return stop;
    },
    stop() {
      stop = true;
    },
  };
  const discovery = createDiscovery({
    query: input.query,
    signal: input.signal,
    reader,
    issue,
    search,
    inspected,
    candidates,
    unchanged,
    evaluate: (request, sources) => freshEvaluation(request, sources, true),
    probe: confirmSource,
  });
  const { discover, score, withDirectoryContent, previews, pruned, donors, anchors } = discovery;
  function sortedCandidates() {
    return [...candidates.values()].sort(
      (a, b) => b.score - a.score || a.path.localeCompare(b.path),
    );
  }
  /** Records that a source can no longer back its evidence and withdraws what was selected from it. */
  function invalidate(path: string, kind: string) {
    issue(kind);
    if (kind === "interrupted") return;
    const prior = files.get(path);
    if (prior)
      files.set(path, {
        ...prior,
        roles: [],
        priority: undefined,
        presentationExcerpts: [],
        selectedPresentationExcerpts: [],
        callLeads: [],
        presentationSelected: [],
        sourceDecisions: [],
        leads: [],
        selected: [],
        rendered: [],
        excerpts: [],
        sourceOmitted: true,
      });
  }
  /** Rereads a source for its content, which the caller needs; undefined if it no longer matches. */
  async function unchanged(candidate: { path: string; contentHash: string }) {
    const result = await reader.readSnapshot(candidate.path);
    if (result.status === "ok" && result.snapshot.contentHash === candidate.contentHash) {
      inspected.add(candidate.path);
      return result.snapshot;
    }
    invalidate(candidate.path, result.status === "issue" ? result.issue.kind : "changed");
  }
  /** Checks that a source still matches without needing its content, so verified metadata can spare the read. */
  async function fresh(candidate: { path: string; contentHash: string }) {
    const result = await reader.verify(candidate.path, candidate.contentHash);
    if (result.status === "fresh") {
      inspected.add(candidate.path);
      return result;
    }
    invalidate(candidate.path, result.status === "issue" ? result.issue.kind : "changed");
  }
  async function selectSource(
    candidate: { path: string; contentHash: string; score: number },
    source: Snapshot,
    previous?: FileEvidence,
    evidence?: () => Promise<Evidence[] | undefined>,
  ) {
    if (Buffer.byteLength(source.source) > 1_000_000) {
      issue("source_inspection_limit");
      return;
    }
    const selection = await selectFile(
      source,
      input.query,
      candidate.score,
      {
        get requests() {
          return evaluator.requests;
        },
        evaluate: (request) => {
          const context = request.state as { selectedEvidence?: Evidence[] };
          return freshEvaluation(request, [
            candidate,
            ...(context.selectedEvidence ?? []).map((entry) => candidates.get(entry.path)!),
          ]);
        },
      },
      async () => {
        if (input.signal.aborted) throw new EvaluationFailure("cancelled");
        const current = await fresh(candidate);
        if (input.signal.aborted) throw new EvaluationFailure("cancelled");
        if (!current) return null;
        return { evidence: await evidence?.() };
      },
      previous,
      input.signal,
    );
    for (const entry of selection.issues)
      if (entry.kind !== "source-invalid")
        issue(entry.kind, entry.count, selection.providerFailure);
    return selection;
  }
  async function confirmSource(
    choices: Array<{ item: NavigationItem; score: number }>,
    finalProbe = false,
  ) {
    if (
      discovery.confidentSourceSeen ||
      (!finalProbe && sourceProbes.size >= 4) ||
      stop ||
      input.signal.aborted
    )
      return;
    const available = choices.flatMap(({ item, score }) =>
      item.kind === "file"
        ? [{ ...donors.get(item)!.find((source) => source.path === item.path)!, score }]
        : [],
    );
    if (finalProbe) available.push(...candidates.values());
    const ordered = finalProbe
      ? available.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      : available;
    const candidate = ordered.find(
      ({ path, score }) =>
        previews.get(path)!.sizeBytes <= (finalProbe ? 1_000_000 : wholeFileContextBytes) &&
        score >= weakScoreCeiling &&
        !(finalProbe ? firstSelections.has(path) : sourceProbes.has(path)),
    );
    if (!candidate) return;
    sourceProbes.add(candidate.path);
    const source = await unchanged(candidate);
    if (
      !source ||
      Buffer.byteLength(source.source) > (finalProbe ? 1_000_000 : wholeFileContextBytes)
    )
      return;
    if (!finalProbe) {
      const syntax = await inspect(source, { signal: input.signal });
      if (syntax.units.length > sourceBatchSize) return;
    }
    const selection = await selectSource(candidate, source);
    if (!selection) return;
    firstSelections.set(candidate.path, { contentHash: candidate.contentHash, selection });
    if (
      !selection.issues.length &&
      !selection.file.sourceOmitted &&
      selection.file.sourceDecisions?.some(({ score }) => score > sourceConfidenceBoundary) &&
      (await fresh(candidate))
    )
      discovery.confidentSourceSeen = true;
  }

  async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
    let next = 0;
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(stageWorkers, items.length) }, async () => {
        try {
          while (next < items.length && !stop && !input.signal.aborted) await work(items[next++]!);
        } catch (error) {
          stop = true;
          throw error;
        }
      }),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  try {
    try {
      await discover(["."]);
      let anchor: Anchor | undefined;
      for (const candidate of sortedCandidates()) {
        if (candidate.score <= relevanceBoundary || stop) break;
        const source = await unchanged(candidate);
        if (!source) continue;
        const size = Buffer.byteLength(source.source);
        const units = (
          await inspect(source, {
            signal: input.signal,
            maxParseBytes: Math.max(1, size),
            maxUnitBytes: Math.max(4, size),
          })
        ).units;
        const classes = [
          ...new Set(
            units
              .filter((unit) => unit.name.endsWith(".context"))
              .map((unit) => unit.name.split(".")[0]!),
          ),
        ];
        if (classes.length && Buffer.byteLength(JSON.stringify(classes)) < 4000) {
          anchor = { path: candidate.path, classes };
          anchors.set(anchor, candidate);
          break;
        }
      }
      if (anchor && !stop) {
        // Only one relationship reconsideration, anchored before new candidates are admitted.
        const items: NavigationItem[] = [];
        for (const item of pruned.values()) {
          if (stop) break;
          items.push(await withDirectoryContent(item));
        }
        const seeds = navigationAdmissions(
          await score(items, anchor),
          discovery.strongScoreSeen,
        ).admitted.map((decision) => decision.item.path);
        await discover(seeds, anchor);
      }
      const ordered = [...candidates.values()];
      // All admitted paths survive even if subsequent source inspection is unavailable.
      for (const candidate of ordered) {
        const prior = firstSelections.get(candidate.path);
        files.set(
          candidate.path,
          prior?.contentHash === candidate.contentHash
            ? {
                ...prior.selection.file,
                score: candidate.score,
              }
            : {
                ...candidate,
                roles: [],
                leads: [],
                selected: [],
                rendered: [],
                excerpts: [],
                sourceOmitted: false,
              },
        );
      }
      const select = async (evidence?: () => Promise<Evidence[] | undefined>) => {
        const selectCandidate = async (candidate: (typeof ordered)[number]) => {
          const source = await unchanged(candidate);
          if (!source) return;
          const prior = firstSelections.get(candidate.path);
          const selection =
            !evidence && prior?.contentHash === candidate.contentHash
              ? prior.selection
              : await selectSource(candidate, source, files.get(candidate.path), evidence);
          if (!selection) return;
          selection.file.score = candidate.score;
          files.set(candidate.path, selection.file);
          declarations.set(candidate.path, selection.declarations);
        };
        if (evidence) {
          for (const candidate of ordered) {
            if (stop || input.signal.aborted) break;
            await selectCandidate(candidate);
          }
        } else await parallel(ordered, selectCandidate);
      };
      const selectEvidence = async () => {
        await select();
        const evidence: Evidence[] = [];
        // Donors follow selection completion order; concurrent completion can affect request context.
        for (const path of declarations.keys()) {
          const candidate = candidates.get(path)!;
          if (stop || input.signal.aborted) break;
          if (!files.get(candidate.path)!.excerpts.length) continue;
          // Context donors obey the same current eligibility/hash check as target files.
          if (!(await fresh(candidate))) continue;
          evidence.push(
            ...files.get(candidate.path)!.excerpts.map((excerpt) => ({
              path: candidate.path,
              ...excerpt.range,
              source: excerpt.source,
            })),
          );
        }

        if (evidence.length && Buffer.byteLength(JSON.stringify(evidence)) <= 64_000 && !stop)
          await select(async () => {
            const current = new Set<string>();
            for (const path of new Set(evidence.map((entry) => entry.path))) {
              const candidate = candidates.get(path)!;
              if (await fresh(candidate)) current.add(path);
            }
            const currentEvidence = evidence.filter((entry) => current.has(entry.path));
            return currentEvidence.length ? currentEvidence : undefined;
          });
      };
      // File assessment reads only the discovery preview, so it runs alongside evidence selection.
      const assessments = new Map<string, { labels: string[]; priority: number }>();
      const assessFiles = () =>
        parallel(ordered, async (candidate) => {
          if (!(await fresh(candidate))) return;
          const preview = previews.get(candidate.path)!;
          try {
            const scores = await freshEvaluation(
              fileAssessmentRequest(input.query, candidate.path, preview),
              [candidate],
            );
            assessments.set(candidate.path, {
              labels: Object.keys(scores).filter(
                (role) => role !== "priority" && scores[role]! > 0.5,
              ),
              priority: scores.priority!,
            });
          } catch (error) {
            if (!(error instanceof EvaluationFailure && error.kind === "source-invalid"))
              issue(
                error instanceof EvaluationFailure ? error.kind : "provider",
                1,
                error instanceof EvaluationFailure ? error.message : undefined,
              );
          }
        });
      await Promise.all([selectEvidence(), assessFiles()]);
      await parallel(ordered, async (candidate) => {
        const file = files.get(candidate.path);
        if (!file || file.sourceOmitted) return;
        const snapshot = await unchanged(candidate);
        if (!snapshot) return;
        if (assessments.get(candidate.path)?.labels.includes("test")) {
          file.presentationExcerpts =
            file.selectedPresentationExcerpts ?? file.presentationExcerpts;
          file.presentationSelected = file.selected;
        }
        try {
          const context = await localCallContext(snapshot, file, input.signal);
          if (context && (await fresh(candidate)) && files.get(candidate.path) === file)
            Object.assign(file, context);
        } catch (error) {
          if (input.signal.aborted) throw error;
          // Optional structural context cannot discard already selected evidence.
          issue("local-call-context");
        }
      });
      // Selection replaces file records, so assessments attach afterward; invalidated files keep none.
      for (const [path, assessment] of assessments) {
        const file = files.get(path)!;
        if (!file.sourceOmitted) {
          file.roles = assessment.labels;
          file.priority = assessment.priority;
        }
      }
      const testInputs = [];
      for (const candidate of ordered) {
        const file = files.get(candidate.path)!;
        if (file.sourceOmitted || !file.roles.includes("test")) continue;
        const snapshot = await unchanged(candidate);
        if (snapshot) testInputs.push({ snapshot, file });
      }
      try {
        const changes = await selectTestBodies(
          input.query,
          testInputs,
          {
            get requests() {
              return evaluator.requests;
            },
            evaluate: (request) => {
              const state = request.state as { candidates: Record<string, { path: string }> };
              return freshEvaluation(
                request,
                [...new Set(Object.values(state.candidates).map((c) => c.path))].map(
                  (path) => candidates.get(path)!,
                ),
              );
            },
          },
          input.signal,
        );
        let current = true;
        for (const item of testInputs) {
          if (
            !(await fresh(candidates.get(item.snapshot.path)!)) ||
            files.get(item.snapshot.path) !== item.file
          )
            current = false;
        }
        if (current)
          for (const { file, ...presentation } of changes) Object.assign(file, presentation);
      } catch (error) {
        if (input.signal.aborted) throw input.signal.reason;
        issue(
          error instanceof EvaluationFailure ? error.kind : "test-body-selection",
          1,
          error instanceof EvaluationFailure ? error.message : undefined,
        );
      }
      if (issues.has("authentication") && !files.size)
        throw new EvaluationFailure("authentication");
    } catch (error) {
      if (
        !input.signal.aborted ||
        (error !== input.signal.reason && !(error instanceof Error && error.name === "AbortError"))
      )
        throw error;
      issue("cancelled");
    }
    // Cancellation can occur before the selection phase creates admitted-file records.
    for (const candidate of candidates.values())
      if (!files.has(candidate.path))
        files.set(candidate.path, {
          ...candidate,
          roles: [],
          leads: [],
          selected: [],
          rendered: [],
          excerpts: [],
          sourceOmitted: false,
        });
    const context = await repositoryContext(
      reader,
      sortedCandidates().map((candidate) => files.get(candidate.path)!),
    );
    // File assessment may outlive the bytes it classified, for every language.
    for (const candidate of candidates.values()) await fresh(candidate);
    return {
      root: reader.root,
      query: input.query,
      status: input.signal.aborted ? "interrupted" : issues.size ? "incomplete" : "complete",
      files: sortedCandidates().map((candidate) => files.get(candidate.path)!),
      repositoryContext: context,
      issues: [...issues].map(([kind, count]) => ({ kind, count })),
      warnings: evaluator.cacheIssues,
      providerFailure,
      counts: {
        requests: evaluator.requests,
        cacheHits: evaluator.cacheHits ?? 0,
        inspectedFiles: inspected.size,
      },
    };
  } finally {
    await reader.close();
  }
}
