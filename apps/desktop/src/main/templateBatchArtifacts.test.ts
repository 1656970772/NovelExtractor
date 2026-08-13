import { describe, expect, it } from "vitest";
import {
  toReportCardIndexIdentity,
  toReportCardIndexRelativePath,
  toReportCardRetrievalManifestRelativePath,
  toStagedCardIntermediateRelativePath,
  toStagedCardRetrievalTraceRelativePath,
  toStagedCardStateRelativePath,
  toTemplateBatchCoverageRelativePath,
  toTemplateBatchLogSegments,
  toTemplateBatchTaskInfo
} from "./templateBatchArtifacts";

describe("template batch artifacts", () => {
  it("builds job and batch scoped coverage and log paths", () => {
    expect(toTemplateBatchCoverageRelativePath("job-7", "batch-0003")).toBe(
      "metadata/coverage/jobs/job-7/batch-0003/coverage-index.json"
    );
    expect(toTemplateBatchLogSegments("job-7", "batch-0003")).toEqual([
      "runs",
      "job-7",
      "logs",
      "batches",
      "batch-0003"
    ]);
    expect(toTemplateBatchTaskInfo("job-7", "batch-0003")).toBe("任务 job-7，批次 batch-0003");
  });

  it("builds staged-card paths from template identifiers and report-index paths from stable report identities", () => {
    expect(toStagedCardIntermediateRelativePath("job-7", "window-001", "character-card")).toBe(
      "runs/job-7/intermediate/window-001/character-card.cards.json"
    );
    expect(toStagedCardStateRelativePath("job-7", "window-001", "character-card")).toBe(
      "runs/job-7/intermediate/window-001/character-card.state.json"
    );
    const reportIdentity = toReportCardIndexIdentity(
      "assets\\books\\book-2\\reports\\角色卡.md",
      "角色卡.md"
    );
    expect(reportIdentity).toMatch(/^report-[a-f0-9]{64}$/u);
    expect(reportIdentity).toBe(
      toReportCardIndexIdentity("assets/books/book-2/reports/角色卡.md", "角色卡.md")
    );
    expect(toReportCardIndexRelativePath("book-2", reportIdentity)).toBe(
      `metadata/card-index/book-2/${reportIdentity}.index.json`
    );
    expect(toReportCardRetrievalManifestRelativePath("book-2", reportIdentity)).toBe(
      `metadata/card-retrieval/book-2/${reportIdentity}.manifest.json`
    );
    expect(
      toStagedCardRetrievalTraceRelativePath("job-7", "window-001", "character-card", "candidate-0001")
    ).toBe("runs/job-7/retrieval/window-001/character-card/candidate-0001.json");
    expect(
      toStagedCardRetrievalTraceRelativePath("job-7", "window-001", "character-card", "candidate-0001", 2)
    ).toBe("runs/job-7/retrieval/window-001/character-card/candidate-0001.rematch-002.json");
    expect(() => toStagedCardIntermediateRelativePath("../outside", "window-001", "character-card")).toThrow(
      /unsafe/i
    );
    expect(() =>
      toReportCardRetrievalManifestRelativePath("book-2", reportIdentity, "../outside")
    ).toThrow(/unsafe/i);
  });
});
