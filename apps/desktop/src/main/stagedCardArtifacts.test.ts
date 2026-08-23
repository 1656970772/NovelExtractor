import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createInitialStagedCardProcessingState,
  createStagedCardArtifactStore,
  getNextPendingFieldBatch,
  recoverStagedCardMatchRejectionLimit,
  rejectStagedCardMatch,
  resumeFailedStagedCardCandidate,
  transitionStagedCardCandidate,
  type StagedCardArtifact
} from "./stagedCardArtifacts";

const artifactKey = {
  jobId: "job-1",
  windowId: "window-001",
  templateId: "template-characters"
};

function createArtifact(overrides: Partial<StagedCardArtifact> = {}): StagedCardArtifact {
  return {
    version: 1,
    flowVersion: "staged-card-v1",
    jobId: artifactKey.jobId,
    bookId: "book-1",
    windowId: artifactKey.windowId,
    windowHash: "window-hash",
    templateId: artifactKey.templateId,
    templateHash: "template-hash",
    rulesSemanticHash: "rules-hash",
    outputFileName: "人物卡.md",
    createdAt: "2026-08-08T00:00:00.000Z",
    cards: [
      {
        candidateId: "candidate-0001",
        ordinal: 0,
        cardName: "韩立",
        summary: "谨慎务实的修炼者。",
        cardMarkdown: "### 韩立\n\n- 性格：谨慎\n",
        evidence: [{ chapterTitle: "第 1 章", excerpt: "韩立谨慎行事。" }]
      }
    ],
    ...overrides
  };
}

