import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createInitialStagedCardProcessingState,
  createStagedCardArtifactStore,
  getNextPendingFieldBatch,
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
});
