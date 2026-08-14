import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteBookGeneratedReportArtifacts } from "./bookReportDeletion";
import { loadReportCoverageIndex } from "./reportCoverageIndex";

const coverageRecord = {
  bookId: "book-1",
  templateId: "template-1",
  outputFileName: "人物关系.md",
  templateHash: "template-hash",
  windowHash: "window-hash",
  rulesSemanticHash: "rules-hash",
  submittedChapterRange: "1-2",
  status: "written" as const,
  updatedAt: "2026-06-30T00:00:00.000Z"
};

describe("book report deletion", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-delete-reports-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("deletes canonical report artifacts and coverage while preserving backups and other books", async () => {
    const reportsRoot = path.join(tempRoot, "assets", "books", "book-1", "reports");
    const backupRoot = path.join(tempRoot, "assets", "books", "book-1", "reports - 副本");
    const cardIndexRoot = path.join(tempRoot, "metadata", "card-index", "book-1");
    const retrievalRoot = path.join(tempRoot, "metadata", "card-retrieval", "book-1");
    await Promise.all([
      fs.mkdir(reportsRoot, { recursive: true }),
      fs.mkdir(backupRoot, { recursive: true }),
      fs.mkdir(cardIndexRoot, { recursive: true }),
      fs.mkdir(retrievalRoot, { recursive: true })
    ]);
    await Promise.all([
      fs.writeFile(path.join(reportsRoot, "报告一.md"), "# 报告一", "utf8"),
      fs.writeFile(path.join(reportsRoot, "报告二.md"), "# 报告二", "utf8"),
      fs.writeFile(path.join(backupRoot, "报告备份.md"), "# 备份", "utf8"),
      fs.writeFile(path.join(cardIndexRoot, "report.index.json"), "{}", "utf8"),
      fs.writeFile(path.join(retrievalRoot, "report.manifest.json"), "{}", "utf8")
    ]);

    const coveragePaths = [
      "metadata/coverage/coverage-index.json",
      "metadata/coverage/jobs/job-1/batch-0001/coverage-index.json"
    ];
    for (const relativePath of coveragePaths) {
      const coverage = await loadReportCoverageIndex({
        projectRoot: tempRoot,
        relativePath,
        corruptionStrategy: "fail"
      });
      coverage.recordCovered(coverageRecord);
      coverage.recordCovered({
        ...coverageRecord,
        bookId: "book-2",
        windowHash: "book-2-window"
      });
      await coverage.save();
    }

    await expect(
      deleteBookGeneratedReportArtifacts({
        projectRoot: tempRoot,
        bookId: "book-1",
        reportsDirectoryName: "reports",
        cardIndexRelativeDirectory: "metadata/card-index",
        cardRetrievalRelativeDirectory: "metadata/card-retrieval",
        globalCoverageRelativePath: coveragePaths[0],
        batchCoverageRelativeDirectory: "metadata/coverage/jobs",
        coverageCorruptionStrategy: "fail"
      })
    ).resolves.toEqual({ deletedFileCount: 2, deletedCoverageRecordCount: 2 });

    await expect(fs.readdir(reportsRoot)).resolves.toEqual([]);
    await expect(fs.readFile(path.join(backupRoot, "报告备份.md"), "utf8")).resolves.toBe("# 备份");
    await expect(fs.stat(cardIndexRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(retrievalRoot)).rejects.toMatchObject({ code: "ENOENT" });
    for (const relativePath of coveragePaths) {
      const coverage = await loadReportCoverageIndex({
        projectRoot: tempRoot,
        relativePath,
        corruptionStrategy: "fail"
      });
      expect(coverage.records()).toEqual([
        expect.objectContaining({ bookId: "book-2", windowHash: "book-2-window" })
      ]);
    }
  });
});
