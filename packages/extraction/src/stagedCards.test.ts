import { describe, expect, it } from "vitest";
import {
  StagedCardProtocolError,
  countUnicodeCodePoints,
  createStagedCardFile,
  inspectStagedCardMarkdownStructure,
  normalizeStagedCardMarkdown,
  normalizeStagedCardFile,
  repairStagedCardFileReportSuffixes
} from "./stagedCards";

const summaryMaxChars = 80;

function createCandidateDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cardName: "韩立",
    summary: "谨慎务实的修炼者。",
    cardMarkdown: "### 韩立\n\n- 核心性格：谨慎务实。\n",
    evidence: [
      {
        chapterTitle: "第595章",
        excerpt: "韩立收起宝物，继续隐藏真实实力。"
      }
    ],
    ...overrides
  };
}

function createFileInput(cards: readonly Record<string, unknown>[] = [createCandidateDraft()]): Record<string, unknown> {
  return {
    jobId: "job-1",
    bookId: "book-1",
    windowId: "591-600",
    windowHash: "window-hash",
    templateId: "character-card",
    templateHash: "template-hash",
    rulesSemanticHash: "rules-hash",
    outputFileName: "[报告]角色卡.md",
    createdAt: "2026-08-08T00:00:00.000Z",
    cards
  };
}

function expectProtocolError(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error("expected staged-card protocol validation to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(StagedCardProtocolError);
    expect(error).toMatchObject({ code });
  }
}

