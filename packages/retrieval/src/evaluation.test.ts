import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyWeakLabelAuditDecisions,
  evaluateHistoricalWeakLabelsFromProject,
  loadHistoricalWeakLabels,
  loadWeakLabelAuditDecisionFile,
  WEAK_LABEL_AUDIT_CONTRACT_VERSION,
  type HistoricalWeakLabelLoadResult
} from "./evaluation";

describe("historical weak-label evaluation", () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "retrieval-evaluation-"));
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  async function writeJson(relativePath: string, value: unknown): Promise<void> {
    const filePath = path.join(projectRoot, ...relativePath.split("/"));
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(value), "utf8");
  }

  it("loads paired state/cards/index artifacts and subtracts formally rejected targets", async () => {
    await writeJson("metadata/card-index/book-1/report-a.index.json", {
      bookId: "book-1",
      templateId: "template-1",
      outputFileName: "private-report-name.md",
      reportIdentity: "report-a",
      cards: [{ cardId: "card-a" }, { cardId: "card-b" }]
    });
    const metadata = {
      jobId: "job-1",
      bookId: "book-1",
      windowId: "window-1",
      templateId: "template-1",
      outputFileName: "private-report-name.md"
    };
    await writeJson("runs/job-1/intermediate/window-1/template-1.cards.json", {
      ...metadata,
      cards: [
        { candidateId: "candidate-1", cardMarkdown: "secret body" },
        { candidateId: "candidate-2", summary: "secret summary" }
      ]
    });
    await writeJson("runs/job-1/intermediate/window-1/template-1.state.json", {
      ...metadata,
      candidates: [
        {
          candidateId: "candidate-1",
          status: "merged",
          matchedCardIds: ["card-a", "card-b"],
          rejectedCardIds: ["card-b"]
        },
        {
          candidateId: "candidate-2",
          status: "written_new",
          matchedCardIds: []
        },
        {
          candidateId: "candidate-pending",
          status: "pending_match",
          matchedCardIds: ["card-a"]
        }
      ]
    });

    const loaded = await loadHistoricalWeakLabels({ projectRoot, bookId: "book-1", jobId: "job-1" });
    expect(loaded.labels).toHaveLength(2);
    expect(loaded.labels[0]).toMatchObject({
      sampleId: "job-1/window-1/template-1/candidate-1",
      reportIdentity: "report-a",
      targetCardIds: ["card-a"],
      rejectedCardIds: ["card-b"],
      unknownTargetCardIds: []
    });

    const evaluation = await evaluateHistoricalWeakLabelsFromProject({ projectRoot });
    expect(evaluation.overall).toMatchObject({
      candidateCount: 2,
      zeroTargetCandidateCount: 1,
      singleTargetCandidateCount: 1,
      multiTargetCandidateCount: 0,
      targetReferenceCount: 1,
      rejectedReferenceCount: 1,
      unknownTargetReferenceCount: 0
    });
    expect(Object.keys(evaluation.byReport)).toEqual(["report-a"]);
    expect(Object.keys(evaluation.byTargetCount)).toEqual(["0", "1"]);
    const serialized = JSON.stringify(evaluation);
    expect(serialized).not.toContain("secret body");
    expect(serialized).not.toContain("secret summary");
    expect(serialized).not.toContain("private-report-name.md");
    expect(serialized).not.toContain(projectRoot);
  });

  it("marks targets missing from the current card index without copying card content", async () => {
    await writeJson("metadata/card-index/book-2/report-b.index.json", {
      bookId: "book-2",
      templateId: "template-2",
      outputFileName: "report.md",
      reportIdentity: "report-b",
      cards: []
    });
    const metadata = {
      jobId: "job-2",
      bookId: "book-2",
      windowId: "window-2",
      templateId: "template-2",
      outputFileName: "report.md"
    };
    await writeJson("runs/job-2/intermediate/window-2/template-2.cards.json", {
      ...metadata,
      cards: [{ candidateId: "candidate-1" }]
    });
    await writeJson("runs/job-2/intermediate/window-2/template-2.state.json", {
      ...metadata,
      candidates: [{
        candidateId: "candidate-1",
        status: "merged",
        matchedCardIds: ["deleted-card"]
      }]
    });

    const evaluation = await evaluateHistoricalWeakLabelsFromProject({ projectRoot });
    expect(evaluation.overall.unknownTargetReferenceCount).toBe(1);
    expect(evaluation.overall.cardIndexIntegrity.targetRecall).toBe(0);
    expect(evaluation.samples[0]?.unknownTargetCardIds).toEqual(["deleted-card"]);
  });

  it("rejects path-like book and job filters", async () => {
    await expect(loadHistoricalWeakLabels({ projectRoot, bookId: "../book" })).rejects.toMatchObject({
      code: "HISTORICAL_EVALUATION_INVALID_ARGUMENT"
    });
    await expect(loadHistoricalWeakLabels({ projectRoot, jobId: "job/1" })).rejects.toMatchObject({
      code: "HISTORICAL_EVALUATION_INVALID_ARGUMENT"
    });
  });

  it("applies only an evidence-backed reject to the exact sample-target pair", () => {
    const loaded: HistoricalWeakLabelLoadResult = {
      labels: [
        {
          sampleId: "job-1/window-1/template-1/candidate-0001",
          jobId: "job-1",
          bookId: "book-1",
          windowId: "window-1",
          templateId: "template-1",
          reportIdentity: "report-1",
          candidateId: "candidate-0001",
          targetCardIds: ["card-a", "card-b"],
          rejectedCardIds: ["runtime-rejected"],
          unknownTargetCardIds: ["card-b"]
        },
        {
          sampleId: "job-1/window-2/template-1/candidate-0001",
          jobId: "job-1",
          bookId: "book-1",
          windowId: "window-2",
          templateId: "template-1",
          reportIdentity: "report-1",
          candidateId: "candidate-0001",
          targetCardIds: ["card-b"],
          rejectedCardIds: [],
          unknownTargetCardIds: ["card-b"]
        }
      ],
      sourceCounts: { stateFiles: 2, cardsFiles: 2, cardIndexFiles: 1 },
      skippedArtifactIds: []
    };
    const result = applyWeakLabelAuditDecisions(loaded, {
      contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
      decisions: [{
        decision: "reject",
        sampleId: "job-1/window-1/template-1/candidate-0001",
        candidateId: "candidate-0001",
        targetCardId: "card-b",
        reason: "人工核验不支持该对应关系",
        evidence: "证据定位 reference-17"
      }]
    });

    expect(result.loaded.labels[0]?.targetCardIds).toEqual(["card-a"]);
    expect(result.loaded.labels[0]?.unknownTargetCardIds).toEqual([]);
    expect(result.loaded.labels[0]?.rejectedCardIds).toEqual(["runtime-rejected"]);
    expect(result.loaded.labels[1]?.targetCardIds).toEqual(["card-b"]);
    expect(loaded.labels[0]?.targetCardIds).toEqual(["card-a", "card-b"]);
    expect(result.audit).toMatchObject({
      decisionCount: 1,
      appliedDecisionCount: 1,
      unappliedDecisionCount: 0,
      removedTargetReferenceCount: 1,
      decisions: [{
        sampleId: "job-1/window-1/template-1/candidate-0001",
        candidateId: "candidate-0001",
        targetCardId: "card-b",
        outcome: "applied"
      }]
    });
    expect(JSON.stringify(result.audit)).not.toContain("人工核验");
    expect(JSON.stringify(result.audit)).not.toContain("reference-17");
  });

  it("keeps targets when the sample, candidate or target identity is not an exact match", () => {
    const loaded: HistoricalWeakLabelLoadResult = {
      labels: [{
        sampleId: "job/window/template/candidate-0001",
        jobId: "job",
        bookId: "book",
        windowId: "window",
        templateId: "template",
        reportIdentity: "report",
        candidateId: "candidate-0001",
        targetCardIds: ["card-a"],
        rejectedCardIds: [],
        unknownTargetCardIds: []
      }],
      sourceCounts: { stateFiles: 1, cardsFiles: 1, cardIndexFiles: 1 },
      skippedArtifactIds: []
    };
    const result = applyWeakLabelAuditDecisions(loaded, {
      contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
      decisions: [
        {
          decision: "reject",
          sampleId: "absent/sample",
          candidateId: "candidate-0001",
          targetCardId: "card-a",
          reason: "reviewed",
          evidence: "evidence-1"
        },
        {
          decision: "reject",
          sampleId: "job/window/template/candidate-0001",
          candidateId: "candidate-wrong",
          targetCardId: "card-a",
          reason: "reviewed",
          evidence: "evidence-2"
        },
        {
          decision: "reject",
          sampleId: "job/window/template/candidate-0001",
          candidateId: "candidate-0001",
          targetCardId: "card-absent",
          reason: "reviewed",
          evidence: "evidence-3"
        }
      ]
    });

    expect(result.loaded.labels[0]?.targetCardIds).toEqual(["card-a"]);
    expect(result.audit.appliedDecisionCount).toBe(0);
    expect(result.audit.decisions.map(({ outcome }) => outcome).sort()).toEqual([
      "candidate_mismatch",
      "sample_not_found",
      "target_not_found"
    ]);
  });

  it("requires explicit reject, reason and evidence and integrates a read-only decision file", async () => {
    const invalidPath = path.join(projectRoot, "invalid-audit.json");
    await fs.writeFile(invalidPath, JSON.stringify({
      contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
      decisions: [{
        decision: "reject",
        sampleId: "sample",
        candidateId: "candidate",
        targetCardId: "card",
        reason: "reviewed",
        evidence: ""
      }]
    }), "utf8");
    await expect(loadWeakLabelAuditDecisionFile(invalidPath)).rejects.toMatchObject({
      code: "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      artifactId: "weak-label-audit-decisions"
    });

    const metadata = {
      jobId: "job-audit",
      bookId: "book-audit",
      windowId: "window-audit",
      templateId: "template-audit",
      outputFileName: "report.md"
    };
    await writeJson("metadata/card-index/book-audit/report.index.json", {
      bookId: "book-audit",
      templateId: "template-audit",
      outputFileName: "report.md",
      reportIdentity: "report-audit",
      cards: [{ cardId: "card-a" }]
    });
    await writeJson("runs/job-audit/intermediate/window-audit/template-audit.cards.json", {
      ...metadata,
      cards: [{ candidateId: "candidate-0001" }]
    });
    await writeJson("runs/job-audit/intermediate/window-audit/template-audit.state.json", {
      ...metadata,
      candidates: [{
        candidateId: "candidate-0001",
        status: "merged",
        matchedCardIds: ["card-a"]
      }]
    });
    const auditPath = path.join(projectRoot, "audit-decisions.json");
    await fs.writeFile(auditPath, JSON.stringify({
      contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
      decisions: [{
        decision: "reject",
        sampleId: "job-audit/window-audit/template-audit/candidate-0001",
        candidateId: "candidate-0001",
        targetCardId: "card-a",
        reason: "manual review",
        evidence: "source pointer"
      }]
    }), "utf8");

    const evaluation = await evaluateHistoricalWeakLabelsFromProject({
      projectRoot,
      auditDecisionFilePath: auditPath
    });
    expect(evaluation.overall).toMatchObject({
      targetReferenceCount: 0,
      rejectedReferenceCount: 0
    });
    expect(evaluation.samples[0]?.targetCardIds).toEqual([]);
    expect(evaluation.audit).toMatchObject({
      appliedDecisionCount: 1,
      removedTargetReferenceCount: 1
    });
    const onDiskState = JSON.parse(await fs.readFile(
      path.join(projectRoot, "runs/job-audit/intermediate/window-audit/template-audit.state.json"),
      "utf8"
    )) as { candidates: Array<{ matchedCardIds: string[] }> };
    expect(onDiskState.candidates[0]?.matchedCardIds).toEqual(["card-a"]);
  });
});
