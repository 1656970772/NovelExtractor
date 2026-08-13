import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCardRetrievalTrace,
  loadCardRetrievalTrace,
  saveCardRetrievalTrace,
  withPendingWeakLabelObservation,
  withRejectedWeakLabelObservation,
  withWeakLabelObservation
} from "./reportCardRetrievalTrace";

describe("report-card retrieval trace", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-retrieval-trace-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("writes a body-free trace atomically and records shadow misses by ID", async () => {
    const trace = createCardRetrievalTrace({
      candidateId: "candidate-1",
      reportIdentity: "report-1",
      requestedMode: "shadow",
      effectiveSource: "full_index",
      policyHash: "policy-hash",
      queryHash: "query-hash",
      poolHash: "pool-hash",
      excludedCardIds: [],
      channelResults: [{ channel: "mention", cardIds: ["card-a"], ranks: [1] }],
      effectiveInputCardIds: ["card-a", "card-b", "card-c"],
      selectedCardIds: ["card-a"],
      baselineSelectedCardIds: ["card-a"],
      expansionSelectedCardIds: ["card-c"],
      retainedReasons: { "card-a": ["mention"] },
      fullIndexCount: 3,
      selectedCount: 1,
      fullIndexChars: 300,
      selectedChars: 100,
      createdAt: "2026-08-12T00:00:00.000Z"
    });
    const pending = withPendingWeakLabelObservation(trace);
    expect(pending.weakLabelStatus).toBe("pending");
    expect(pending.weakLabelMissedCardIds).toBeUndefined();
    const observed = withWeakLabelObservation(trace, ["card-a", "card-b"]);
    expect(observed.weakLabelStatus).toBe("accepted");
    expect(observed.weakLabelCardIds).toEqual(["card-a", "card-b"]);
    expect(observed.weakLabelMissedCardIds).toEqual(["card-b"]);
    expect(observed.baselineSelectedCardIds).toEqual(["card-a"]);
    expect(observed.expansionSelectedCardIds).toEqual(["card-c"]);
    expect(observed.traceId).not.toBe(trace.traceId);
    const rejected = withRejectedWeakLabelObservation(trace, ["card-b"]);
    expect(rejected.weakLabelStatus).toBe("rejected");
    expect(rejected.weakLabelRejectedCardIds).toEqual(["card-b"]);
    expect(rejected.weakLabelMissedCardIds).toBeUndefined();

    const fallbackObserved = withWeakLabelObservation(
      { ...trace, fallbackReason: "retrieval_unavailable" },
      ["card-b"]
    );
    expect(fallbackObserved.weakLabelStatus).toBe("accepted");
    expect(fallbackObserved.weakLabelCardIds).toEqual(["card-b"]);
    expect(fallbackObserved.weakLabelMissedCardIds).toBeUndefined();

    const relativePath = "runs/job-1/retrieval/window-1/template-1/candidate-1.json";
    await saveCardRetrievalTrace({ projectRoot: tempRoot, traceRelativePath: relativePath, trace: observed });
    const saved = JSON.parse(await fs.readFile(path.join(tempRoot, ...relativePath.split("/")), "utf8")) as {
      weakLabelMissedCardIds: string[];
    };
    expect(saved.weakLabelMissedCardIds).toEqual(["card-b"]);
    expect(await fs.readdir(path.dirname(path.join(tempRoot, ...relativePath.split("/"))))).toEqual([
      "candidate-1.json"
    ]);
    await saveCardRetrievalTrace({ projectRoot: tempRoot, traceRelativePath: relativePath, trace: pending });
    await expect(
      loadCardRetrievalTrace({ projectRoot: tempRoot, traceRelativePath: relativePath })
    ).resolves.toMatchObject({ traceId: pending.traceId, weakLabelStatus: "pending" });
  });

  it("rejects paths escaping the project root", async () => {
    const trace = createCardRetrievalTrace({
      candidateId: "candidate-1",
      reportIdentity: "report-1",
      requestedMode: "full_index",
      effectiveSource: "full_index",
      policyHash: "policy-hash",
      queryHash: "query-hash",
      poolHash: "pool-hash",
      excludedCardIds: [],
      channelResults: [],
      effectiveInputCardIds: [],
      selectedCardIds: [],
      retainedReasons: {},
      fullIndexCount: 0,
      selectedCount: 0,
      fullIndexChars: 2,
      selectedChars: 2,
      createdAt: "2026-08-12T00:00:00.000Z"
    });
    await expect(
      saveCardRetrievalTrace({ projectRoot: tempRoot, traceRelativePath: "../outside.json", trace })
    ).rejects.toThrow("safe project-relative path");
  });
});