describe("staged card file protocol", () => {
  it("builds one immutable file with multiple host-identified cards in model order", () => {
    const file = createStagedCardFile(
      createFileInput([
        createCandidateDraft({ candidateId: "model-made-id", ordinal: 99 }),
        createCandidateDraft({
          candidateId: "another-model-id",
          ordinal: 0,
          cardName: "银月",
          summary: "陪伴韩立同行的器灵。",
          cardMarkdown: "### 银月\n\n- 身份：器灵。\n"
        })
      ]),
      { summaryMaxChars }
    );

    expect(file).toMatchObject({
      version: 1,
      flowVersion: "staged-card-v1",
      cards: [
        expect.objectContaining({ candidateId: "candidate-0001", ordinal: 0, cardName: "韩立" }),
        expect.objectContaining({ candidateId: "candidate-0002", ordinal: 1, cardName: "银月" })
      ]
    });
    expect(file.cards.map((card) => card.cardName)).toEqual(["韩立", "银月"]);
  });

  it("accepts an empty candidate list and preserves a valid persisted artifact", () => {
    const emptyFile = createStagedCardFile(createFileInput([]), { summaryMaxChars });
    const file = createStagedCardFile(createFileInput(), { summaryMaxChars });

    expect(emptyFile.cards).toEqual([]);
    expect(normalizeStagedCardFile(JSON.parse(JSON.stringify(file)), { summaryMaxChars })).toEqual(file);
  });

  it("rejects unsupported artifact versions", () => {
    const file = createStagedCardFile(createFileInput(), { summaryMaxChars });

    expectProtocolError(
      () => normalizeStagedCardFile({ ...file, version: 2 }, { summaryMaxChars }),
      "UNSUPPORTED_VERSION"
    );
  });

  it("rejects duplicate candidate ids and invalid card boundaries in persisted artifacts", () => {
    const file = createStagedCardFile(
      createFileInput([
        createCandidateDraft(),
        createCandidateDraft({
          cardName: "银月",
          summary: "同行器灵。",
          cardMarkdown: "### 银月\n\n- 身份：器灵。\n"
        })
      ]),
      { summaryMaxChars }
    );
    const duplicateIds = {
      ...file,
      cards: [file.cards[0], { ...file.cards[1], candidateId: file.cards[0].candidateId }]
    };
    const titleMismatch = {
      ...file,
      cards: [{ ...file.cards[0], cardMarkdown: "### 王林\n\n- 身份：修炼者。\n" }, file.cards[1]]
    };
    const multipleCards = {
      ...file,
      cards: [
        { ...file.cards[0], cardMarkdown: "### 韩立\n\n- 身份：修炼者。\n\n### 银月\n\n- 身份：器灵。\n" },
        file.cards[1]
      ]
    };
    const appendedReport = {
      ...file,
      cards: [
        {
          ...file.cards[0],
          cardMarkdown:
            "### 韩立\n\n- 身份：修炼者。\n\n# 《作品名》角色报告\n\n## 角色卡片\n\n报告外正文。\n"
        },
        file.cards[1]
      ]
    };

    expectProtocolError(
      () => normalizeStagedCardFile(duplicateIds, { summaryMaxChars }),
      "DUPLICATE_CANDIDATE_ID"
    );
    expectProtocolError(
      () => normalizeStagedCardFile(titleMismatch, { summaryMaxChars }),
      "CARD_TITLE_MISMATCH"
    );
    expectProtocolError(
      () => normalizeStagedCardFile(multipleCards, { summaryMaxChars }),
      "MULTIPLE_CARD_HEADINGS"
    );
    expectProtocolError(
      () => normalizeStagedCardFile(appendedReport, { summaryMaxChars }),
      "CARD_OUTSIDE_CONTENT"
    );
  });

  it("shares the strict single-card boundary validator and ignores headings inside code fences", () => {
    expect(
      normalizeStagedCardMarkdown(
        "### 韩立\n\n- 示例：\n\n```markdown\n~~~\n# 这只是代码示例\n## 不是报告正文\n```\n",
        "韩立"
      )
    ).toContain("# 这只是代码示例");

    expectProtocolError(
      () =>
        normalizeStagedCardMarkdown(
          "### 韩立\n\n- 身份：修炼者。\n\n## 角色卡片\n\n- 额外字段：错误。\n",
          "韩立"
        ),
      "CARD_OUTSIDE_CONTENT"
    );
  });

  it("rejects an unclosed fenced block before a staged card can reach the report writer", () => {
    expectProtocolError(
      () =>
        normalizeStagedCardMarkdown(
          "### 韩立\n\n- 身份：修炼者。\n\n```\n\n- **证据**：[\n  {\"chapterTitle\":\"第一章\"}\n]",
          "韩立"
        ),
      "UNCLOSED_CODE_FENCE"
    );
  });

  it("collects Markdown structure issues independently from protocol error codes", () => {
    const result = inspectStagedCardMarkdownStructure(
      "前置正文\n\n### 王林\n\n## 报告级内容\n",
      "韩立"
    );

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "CARD_HEADING_NOT_FIRST",
      "CARD_TITLE_MISMATCH",
      "CARD_OUTSIDE_CONTENT"
    ]);
  });

  it("repairs only an appended report suffix while preserving persisted candidate identity", () => {
    const original = createStagedCardFile(createFileInput(), { summaryMaxChars });
    const legacy = {
      ...original,
      cards: [
        {
          ...original.cards[0],
          cardMarkdown:
            `${original.cards[0]!.cardMarkdown}\n\n# 《作品名》角色报告\n\n## 角色卡片\n\n错误后缀。\n`
        }
      ]
    };

    const repaired = repairStagedCardFileReportSuffixes(legacy, { summaryMaxChars });

    expect(repaired?.repairedCandidateIds).toEqual([original.cards[0]!.candidateId]);
    expect(repaired?.file.cards[0]).toEqual(original.cards[0]);
    expect(repairStagedCardFileReportSuffixes(original, { summaryMaxChars })).toBeUndefined();
  });

  it("counts summaries by Unicode code point and rejects oversized summaries or empty evidence", () => {
    expect(countUnicodeCodePoints("😀")).toBe(1);
    expect(
      createStagedCardFile(
        createFileInput([createCandidateDraft({ summary: "😀" })]),
        { summaryMaxChars: 1 }
      ).cards[0].summary
    ).toBe("😀");

    expectProtocolError(
      () =>
        createStagedCardFile(
          createFileInput([createCandidateDraft({ summary: "😀😀" })]),
          { summaryMaxChars: 1 }
        ),
      "SUMMARY_TOO_LONG"
    );
    expectProtocolError(
      () => createStagedCardFile(createFileInput([createCandidateDraft({ evidence: [] })]), { summaryMaxChars }),
      "EMPTY_EVIDENCE"
    );
    expectProtocolError(
      () =>
        createStagedCardFile(
          createFileInput([
            createCandidateDraft({ evidence: [{ chapterTitle: "", excerpt: "必要摘录" }] })
          ]),
          { summaryMaxChars }
        ),
      "INVALID_EVIDENCE"
    );
  });
});