describe("staged card artifacts", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-artifacts-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("derives card and state paths from stable identifiers inside the project root", () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    const normalPaths = store.getPaths({
      ...artifactKey,
      outputFileName: "人物卡.md"
    });
    const maliciousOutputNamePaths = store.getPaths({
      ...artifactKey,
      outputFileName: "../../outside.md"
    });

    expect(path.relative(tempRoot, normalPaths.cardsPath)).toBe(
      path.join("runs", "job-1", "intermediate", "window-001", "template-characters.cards.json")
    );
    expect(path.relative(tempRoot, normalPaths.statePath)).toBe(
      path.join("runs", "job-1", "intermediate", "window-001", "template-characters.state.json")
    );
    expect(maliciousOutputNamePaths).toEqual(normalPaths);
    expect(() =>
      store.getPaths({ ...artifactKey, jobId: "../outside", outputFileName: "人物卡.md" })
    ).toThrow(/unsafe/i);
  });

  it("serializes concurrent saves with a path lock and leaves the old artifact intact on a failed temp write", async () => {
    let activeWrites = 0;
    let maximumConcurrentWrites = 0;
    const store = createStagedCardArtifactStore({
      projectRoot: tempRoot,
      fileSystem: {
        async writeFile(filePath, content) {
          activeWrites += 1;
          maximumConcurrentWrites = Math.max(maximumConcurrentWrites, activeWrites);
          await new Promise((resolve) => setTimeout(resolve, 5));
          try {
            await fs.writeFile(filePath, content, "utf8");
          } finally {
            activeWrites -= 1;
          }
        }
      }
    });
    const first = createArtifact();

    await Promise.all([store.saveIntermediate(first), store.saveIntermediate(first)]);
    expect(maximumConcurrentWrites).toBe(1);
    expect((await store.loadIntermediate(artifactKey))?.createdAt).toBe(first.createdAt);

    const failingStore = createStagedCardArtifactStore({
      projectRoot: tempRoot,
      fileSystem: {
        async writeFile() {
          throw new Error("simulated disk full");
        }
      }
    });

    const unwrittenArtifact = createArtifact({
      jobId: "job-2",
      createdAt: "2026-08-08T00:01:00.000Z"
    });
    await expect(failingStore.saveIntermediate(unwrittenArtifact)).rejects.toThrow("simulated disk full");
    expect((await store.loadIntermediate(artifactKey))?.createdAt).toBe(first.createdAt);
    await expect(store.saveIntermediate(createArtifact({ createdAt: "2026-08-08T00:02:00.000Z" }))).rejects.toMatchObject({
      code: "STAGED_CARD_ARTIFACT_IMMUTABLE"
    });
  });

  it("fails with a typed error for a damaged intermediate file instead of overwriting it", async () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    const paths = store.getPaths(artifactKey);
    await fs.mkdir(path.dirname(paths.cardsPath), { recursive: true });
    await fs.writeFile(paths.cardsPath, "{ damaged", "utf8");

    await expect(store.loadIntermediate(artifactKey)).rejects.toMatchObject({
      code: "STAGED_CARD_ARTIFACT_CORRUPTED"
    });
    await expect(fs.readFile(paths.cardsPath, "utf8")).resolves.toBe("{ damaged");
  });

  it("uses the configured 300-character summary hard limit when no store override is provided", async () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    const accepted = createArtifact({
      cards: [{ ...createArtifact().cards[0]!, summary: "摘".repeat(250) }]
    });

    expect(
      createInitialStagedCardProcessingState(accepted, "2026-08-08T00:00:00.000Z").candidates
    ).toHaveLength(1);
    await expect(store.saveIntermediate(accepted)).resolves.toBeUndefined();
    await expect(store.loadIntermediate(artifactKey)).resolves.toMatchObject({
      cards: [{ summary: "摘".repeat(250) }]
    });

    const oversizedStore = createStagedCardArtifactStore({ projectRoot: tempRoot });
    await expect(
      oversizedStore.saveIntermediate(
        createArtifact({
          jobId: "job-oversized",
          cards: [{ ...createArtifact().cards[0]!, summary: "超".repeat(301) }]
        })
      )
    ).rejects.toMatchObject({ code: "STAGED_CARD_ARTIFACT_CORRUPTED" });
  });

  it("opts the staged V2 flow into a durable scope review before matching", async () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    let state = createInitialStagedCardProcessingState(createArtifact(), {
      initialCandidateStatus: "pending_scope_review"
    });

    expect(state.candidates[0]).toMatchObject({ status: "pending_scope_review" });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "scope_accepted",
      scopeReview: {
        reason: "候选主体符合人物模板。",
        templateHash: "template-hash",
        candidateHash: "candidate-hash",
        evidenceHash: "evidence-hash",
        reviewedAt: "2026-08-08T00:01:00.000Z"
      },
      updatedAt: "2026-08-08T00:01:00.000Z"
    });
    await store.saveState(state);

    const accepted = await store.loadState(artifactKey);
    expect(accepted?.candidates[0]).toMatchObject({
      status: "scope_accepted",
      scopeReview: {
        result: "accepted",
        reason: "候选主体符合人物模板。",
        templateHash: "template-hash",
        candidateHash: "candidate-hash",
        evidenceHash: "evidence-hash",
        reviewedAt: "2026-08-08T00:01:00.000Z"
      }
    });

    const readyToMatch = transitionStagedCardCandidate(accepted!, "candidate-0001", {
      status: "pending_match",
      updatedAt: "2026-08-08T00:02:00.000Z"
    });
    expect(readyToMatch.candidates[0]).toMatchObject({
      status: "pending_match",
      scopeReview: { result: "accepted", candidateHash: "candidate-hash" }
    });
  });

  it("keeps rejected and uncertain scope decisions terminal and auditable", () => {
    const initial = createInitialStagedCardProcessingState(createArtifact(), {
      initialCandidateStatus: "pending_scope_review"
    });
    const reviewInput = {
      reason: "候选不属于人物模板。",
      templateHash: "template-hash",
      candidateHash: "candidate-hash",
      evidenceHash: "evidence-hash",
      reviewedAt: "2026-08-08T00:01:00.000Z"
    };
    const rejected = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "rejected_out_of_scope",
      scopeReview: { ...reviewInput, suggestedTemplateId: "template-items" }
    });
    const uncertain = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "scope_uncertain",
      scopeReview: { ...reviewInput, reason: "模板边界不足以确定归属。" }
    });

    expect(rejected.candidates[0]).toMatchObject({
      status: "rejected_out_of_scope",
      scopeReview: {
        result: "rejected_out_of_scope",
        suggestedTemplateId: "template-items"
      }
    });
    expect(uncertain.candidates[0]).toMatchObject({
      status: "scope_uncertain",
      scopeReview: { result: "uncertain" }
    });
    expect(() =>
      transitionStagedCardCandidate(rejected, "candidate-0001", { status: "pending_match" })
    ).toThrow(/transition/i);
    expect(() =>
      transitionStagedCardCandidate(uncertain, "candidate-0001", { status: "pending_match" })
    ).toThrow(/transition/i);
  });

  it("resumes an interrupted scope review without advancing to matching", () => {
    const initial = createInitialStagedCardProcessingState(createArtifact(), {
      initialCandidateStatus: "pending_scope_review"
    });
    const failed = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "failed",
      failure: {
        code: "SCOPE_REVIEW_INTERRUPTED",
        message: "scope review request was interrupted"
      }
    });

    expect(failed.candidates[0]).toMatchObject({
      status: "failed",
      resumeStatus: "pending_scope_review"
    });
    expect(resumeFailedStagedCardCandidate(failed, "candidate-0001").candidates[0]).toMatchObject({
      status: "pending_scope_review"
    });
  });

  it("keeps legacy V1 candidates pending match without requiring a scope record", async () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    const legacyState = createInitialStagedCardProcessingState(
      createArtifact(),
      "2026-08-08T00:00:00.000Z"
    );

    expect(legacyState.candidates[0]).toEqual({
      candidateId: "candidate-0001",
      ordinal: 0,
      status: "pending_match"
    });
    await store.saveState(legacyState);
    await expect(store.loadState(artifactKey)).resolves.toEqual(legacyState);
    expect(() =>
      transitionStagedCardCandidate(legacyState, "candidate-0001", {
        status: "matched_new",
        matchedCardIds: []
      })
    ).not.toThrow();
  });

  it("rejects incomplete scope-review identities before they can be saved", () => {
    const state = createInitialStagedCardProcessingState(createArtifact(), {
      initialCandidateStatus: "pending_scope_review"
    });

    expect(() =>
      transitionStagedCardCandidate(state, "candidate-0001", {
        status: "scope_accepted",
        scopeReview: {
          reason: "候选符合模板。",
          templateHash: "template-hash",
          candidateHash: "",
          evidenceHash: "evidence-hash"
        }
      })
    ).toThrow(/scope review/i);
  });

  it("atomically repairs a legacy report suffix without changing candidate identity or saved state", async () => {
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    const paths = store.getPaths(artifactKey);
    const artifact = createArtifact();
    const legacyArtifact = {
      ...artifact,
      cards: [
        {
          ...artifact.cards[0]!,
          cardMarkdown:
            "### 韩立\n\n- 性格：谨慎\n\n# 《作品名》人物报告\n\n## 人物卡片\n\n错误后缀。\n"
        }
      ]
    };
    const state = createInitialStagedCardProcessingState(artifact, "2026-08-08T00:00:00.000Z");
    await fs.mkdir(path.dirname(paths.cardsPath), { recursive: true });
    await fs.writeFile(paths.cardsPath, `${JSON.stringify(legacyArtifact, null, 2)}\n`, "utf8");
    await store.saveState(state);

    const repaired = await store.loadIntermediate(artifactKey);

    const expectedRepaired = {
      ...artifact,
      cards: [{ ...artifact.cards[0]!, cardMarkdown: artifact.cards[0]!.cardMarkdown.trim() }]
    };
    expect(repaired).toEqual(expectedRepaired);
    expect(repaired?.cards[0]).toMatchObject({ candidateId: "candidate-0001", ordinal: 0 });
    expect(await store.loadState(artifactKey)).toEqual(state);
    const persisted = JSON.parse(await fs.readFile(paths.cardsPath, "utf8")) as StagedCardArtifact;
    expect(persisted).toEqual(expectedRepaired);
  });

  it("persists ordered candidate progress, freezes matching and batch plans, and resumes at the first uncompleted batch", async () => {
    const artifact = createArtifact();
    const store = createStagedCardArtifactStore({ projectRoot: tempRoot });
    let state = createInitialStagedCardProcessingState(artifact, "2026-08-08T00:00:00.000Z");

    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "matched_existing",
      matchedCardIds: ["character:0007", "character:0042"]
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "merge_pending",
      mergeMode: "field_batch"
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "batching_fields",
      fieldManifest: [
        {
          fieldId: "character:0007:identity",
          fieldName: "身份",
          source: "existing",
          charCount: 11,
          fieldHash: "identity-hash"
        },
        {
          fieldId: "character:0042:events",
          fieldName: "事件",
          source: "existing",
          charCount: 12,
          fieldHash: "events-hash"
        }
      ],
      fieldBatchPlan: [
        {
          batchId: "batch-0001",
          ordinal: 0,
          allowedFieldIds: ["character:0007:identity"]
        },
        {
          batchId: "batch-0002",
          ordinal: 1,
          allowedFieldIds: ["character:0042:events"]
        }
      ]
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "merging_field_batch",
      batchId: "batch-0001",
      changedFieldIds: ["character:0007:identity"],
      cardChangeSummaries: [
        {
          targetCardId: "character:0007",
          summary: "补充身份信息。"
        }
      ],
      resultingReportHash: "report-hash-after-1"
    });

    await store.saveState(state);
    const reloaded = await store.loadState(artifactKey);
    expect(reloaded).toEqual(state);
    expect(getNextPendingFieldBatch(reloaded!, "candidate-0001")?.batchId).toBe("batch-0002");
    expect(() =>
      transitionStagedCardCandidate(reloaded!, "candidate-0001", {
        status: "merge_pending",
        mergeMode: "field_batch",
        matchedCardIds: ["character:0007"]
      })
    ).toThrow(/matching/i);
    expect(() =>
      transitionStagedCardCandidate(reloaded!, "candidate-0001", {
        status: "merged"
      })
    ).toThrow(/transition/i);
  });

  it("persists rejected targets for rematching and refuses a lossy reset after a field write", () => {
    const initial = createInitialStagedCardProcessingState(createArtifact());
    let whole = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "matched_existing",
      matchedCardIds: ["card-wrong", "card-still-possible"],
      createCandidateCard: false,
      retrievalPolicyHash: "retrieval-policy-a",
      matchIndexSource: "retrieved_pool"
    });
    whole = transitionStagedCardCandidate(whole, "candidate-0001", {
      status: "merge_pending",
      mergeMode: "whole_card"
    });
    whole = transitionStagedCardCandidate(whole, "candidate-0001", {
      status: "merging_whole_card"
    });

    const rematching = rejectStagedCardMatch(whole, "candidate-0001", ["card-wrong"]);

    expect(rematching.candidates[0]).toMatchObject({
      status: "pending_match",
      rejectedCardIds: ["card-wrong"]
    });
    expect(rematching.candidates[0]).not.toHaveProperty("matchedCardIds");
    expect(rematching.candidates[0]).not.toHaveProperty("createCandidateCard");
    expect(rematching.candidates[0]).not.toHaveProperty("retrievalPolicyHash");
    expect(rematching.candidates[0]).not.toHaveProperty("matchIndexSource");
    expect(rematching.candidates[0]).not.toHaveProperty("mergeMode");

    expect(() =>
      transitionStagedCardCandidate(initial, "candidate-0001", {
        status: "matched_existing",
        matchedCardIds: ["card-wrong"],
        retrievalPolicyHash: "missing-source"
      })
    ).toThrow(/retrieval identity/i);

    let field = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "matched_existing",
      matchedCardIds: ["card-wrong"]
    });
    field = transitionStagedCardCandidate(field, "candidate-0001", {
      status: "merge_pending",
      mergeMode: "field_batch"
    });
    field = transitionStagedCardCandidate(field, "candidate-0001", {
      status: "batching_fields",
      fieldManifest: [{
        fieldId: "card-wrong:identity",
        fieldName: "身份",
        source: "existing",
        charCount: 10,
        fieldHash: "field-hash"
      }],
      fieldBatchPlan: [{
        batchId: "batch-0001",
        ordinal: 0,
        allowedFieldIds: ["card-wrong:identity"]
      }]
    });
    field = transitionStagedCardCandidate(field, "candidate-0001", {
      status: "merging_field_batch",
      batchId: "batch-0001",
      changedFieldIds: ["card-wrong:identity"],
      cardChangeSummaries: [{ targetCardId: "card-wrong", summary: "已经写入。" }],
      resultingReportHash: "changed-report-hash"
    });

    expect(() => rejectStagedCardMatch(field, "candidate-0001", ["card-wrong"]))
      .toThrow(/cannot be rejected after a field batch changed/i);
  });

  it("recovers a rejection-limit checkpoint once and rejects written checkpoints", () => {
    const initial = createInitialStagedCardProcessingState(createArtifact());
    let state = transitionStagedCardCandidate(initial, "candidate-0001", {
      status: "matched_existing",
      matchedCardIds: ["card-exact"],
      createCandidateCard: false
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "merge_pending",
      mergeMode: "whole_card"
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "merging_whole_card"
    });
    state = transitionStagedCardCandidate(state, "candidate-0001", {
      status: "failed",
      failure: {
        code: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED",
        message: "limit",
        occurredAt: "2026-08-08T00:00:00.000Z"
      }
    });

    const recovered = recoverStagedCardMatchRejectionLimit(
      state,
      "candidate-0001",
      ["card-exact"]
    );
    expect(recovered.candidates[0]).toMatchObject({
      status: "pending_match",
      matchRejectionCount: 0,
      matchRejectionLimitRecoveryCount: 1,
      rejectedCardIds: []
    });

    const failedAgain = transitionStagedCardCandidate(
      transitionStagedCardCandidate(
        transitionStagedCardCandidate(recovered, "candidate-0001", {
          status: "matched_existing",
          matchedCardIds: ["card-exact"],
          createCandidateCard: false
        }),
        "candidate-0001",
        { status: "merge_pending", mergeMode: "whole_card" }
      ),
      "candidate-0001",
      { status: "merging_whole_card" }
    );
    const terminal = transitionStagedCardCandidate(failedAgain, "candidate-0001", {
      status: "failed",
      failure: { code: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED", message: "limit again" }
    });
    expect(() =>
      recoverStagedCardMatchRejectionLimit(terminal, "candidate-0001", ["card-exact"])
    ).toThrow(/only be recovered once/i);

    const written = structuredClone(state);
    written.candidates[0]!.resultingReportHash = "written-report-hash";
    expect(() =>
      recoverStagedCardMatchRejectionLimit(written, "candidate-0001", ["card-exact"])
    ).toThrow(/after a report write/i);
  });
});
