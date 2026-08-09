import { describe, expect, it, vi } from "vitest";
import {
  createInitialStagedCardProcessingState,
  transitionStagedCardCandidate,
  type StagedCardArtifact
} from "./stagedCardArtifacts";
import type { StagedContextManifest } from "./stagedCardPrompts";
import {
  applyStagedSensitiveWindowRecovery,
  createStagedSensitiveInputError,
  resolveStagedSensitiveFailure,
  StagedSensitiveCandidateSkipError,
  StagedSensitiveInputBlockedError,
  StagedSensitiveWindowRecoveryRequiredError,
  type StagedSensitiveInputPolicy
} from "./stagedSensitiveRecovery";

function manifest(
  overrides: Partial<StagedContextManifest> = {}
): StagedContextManifest {
  return {
    stage: "extract",
    windowId: "window-0001",
    templateId: "template-characters",
    includedArtifacts: [],
    containsRawNovelText: true,
    enabledTools: [],
    inputChars: 100,
    estimatedOutputChars: 20,
    interactionChars: 120,
    ...overrides
  };
}

const sensitiveError = new Error("provider rejected sensitive input");
const isSensitiveFailure = (error: unknown) => error === sensitiveError;

function artifact(): StagedCardArtifact {
  return {
    version: 1,
    flowVersion: "staged-card-v1",
    jobId: "job-1",
    bookId: "book-1",
    windowId: "window-0001",
    windowHash: "window-hash",
    templateId: "template-characters",
    templateHash: "template-hash",
    rulesSemanticHash: "rules-hash",
    outputFileName: "[报告]角色卡.md",
    createdAt: "2026-08-09T00:00:00.000Z",
    cards: [{
      candidateId: "candidate-0001",
      ordinal: 0,
      cardName: "韩立",
      summary: "谨慎的修炼者。",
      cardMarkdown: "### 韩立\n\n- 身份：修炼者\n",
      evidence: [{ chapterTitle: "第1章", excerpt: "韩立谨慎行事。" }]
    }]
  };
}

