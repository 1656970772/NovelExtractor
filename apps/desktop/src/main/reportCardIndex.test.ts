import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertReportCardIndexMatchesReport,
  buildReportCardIndexRefreshPlan,
  ensureReportCardIndex,
  loadReportCardIndex,
  updateReportCardIndexAfterCardChanges,
  type ReportCardIndexSummaryRequest
} from "./reportCardIndex";

const boundaryProfile = {
  cardHeadingLevel: 3,
  fieldStrategy: "markdown-fields"
} as const;

const baseInput = {
  bookId: "book-1",
  reportIdentity: "report-test-identity",
  templateId: "character-card",
  outputFileName: "角色卡.md",
  reportRelativePath: "reports/角色卡.md",
  indexRelativePath: "metadata/card-index/book-1/character-card.index.json",
  boundaryProfile,
  summaryMaxChars: 80,
  now: () => "2026-08-08T00:00:00.000Z"
};

function summarize(requests: readonly ReportCardIndexSummaryRequest[]) {
  return Promise.resolve(
    requests.map((request) => ({
      cardId: request.cardId,
      summary: `${request.cardName}的最新摘要`
    }))
  );
}

describe("report card index", () => {
  let tempRoot: string;
  let reportPath: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-card-index-"));
    reportPath = path.join(tempRoot, "reports", "角色卡.md");
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("creates an empty index for a missing report, reuses a matching index, and marks a mismatched one stale", async () => {
    const missing = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async () => {
        throw new Error("a missing report must not need a summary request");
      }
    });
    expect(missing.status).toBe("created_empty");
    expect(missing.changeKind).toBe("created");
    expect(missing.index.reportIdentity).toBe(baseInput.reportIdentity);
    expect(missing.index.cards).toEqual([]);

    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    const rebuilt = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: summarize
    });
    expect(rebuilt.status).toBe("rebuilt");
    expect(rebuilt.changeKind).toBe("updated");

    const reused = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async () => {
        throw new Error("a matching index must be reused");
      }
    });
    expect(reused.status).toBe("reused");
    expect(reused.changeKind).toBe("none");

    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：更谨慎\n", "utf8");
    await expect(
      loadReportCardIndex({
        projectRoot: tempRoot,
        indexRelativePath: baseInput.indexRelativePath,
        reportRelativePath: baseInput.reportRelativePath
      })
    ).resolves.toMatchObject({ status: "stale" });
  });

  it("upgrades a legacy index without reportIdentity while reusing unchanged card summaries", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    const created = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) =>
        requests.map((request) => ({ cardId: request.cardId, summary: "谨慎的修士" }))
    });
    const legacyIndex = { ...created.index };
    delete legacyIndex.reportIdentity;
    const indexPath = path.join(tempRoot, ...baseInput.indexRelativePath.split("/"));
    await fs.writeFile(indexPath, `${JSON.stringify(legacyIndex, null, 2)}\n`, "utf8");

    const upgraded = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async () => {
        throw new Error("unchanged cards from a legacy index must not be summarized again");
      }
    });

    expect(upgraded.status).toBe("rebuilt");
    expect(upgraded.summaryReevaluatedCardIds).toEqual([]);
    expect(upgraded.index.reportIdentity).toBe(baseInput.reportIdentity);
    expect(upgraded.index.cards[0]?.summary).toBe("谨慎的修士");
  });

  it("uses the configured 300-character summary hard limit when loading without an override", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    const acceptedSummary = "摘".repeat(250);
    await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summaryMaxChars: 300,
      summarizeCards: async (requests) =>
        requests.map((request) => ({ cardId: request.cardId, summary: acceptedSummary }))
    });

    await expect(
      loadReportCardIndex({
        projectRoot: tempRoot,
        indexRelativePath: baseInput.indexRelativePath,
        reportRelativePath: baseInput.reportRelativePath
      })
    ).resolves.toMatchObject({ status: "ready", index: { cards: [{ summary: acceptedSummary }] } });

    const indexPath = path.join(tempRoot, ...baseInput.indexRelativePath.split("/"));
    const oversized = JSON.parse(await fs.readFile(indexPath, "utf8")) as {
      cards: Array<{ summary: string }>;
    };
    oversized.cards[0]!.summary = "超".repeat(301);
    await fs.writeFile(indexPath, `${JSON.stringify(oversized, null, 2)}\n`, "utf8");

    await expect(
      loadReportCardIndex({
        projectRoot: tempRoot,
        indexRelativePath: baseInput.indexRelativePath,
        reportRelativePath: baseInput.reportRelativePath
      })
    ).rejects.toMatchObject({ code: "REPORT_CARD_INDEX_INVALID" });
  });

  it("validates existing card names against the report and automatically rebuilds inconsistent metadata", async () => {
    const reportContent = "### 韩立\n\n- 性格：谨慎\n";
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, reportContent, "utf8");
    const created = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) =>
        requests.map((request) => ({ cardId: request.cardId, summary: "谨慎的修士" }))
    });
    const corrupted = structuredClone(created.index);
    corrupted.cards[0]!.cardName = "王林";
    const indexPath = path.join(tempRoot, ...baseInput.indexRelativePath.split("/"));
    await fs.writeFile(indexPath, `${JSON.stringify(corrupted, null, 2)}\n`, "utf8");

    expect(() =>
      assertReportCardIndexMatchesReport({
        index: corrupted,
        reportContent,
        reportRelativePath: baseInput.reportRelativePath,
        boundaryProfile,
        summaryMaxChars: baseInput.summaryMaxChars
      })
    ).toThrowError(expect.objectContaining({ code: "REPORT_CARD_INDEX_STALE" }));

    const repaired = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async () => {
        throw new Error("unchanged card content must keep its validated summary");
      }
    });

    expect(repaired.status).toBe("rebuilt");
    expect(repaired.summaryReevaluatedCardIds).toEqual([]);
    expect(repaired.index.cards[0]).toMatchObject({ cardName: "韩立", summary: "谨慎的修士" });
  });

  it("automatically rebuilds a structurally invalid existing index from the formal report", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    const created = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: summarize
    });
    const corrupted = structuredClone(created.index);
    corrupted.cards[0]!.summary = "x".repeat(baseInput.summaryMaxChars + 1);
    const indexPath = path.join(tempRoot, ...baseInput.indexRelativePath.split("/"));
    await fs.writeFile(indexPath, `${JSON.stringify(corrupted, null, 2)}\n`, "utf8");

    const rebuilt = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) =>
        requests.map((request) => ({ cardId: request.cardId, summary: "修复后的摘要" }))
    });

    expect(rebuilt).toMatchObject({ status: "rebuilt", changeKind: "updated" });
    expect(rebuilt.summaryReevaluatedCardIds).toEqual([rebuilt.index.cards[0]!.cardId]);
    expect(rebuilt.index.cards[0]!.summary).toBe("修复后的摘要");
  });

  it("re-evaluates every changed card summary while allowing an accurate old summary to remain unchanged", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) => requests.map((request) => ({ ...request, summary: "旧摘要" }))
    });
    const original = await loadReportCardIndex({
      projectRoot: tempRoot,
      indexRelativePath: baseInput.indexRelativePath,
      reportRelativePath: baseInput.reportRelativePath
    });

    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n- 新事实：获得机缘\n", "utf8");
    let firstReevaluationRequests: readonly ReportCardIndexSummaryRequest[] = [];
    const preserved = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) => {
        firstReevaluationRequests = requests;
        return requests.map((request) => ({ cardId: request.cardId, summary: "旧摘要" }));
      }
    });

    expect(firstReevaluationRequests).toHaveLength(1);
    expect(firstReevaluationRequests[0]).toMatchObject({ previousSummary: "旧摘要" });
    expect(firstReevaluationRequests[0]).not.toHaveProperty("novelText");
    expect(firstReevaluationRequests[0]).not.toHaveProperty("tools");
    expect(preserved.summaryReevaluatedCardIds).toEqual([preserved.index.cards[0]?.cardId]);
    expect(preserved.index.cards[0]?.summary).toBe("旧摘要");
    expect(preserved.index.cards[0]?.cardHash).not.toBe(original.index?.cards[0]?.cardHash);

    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n- 新事实：得到古宝\n", "utf8");
    const updated = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) =>
        requests.map((request) => ({ cardId: request.cardId, summary: "谨慎修炼者，本阶段得到古宝。" }))
    });
    expect(updated.index.cards[0]?.summary).toBe("谨慎修炼者，本阶段得到古宝。");
    expect(updated.summaryReevaluatedCardIds).toEqual([updated.index.cards[0]?.cardId]);
  });

  it("keeps same-name cards distinct, preserves report order, and validates summary and summary response invariants", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(
      reportPath,
      "### 韩立\n\n- 身份：修士\n\n### 韩立\n\n- 身份：化名\n",
      "utf8"
    );

    const result = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) => [
        { cardId: requests[0]!.cardId, summary: "第一个韩立" },
        { cardId: requests[1]!.cardId, summary: "第一个韩立" }
      ]
    });
    expect(result.index.cards.map((card) => card.ordinal)).toEqual([0, 1]);
    expect(result.index.cards[0]?.cardId).not.toBe(result.index.cards[1]?.cardId);
    expect(result.index.cards.map((card) => card.cardName)).toEqual(["韩立", "韩立"]);

    await fs.writeFile(reportPath, "### 韩立\n\n- 身份：修士\n- 经历：新内容\n", "utf8");
    await expect(
      ensureReportCardIndex({
        ...baseInput,
        projectRoot: tempRoot,
        summarizeCards: async (requests) => [
          { cardId: requests[0]!.cardId, summary: "x".repeat(81) }
        ]
      })
    ).resolves.toMatchObject({ status: "bootstrap_failed" });
  });

  it("updates each changed card with an explicitly re-evaluated summary while retaining untouched summaries", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(
      reportPath,
      "### 韩立\n\n- 性格：谨慎\n\n### 银月\n\n- 身份：器灵\n",
      "utf8"
    );
    const initial = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: summarize
    });
    const updatedReport = "### 韩立\n\n- 性格：谨慎\n- 新事实：得到古宝\n\n### 银月\n\n- 身份：器灵\n";
    const plan = buildReportCardIndexRefreshPlan({
      reportContent: updatedReport,
      reportRelativePath: baseInput.reportRelativePath,
      boundaryProfile,
      previousIndex: initial.index
    });
    const changedRequest = plan.summaryRequests.find(
      (request) => request.cardName === "韩立"
    );
    const unchangedCard = initial.index.cards.find((card) => card.cardName === "银月");
    expect(changedRequest).toBeDefined();

    const updated = updateReportCardIndexAfterCardChanges({
      index: initial.index,
      reportHash: plan.reportHash,
      updatedAt: "2026-08-08T00:01:00.000Z",
      summaryMaxChars: 80,
      changedCards: [
        {
          cardId: changedRequest!.cardId,
          expectedCardHash: initial.index.cards.find((card) => card.cardId === changedRequest!.cardId)!
            .cardHash,
          cardHash: changedRequest!.cardHash,
          summary: "谨慎修炼者，本阶段得到古宝。"
        }
      ]
    });

    expect(updated.cards.find((card) => card.cardId === changedRequest!.cardId)).toMatchObject({
      cardHash: changedRequest!.cardHash,
      summary: "谨慎修炼者，本阶段得到古宝。"
    });
    expect(updated.cards.find((card) => card.cardId === unchangedCard?.cardId)).toEqual(unchangedCard);
  });

  it("records a bootstrap failure with pending hashes, does not change the report or unrelated runtime files, and retries only pending cards", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    const originalReport = "### 韩立\n\n- 性格：谨慎\n\n### 银月\n\n- 身份：器灵\n";
    await fs.writeFile(reportPath, originalReport, "utf8");
    const runtimePath = path.join(tempRoot, "state", "project-runtime.json");
    const coveragePath = path.join(tempRoot, "metadata", "coverage", "coverage-index.json");
    await fs.mkdir(path.dirname(runtimePath), { recursive: true });
    await fs.mkdir(path.dirname(coveragePath), { recursive: true });
    await fs.writeFile(runtimePath, '{"flowVersion":"legacy-direct-v1"}', "utf8");
    await fs.writeFile(coveragePath, '{"covered":true}', "utf8");

    const failed = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async () => {
        throw new Error("summary provider unavailable");
      }
    });
    expect(failed.status).toBe("bootstrap_failed");
    expect(failed.index.bootstrapFailure?.code).toBe("INDEX_BOOTSTRAP_FAILED");
    expect(failed.index.bootstrapFailure?.pendingCards).toEqual(
      expect.arrayContaining([expect.objectContaining({ cardHash: expect.any(String) })])
    );
    expect(await fs.readFile(reportPath, "utf8")).toBe(originalReport);
    expect(await fs.readFile(runtimePath, "utf8")).toBe('{"flowVersion":"legacy-direct-v1"}');
    expect(await fs.readFile(coveragePath, "utf8")).toBe('{"covered":true}');

    let retryRequests: readonly ReportCardIndexSummaryRequest[] = [];
    const recovered = await ensureReportCardIndex({
      ...baseInput,
      projectRoot: tempRoot,
      summarizeCards: async (requests) => {
        retryRequests = requests;
        return summarize(requests);
      }
    });
    expect(recovered.status).toBe("rebuilt");
    expect(retryRequests.map((request) => request.cardHash)).toEqual(
      failed.index.bootstrapFailure?.pendingCards.map((card) => card.cardHash)
    );
    await expect(
      loadReportCardIndex({
        projectRoot: tempRoot,
        indexRelativePath: baseInput.indexRelativePath,
        reportRelativePath: baseInput.reportRelativePath
      })
    ).resolves.toMatchObject({ status: "ready" });
  });

  it("rethrows task-control errors instead of persisting them as index bootstrap failures", async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 性格：谨慎\n", "utf8");
    const cancellation = new Error("task cancelled");

    await expect(
      ensureReportCardIndex({
        ...baseInput,
        projectRoot: tempRoot,
        summarizeCards: async () => {
          throw cancellation;
        },
        rethrowSummaryError: (error) => error === cancellation
      })
    ).rejects.toBe(cancellation);

    await expect(
      fs.readFile(path.join(tempRoot, ...baseInput.indexRelativePath.split("/")), "utf8")
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