describe("staged sensitive-input recovery", () => {
  it("routes a raw extract rejection through the supplied window recovery callback", async () => {
    const resolution = resolveStagedSensitiveFailure({
      error: sensitiveError,
      manifest: manifest(),
      isSensitiveFailure
    });
    const recoverWindow = vi.fn(async () => ({
      skippedChapterIdentifiers: ["152"],
      windowText: "filtered safe chapters"
    }));

    expect(resolution).toMatchObject({
      kind: "sensitive",
      action: "recover_window",
      context: {
        stage: "extract",
        containsRawNovelText: true,
        scope: "raw_window",
        disposition: "recover_window",
        attempt: 1,
        maxAttempts: 1
      }
    });
    expect(createStagedSensitiveInputError(
      resolution as Extract<typeof resolution, { kind: "sensitive" }>,
      sensitiveError
    )).toBeInstanceOf(StagedSensitiveWindowRecoveryRequiredError);
    await expect(applyStagedSensitiveWindowRecovery({ resolution, recoverWindow })).resolves.toEqual({
      kind: "recovered_window",
      recovery: {
        skippedChapterIdentifiers: ["152"],
        windowText: "filtered safe chapters"
      }
    });
    expect(recoverWindow).toHaveBeenCalledOnce();
  });

  it.each([
    { stage: "match" as const, mergeMode: undefined },
    { stage: "merge" as const, mergeMode: "whole_card" as const },
    { stage: "index" as const, mergeMode: "field_batch" as const }
  ])("skips a scoped candidate for a derived $stage rejection", ({ stage, mergeMode }) => {
    const resolution = resolveStagedSensitiveFailure({
      error: sensitiveError,
      manifest: manifest({
        stage,
        containsRawNovelText: false,
        candidateId: "candidate-0007",
        ...(mergeMode === undefined ? {} : { mergeMode }),
        batchId: "batch-0003"
      }),
      isSensitiveFailure
    });

    expect(resolution).toMatchObject({
      kind: "sensitive",
      action: "skip_candidate",
      context: {
        stage,
        candidateId: "candidate-0007",
        ...(mergeMode === undefined ? {} : { mergeMode }),
        batchId: "batch-0003",
        containsRawNovelText: false,
        scope: "candidate_artifact",
        disposition: "skip_candidate"
      }
    });
    expect(createStagedSensitiveInputError(
      resolution as Extract<typeof resolution, { kind: "sensitive" }>
    )).toBeInstanceOf(StagedSensitiveCandidateSkipError);
  });

  it("blocks an unscoped index rejection without probing novel chapters", async () => {
    const resolution = resolveStagedSensitiveFailure({
      error: sensitiveError,
      manifest: manifest({
        stage: "index",
        containsRawNovelText: false,
        candidateId: undefined
      }),
      isSensitiveFailure
    });
    const recoverWindow = vi.fn(async () => ({ windowText: "must not run" }));

    expect(resolution).toMatchObject({
      kind: "sensitive",
      action: "block",
      context: {
        stage: "index",
        scope: "unscoped_artifact",
        disposition: "block"
      }
    });
    await expect(applyStagedSensitiveWindowRecovery({ resolution, recoverWindow }))
      .rejects.toMatchObject({
        code: "STAGED_SENSITIVE_INPUT_BLOCKED",
        retryable: false
      });
    expect(recoverWindow).not.toHaveBeenCalled();
  });

  it("blocks after the configured raw-window recovery attempt limit", () => {
    const policy: StagedSensitiveInputPolicy = {
      scopes: {
        raw_window: { disposition: "recover_window", maxAttempts: 2 },
        candidate_artifact: { disposition: "skip_candidate", maxAttempts: 1 },
        unscoped_artifact: { disposition: "block", maxAttempts: 1 }
      }
    };
    const resolution = resolveStagedSensitiveFailure({
      error: sensitiveError,
      manifest: manifest(),
      isSensitiveFailure,
      attempt: 3,
      policy
    });
    const error = createStagedSensitiveInputError(
      resolution as Extract<typeof resolution, { kind: "sensitive" }>
    );

    expect(error).toBeInstanceOf(StagedSensitiveInputBlockedError);
    expect(error).toMatchObject({
      code: "STAGED_SENSITIVE_RECOVERY_EXHAUSTED",
      retryable: false,
      context: {
        attempt: 3,
        maxAttempts: 2,
        disposition: "block"
      }
    });
  });

  it("persists a candidate-level sensitive skip as a terminal auditable state", () => {
    const state = createInitialStagedCardProcessingState(
      artifact(),
      "2026-08-09T00:00:00.000Z"
    );
    const skipped = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "skipped_sensitive",
      failure: {
        code: "STAGED_SENSITIVE_CANDIDATE_SKIPPED",
        message: "merge request was rejected",
        details: {
          stage: "merge",
          candidateId: "candidate-0001",
          mergeMode: "whole_card",
          disposition: "skip_candidate"
        }
      },
      updatedAt: "2026-08-09T00:01:00.000Z"
    });

    expect(skipped.candidates[0]).toMatchObject({
      status: "skipped_sensitive",
      failure: {
        code: "STAGED_SENSITIVE_CANDIDATE_SKIPPED",
        occurredAt: "2026-08-09T00:01:00.000Z",
        details: {
          stage: "merge",
          candidateId: "candidate-0001",
          mergeMode: "whole_card",
          disposition: "skip_candidate"
        }
      }
    });
    expect(() => transitionStagedCardCandidate(skipped, "candidate-0001", {
      status: "failed",
      failure: { code: "SHOULD_NOT_RESUME", message: "terminal skip must stay terminal" }
    })).toThrow(/invalid staged-card state transition/i);
  });
});
