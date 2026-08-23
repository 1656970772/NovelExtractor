import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeBuiltinFileTool,
  type ReportCardChangePreparedResult,
  ToolExecutionError,
} from "./builtinFileTools";
import {
  buildReportFieldManifest,
  hashReportContent,
  parseReportCards
} from "./reportCards";

const readFileMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  readFileMock.mockImplementation(actual.readFile);
  return {
    ...actual,
    default: { ...actual, readFile: readFileMock },
    readFile: readFileMock
  };
});

function makeContext() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-"));
  const reportsRoot = path.join(projectRoot, "books", "book-1", "reports");
  fs.mkdirSync(reportsRoot, { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "chapters"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "chapters", "第一章.txt"), "第一章\n凝气丹出现\n", "utf8");
  fs.writeFileSync(path.join(reportsRoot, "丹药分析.md"), "# 丹药分析\n\n旧内容\n", "utf8");

  return { projectRoot, reportsRoot };
}

function detectDirectoryLinkType(): "junction" | "dir" | null {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-link-"));
  const target = path.join(probeRoot, "target");
  const link = path.join(probeRoot, "link");
  fs.mkdirSync(target);

  for (const type of ["junction", "dir"] as const) {
    try {
      fs.symlinkSync(target, link, type);
      fs.rmSync(probeRoot, { recursive: true, force: true });
      return type;
    } catch {
      fs.rmSync(link, { recursive: true, force: true });
    }
  }

  fs.rmSync(probeRoot, { recursive: true, force: true });
  return null;
}

const directoryLinkType = detectDirectoryLinkType();

function expectToolExecutionErrorCode(error: unknown, code: ToolExecutionError["code"]): void {
  expect(error).toBeInstanceOf(ToolExecutionError);
  expect((error as ToolExecutionError).code).toBe(code);
}

describe("builtin file tools", () => {
  beforeEach(() => {
    readFileMock.mockClear();
  });

  it("applies whole-card changes only for the saved candidate and complete matched set", async () => {
    const context = makeContext();
    const outputFileName = "角色卡.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 药老\n\n- 身份：旧身份\n\n### 萧炎\n\n- 身份：弟子\n";
    fs.writeFileSync(reportPath, original, "utf8");
    const cards = parseReportCards({ content: original, reportRelativePath: `reports/${outputFileName}` }).cards;
    const target = cards[0]!;
    const other = cards[1]!;
    const scopedContext = {
      ...context,
      allowedReportFileNames: [outputFileName],
      reportCardChangeScope: {
        outputFileName,
        candidateId: "candidate-0001",
        mergeMode: "whole_card" as const,
        expectedReportHash: hashReportContent(original),
        matchedCardIds: [target.cardId, other.cardId],
        summaryMaxChars: 80
      }
    };

    const result = JSON.parse(
      await executeBuiltinFileTool(
        "apply_whole_card_changes",
        {
          changes: [
            {
              targetCardId: target.cardId,
              content: "### 药老\n\n- 身份：炼药引路人\n",
              summary: "萧炎的老师与炼药引路人。"
            }
          ]
        },
        scopedContext
      )
    ) as Record<string, unknown>;
    expect(result).toMatchObject({ changed: true, changedCardIds: [target.cardId] });
    expect(fs.readFileSync(reportPath, "utf8")).toContain("炼药引路人");

    const unchangedContent = fs.readFileSync(reportPath, "utf8");
    await expect(
      executeBuiltinFileTool(
        "skip_report_card_changes",
        {
          reason: "候选证据未改变任何已匹配卡片。"
        },
        {
          ...scopedContext,
          reportCardChangeScope: {
            ...scopedContext.reportCardChangeScope,
            expectedReportHash: String(result.newReportHash)
          }
        }
      )
    ).resolves.toContain('\"changed\":false');
    expect(fs.readFileSync(reportPath, "utf8")).toBe(unchangedContent);

    await expect(
      executeBuiltinFileTool(
        "skip_report_card_changes",
        {},
        {
          ...scopedContext,
          reportCardChangeScope: {
            ...scopedContext.reportCardChangeScope,
            expectedReportHash: String(result.newReportHash)
          }
        }
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });

    await expect(
      executeBuiltinFileTool(
        "reject_report_card_match",
        { rejectedCardIds: [target.cardId], reason: "错误匹配" },
        scopedContext
      )
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      message: expect.stringContaining("staged-pipeline control decision")
    });
  });

  it("prepares a verifiable merge result before atomically replacing the formal report", async () => {
    const context = makeContext();
    const outputFileName = "写前回执角色卡.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 韩立\n\n- 身份：旧身份\n";
    fs.writeFileSync(reportPath, original, "utf8");
    const target = parseReportCards({
      content: original,
      reportRelativePath: `reports/${outputFileName}`
    }).cards[0]!;
    let prepared: ReportCardChangePreparedResult | undefined;

    const result = JSON.parse(
      await executeBuiltinFileTool(
        "apply_whole_card_changes",
        {
          changes: [
            {
              targetCardId: target.cardId,
              content: "### 韩立\n\n- 身份：新身份\n",
              summary: "韩立的身份已更新。"
            }
          ]
        },
        {
          ...context,
          allowedReportFileNames: [outputFileName],
          reportCardChangeScope: {
            outputFileName,
            candidateId: "candidate-prepare-0001",
            mergeMode: "whole_card",
            expectedReportHash: hashReportContent(original),
            matchedCardIds: [target.cardId],
            summaryMaxChars: 80
          },
          onReportCardChangePrepared: async (value) => {
            // The callback is the WAL boundary: a process that stops after
            // this point can compare value.newReportHash with the report.
            expect(fs.readFileSync(reportPath, "utf8")).toBe(original);
            prepared = value;
          }
        }
      )
    ) as Record<string, unknown>;

    expect(prepared).toMatchObject({
      outputFileName,
      candidateId: "candidate-prepare-0001",
      expectedReportHash: hashReportContent(original),
      newReportHash: result.newReportHash,
      changed: true,
      changedCardIds: [target.cardId]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toContain("- 身份：新身份");
  });

  it("enforces field-batch scope, per-card change summaries, hashes, and atomic writes", async () => {
    const context = makeContext();
    const outputFileName = "角色字段.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 韩立\n\n- 身份：修炼者\n- 关系：独行\n";
    fs.writeFileSync(reportPath, original, "utf8");
    const card = parseReportCards({ content: original, reportRelativePath: `reports/${outputFileName}` }).cards[0]!;
    const manifest = buildReportFieldManifest({
      content: original,
      reportRelativePath: `reports/${outputFileName}`,
      matchedCardIds: [card.cardId]
    }).fields;
    const identity = manifest.find((field) => field.fieldName === "身份")!;
    const relation = manifest.find((field) => field.fieldName === "关系")!;
    const scopedContext = {
      ...context,
      allowedReportFileNames: [outputFileName],
      reportCardChangeScope: {
        outputFileName,
        candidateId: "candidate-0002",
        mergeMode: "field_batch" as const,
        expectedReportHash: hashReportContent(original),
        batchId: "batch-0001",
        matchedCardIds: [card.cardId],
        allowedFieldIds: [identity.fieldId],
        fieldManifest: manifest,
        summaryMaxChars: 80
      }
    };
    const baseArguments = {
      changes: [
        {
          targetCardId: card.cardId,
          fieldId: identity.fieldId,
          content: "- 身份：谨慎修炼者"
        }
      ],
      cardChangeSummaries: [{ targetCardId: card.cardId, summary: "补充身份。" }]
    };

    await expect(
      executeBuiltinFileTool(
        "apply_field_batch_changes",
        {
          ...baseArguments,
          changes: [baseArguments.changes[0], baseArguments.changes[0]]
        },
        scopedContext
      )
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      message: expect.stringContaining("DUPLICATE_FIELD_CHANGE"),
      recoverableByModel: true
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);

    await expect(
      executeBuiltinFileTool(
        "apply_field_batch_changes",
        {
          ...baseArguments,
          cardChangeSummaries: [{ targetCardId: "card-not-changed", summary: "错误覆盖。" }]
        },
        scopedContext
      )
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      message: expect.stringContaining("must cover exactly"),
      recoverableByModel: true
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);

    const result = JSON.parse(
      await executeBuiltinFileTool("apply_field_batch_changes", baseArguments, scopedContext)
    ) as Record<string, unknown>;
    expect(result).toMatchObject({
      changed: true,
      changedCardIds: [card.cardId],
      changedFieldIds: [identity.fieldId]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toContain("谨慎修炼者");
    expect(fs.readFileSync(reportPath, "utf8")).toContain("- 关系：独行");

    const afterSuccess = fs.readFileSync(reportPath, "utf8");
    await expect(
      executeBuiltinFileTool(
        "skip_report_card_changes",
        {
          reason: "本批次没有需要更新的字段。"
        },
        {
          ...scopedContext,
          reportCardChangeScope: {
            ...scopedContext.reportCardChangeScope,
            expectedReportHash: String(result.newReportHash)
          }
        }
      )
    ).resolves.toContain('"changed":false');
    expect(fs.readFileSync(reportPath, "utf8")).toBe(afterSuccess);

    await expect(
      executeBuiltinFileTool(
        "apply_field_batch_changes",
        {
          changes: [
            {
              targetCardId: card.cardId,
              fieldId: relation.fieldId,
              content: "- 关系：越权修改"
            }
          ],
          cardChangeSummaries: [{ targetCardId: card.cardId, summary: "越权修改。" }]
        },
        {
          ...scopedContext,
          reportCardChangeScope: {
            ...scopedContext.reportCardChangeScope,
            expectedReportHash: String(result.newReportHash)
          }
        }
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(afterSuccess);
  });

  it("rejects unsafe runtime metadata and missing or oversized reevaluated summaries", async () => {
    const context = makeContext();
    const outputFileName = "摘要保护.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 韩立\n\n- 身份：修炼者\n";
    fs.writeFileSync(reportPath, original, "utf8");
    const card = parseReportCards({ content: original, reportRelativePath: `reports/${outputFileName}` }).cards[0]!;
    const scopedContext = {
      ...context,
      allowedReportFileNames: [outputFileName],
      reportCardChangeScope: {
        outputFileName,
        candidateId: "candidate-0003",
        mergeMode: "whole_card" as const,
        expectedReportHash: hashReportContent(original),
        matchedCardIds: [card.cardId],
        summaryMaxChars: 80
      }
    };
    const argumentsWithoutSummary = {
      changes: [
        {
          targetCardId: card.cardId,
          content: "### 韩立\n\n- 身份：runs/job-1 内部状态\n"
        }
      ]
    };

    await expect(
      executeBuiltinFileTool(
        "apply_whole_card_changes",
        {
          ...argumentsWithoutSummary,
          expectedReportHash: hashReportContent(original)
        },
        scopedContext
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    await expect(
      executeBuiltinFileTool("apply_whole_card_changes", argumentsWithoutSummary, scopedContext)
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    await expect(
      executeBuiltinFileTool(
        "apply_whole_card_changes",
        {
          ...argumentsWithoutSummary,
          changes: [
            {
              ...argumentsWithoutSummary.changes[0],
              content: "### 韩立\n\n- 身份：修炼者\n",
              summary: "摘".repeat(81)
            }
          ]
        },
        scopedContext
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);
  });

  it("lists, reads, and greps files under the project root", async () => {
    const context = makeContext();

    await expect(executeBuiltinFileTool("ls", { path: "chapters" }, context)).resolves.toContain("第一章.txt");
    await expect(executeBuiltinFileTool("read_file", { path: "chapters/第一章.txt" }, context)).resolves.toContain("1→第一章");
    await expect(executeBuiltinFileTool("grep", { path: ".", pattern: "凝气丹" }, context)).resolves.toContain("凝气丹出现");
  });

  it("returns capturable Reasonix-style errors for bad arguments and missing files", async () => {
    const context = makeContext();

    await expect(executeBuiltinFileTool("read_file", false, context)).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "INVALID_ARGUMENTS"
    });
    await expect(executeBuiltinFileTool("read_file", { path: "missing.txt" }, context)).rejects.toBeInstanceOf(ToolExecutionError);
  });

  it.each(["ls", "read_file", "grep", "write_file", "edit_file"] as const)("ignores unknown fields on %s like Go JSON unmarshalling", async (toolName) => {
    const context = makeContext();
    const baseArgs = {
      ls: { path: "chapters" },
      read_file: { path: "chapters/第一章.txt" },
      grep: { path: ".", pattern: "凝气丹" },
      write_file: { path: "参数.md", content: "x" },
      edit_file: { path: "丹药分析.md", old_string: "旧内容", new_string: "新内容" }
    }[toolName];

    await expect(executeBuiltinFileTool(toolName, { ...baseArgs, ignored_by_reasonix: true }, context)).resolves.toEqual(
      expect.any(String)
    );
  });

  it("allows write_file, edit_file, and multi_edit only inside reports root with Reasonix text results", async () => {
    const context = makeContext();

    const writeResult = await executeBuiltinFileTool(
      "write_file",
      { path: "人物.md", content: "# 人物\n\n韩立\n" },
      context
    );
    expect(writeResult).toContain("wrote ");
    expect(writeResult).toContain("人物.md");
    expect(fs.readFileSync(path.join(context.reportsRoot, "人物.md"), "utf8")).toBe("# 人物\n\n韩立\n");

    const editResult = await executeBuiltinFileTool(
      "edit_file",
      { path: "人物.md", old_string: "韩立", new_string: "韩立：主角" },
      context
    );
    expect(editResult).toContain("edited ");

    const multiResult = await executeBuiltinFileTool(
      "multi_edit",
      {
        path: "人物.md",
        edits: [
          { old_string: "# 人物", new_string: "# 人物小传" },
          { old_string: "韩立：主角", new_string: "韩立：主角，谨慎" }
        ]
      },
      context
    );
    expect(multiResult).toContain("multi_edit ");
    expect(fs.readFileSync(path.join(context.reportsRoot, "人物.md"), "utf8")).toBe("# 人物小传\n\n韩立：主角，谨慎\n");
  });

  it("normalizes residual string escapes in report write and edit arguments", async () => {
    const context = makeContext();
    const reportPath = path.join(context.reportsRoot, "转义残留.md");

    await executeBuiltinFileTool(
      "write_file",
      {
        path: "转义残留.md",
        content: String.raw`# 转义残留\n\n- 引用：原文称\"神秘瓶子\"\n- 制表：A\tB\n- Unicode：\u4f60`
      },
      context
    );
    expect(fs.readFileSync(reportPath, "utf8")).toBe("# 转义残留\n\n- 引用：原文称\"神秘瓶子\"\n- 制表：A\tB\n- Unicode：你");

    await executeBuiltinFileTool(
      "edit_file",
      {
        path: "转义残留.md",
        old_string: String.raw`原文称\"神秘瓶子\"`,
        new_string: String.raw`原文称\"小瓶\"\n下一行`
      },
      context
    );

    await executeBuiltinFileTool(
      "multi_edit",
      {
        path: "转义残留.md",
        edits: [
          { old_string: String.raw`A\tB`, new_string: String.raw`C\nD` },
          { old_string: String.raw`\u4f60`, new_string: String.raw`\u597d` }
        ]
      },
      context
    );

    expect(fs.readFileSync(reportPath, "utf8")).toBe("# 转义残留\n\n- 引用：原文称\"小瓶\"\n下一行\n- 制表：C\nD\n- Unicode：好");
  });

  it("matches report text that already contains residual escaped quotes", async () => {
    const context = makeContext();
    const reportPath = path.join(context.reportsRoot, "污染.md");
    fs.writeFileSync(reportPath, String.raw`- 名字和类型：原文称\"神秘瓶子\"；材质不明。`, "utf8");

    await executeBuiltinFileTool(
      "edit_file",
      {
        path: "污染.md",
        old_string: `原文称"神秘瓶子"`,
        new_string: `原文称"小瓶"`
      },
      context
    );

    expect(fs.readFileSync(reportPath, "utf8")).toBe(`- 名字和类型：原文称"小瓶"；材质不明。`);
  });

  it("recovers JSON-stringified array fields for report and edit tools", async () => {
    const context = makeContext();
    fs.writeFileSync(
      path.join(context.reportsRoot, "NPC性格与代表事件.md"),
      "### 舞岩\n\n- 基础性格：旧\n- 欲望倾向：旧\n",
      "utf8"
    );
    fs.writeFileSync(path.join(context.reportsRoot, "人物.md"), "# 人物\n\n韩立\n", "utf8");

    const upsertResult = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName: "NPC性格与代表事件.md",
        updates: JSON.stringify([
          {
            cardName: "舞岩",
            fieldName: "基础性格",
            content: "- 基础性格：傲慢自大"
          }
        ])
      },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );
    expect(JSON.parse(upsertResult)).toMatchObject({
      changed: true,
      operations: [{ operation: "replace_field", status: "replaced_field", cardName: "舞岩", fieldName: "基础性格" }]
    });

    await expect(
      executeBuiltinFileTool(
        "read_report_excerpt",
        {
          outputFileName: "NPC性格与代表事件.md",
          queries: JSON.stringify([{ cardName: "舞岩", fields: ["基础性格"] }])
        },
        { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
      )
    ).resolves.toContain("傲慢自大");

    await expect(
      executeBuiltinFileTool(
        "multi_edit",
        {
          path: "人物.md",
          edits: JSON.stringify([{ old_string: "韩立", new_string: "韩立：主角" }])
        },
        context
      )
    ).resolves.toContain("multi_edit ");
    expect(fs.readFileSync(path.join(context.reportsRoot, "人物.md"), "utf8")).toBe("# 人物\n\n韩立：主角\n");
  });

  it("records mark_no_update outcomes without creating or editing report files", async () => {
    const context = makeContext();
    const result = await executeBuiltinFileTool(
      "mark_no_update",
      { path: "人物.md", reason: "当前窗口没有新增人物信息。" },
      context
    );

    expect(result).toBe("marked no update for 人物.md: 当前窗口没有新增人物信息。");
    expect(fs.existsSync(path.join(context.reportsRoot, "人物.md"))).toBe(false);
  });

  it("preserves Reasonix bash partial output on foreground command failure", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool("bash", { command: "node -e \"console.log('before'); process.exit(7)\"" }, context)
    ).rejects.toSatisfy((error: unknown) => {
      expectToolExecutionErrorCode(error, "IO_ERROR");
      expect((error as ToolExecutionError & { output?: string }).message).toContain("command exited");
      expect((error as ToolExecutionError & { output?: string }).output).toContain("before");
      return true;
    });
  });

  it("rejects write tools when reports root resolves outside project root", async () => {
    const context = makeContext();
    const outsideReportsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-outside-reports-"));

    await expect(
      executeBuiltinFileTool("write_file", { path: "逃逸.md", content: "x" }, { ...context, reportsRoot: outsideReportsRoot })
    ).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "UNSAFE_PATH"
    });
    expect(fs.existsSync(path.join(outsideReportsRoot, "逃逸.md"))).toBe(false);
  });

  it("rejects read_report_excerpt when reports root resolves outside project root", async () => {
    const context = makeContext();
    const outsideReportsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-outside-read-reports-"));
    fs.writeFileSync(path.join(outsideReportsRoot, "NPC性格与代表事件.md"), "### 韩立\n- 核心性格：外部内容\n", "utf8");

    await expect(
      executeBuiltinFileTool(
        "read_report_excerpt",
        { outputFileName: "NPC性格与代表事件.md", queries: [{ cardName: "韩立", fields: ["核心性格"] }] },
        { ...context, reportsRoot: outsideReportsRoot, allowedReportFileNames: ["NPC性格与代表事件.md"] }
      )
    ).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "UNSAFE_PATH"
    });
  });

  it("rejects grep files larger than maxReadBytes", async () => {
    const context = makeContext();
    fs.writeFileSync(path.join(context.projectRoot, "chapters", "大文件.txt"), "0123456789", "utf8");

    await expect(executeBuiltinFileTool("read_file", { path: "chapters/大文件.txt", limit: 1 }, { ...context, maxReadBytes: 5 })).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "INVALID_ARGUMENTS"
    });
  });

  it("keeps grep on Reasonix search semantics instead of legacy file count budgets", async () => {
    const context = makeContext();
    fs.writeFileSync(path.join(context.projectRoot, "chapters", "第二章.txt"), "凝气丹\n", "utf8");

    await expect(executeBuiltinFileTool("grep", { path: "chapters", pattern: "凝气丹" }, { ...context, maxGrepFiles: 1 })).resolves.toContain(
      "凝气丹"
    );
  });

  it("keeps grep on Reasonix search semantics instead of legacy total byte budgets", async () => {
    const context = makeContext();

    await expect(executeBuiltinFileTool("grep", { path: "chapters", pattern: "凝气丹" }, { ...context, maxGrepTotalBytes: 4 })).resolves.toContain(
      "凝气丹"
    );
  });

  it("keeps grep on Reasonix result cap semantics instead of legacy match budgets", async () => {
    const context = makeContext();
    fs.writeFileSync(path.join(context.projectRoot, "chapters", "重复.txt"), "凝气丹\n凝气丹\n", "utf8");

    await expect(executeBuiltinFileTool("grep", { path: "chapters/重复.txt", pattern: "凝气丹" }, { ...context, maxGrepMatches: 1 })).resolves.toContain(
      "重复.txt"
    );
  });

  it("read_report_excerpt returns selected card field blocks by structured coordinates", async () => {
    const context = makeContext();
    fs.writeFileSync(
      path.join(context.reportsRoot, "NPC性格与代表事件.md"),
      ["### 韩立", "- 角色定位：主角", "- 核心性格：谨慎", "  - 证据：先观察", "- 代表行为：缩到车厢边角"].join("\n"),
      "utf8"
    );

    const result = await executeBuiltinFileTool(
      "read_report_excerpt",
      { outputFileName: "NPC性格与代表事件.md", queries: [{ cardName: "韩立", fields: ["核心性格", "代表行为"] }] },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );

    const parsed = JSON.parse(result);
    expect(parsed.cards[0].fields[0]).toMatchObject({ fieldName: "核心性格", found: true });
    expect(parsed.cards[0].fields[0].content).toContain("证据：先观察");
    expect(parsed.cards[0].fields[0].content).not.toContain("- 代表行为：");
  });

  it("read_report_excerpt returns found=false for missing reports and fields", async () => {
    const context = makeContext();

    const result = await executeBuiltinFileTool(
      "read_report_excerpt",
      { outputFileName: "NPC性格与代表事件.md", queries: [{ cardName: "韩立", fields: ["核心性格"] }] },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );

    expect(JSON.parse(result).cards[0]).toMatchObject({ cardName: "韩立", found: false });
  });

  it("rejects read_report_excerpt for unselected or unsafe report names", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool(
        "read_report_excerpt",
        { outputFileName: "其他.md", queries: [{ cardName: "韩立", fields: ["核心性格"] }] },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({ code: "UNSAFE_PATH" });

    await expect(
      executeBuiltinFileTool(
        "read_report_excerpt",
        { outputFileName: "../丹药分析.md", queries: [{ cardName: "韩立", fields: ["核心性格"] }] },
        context
      )
    ).rejects.toMatchObject({ code: "UNSAFE_PATH" });
  });

  it("rejects extra read_report_excerpt fields at runtime", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool(
        "read_report_excerpt",
        {
          outputFileName: "丹药分析.md",
          queries: [{ cardName: "韩立", fields: ["核心性格"] }],
          path: "../outside.md"
        },
        context
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
  });

  it("reads the report file at most once when read_report_excerpt returns field blocks", async () => {
    const context = makeContext();
    fs.writeFileSync(
      path.join(context.reportsRoot, "NPC性格与代表事件.md"),
      ["### 韩立", "- 核心性格：谨慎"].join("\n"),
      "utf8"
    );
    await executeBuiltinFileTool(
      "read_report_excerpt",
      { outputFileName: "NPC性格与代表事件.md", queries: [{ cardName: "韩立", fields: ["核心性格"] }] },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );

    const reportReadCount = readFileMock.mock.calls.filter(([filePath]) => path.normalize(String(filePath)) === path.join(context.reportsRoot, "NPC性格与代表事件.md")).length;
    expect(reportReadCount).toBeLessThanOrEqual(1);
  });

  it("upsert_report_section replaces selected field blocks without old_string", async () => {
    const context = makeContext();
    fs.writeFileSync(path.join(context.reportsRoot, "NPC性格与代表事件.md"), "### 韩立\n- 核心性格：谨慎\n- 代表行为：旧行为\n", "utf8");

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName: "NPC性格与代表事件.md",
        updates: [
          {
            cardName: "韩立",
            fieldName: "核心性格",
            content: "- 核心性格：谨慎、隐忍\n  - 证据：当前窗口"
          }
        ]
      },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );

    expect(JSON.parse(result)).toMatchObject({
      changed: true,
      operations: [{ operation: "replace_field", status: "replaced_field", cardName: "韩立", fieldName: "核心性格" }]
    });
    expect(fs.readFileSync(path.join(context.reportsRoot, "NPC性格与代表事件.md"), "utf8")).toBe(
      "### 韩立\n- 核心性格：谨慎、隐忍\n  - 证据：当前窗口\n- 代表行为：旧行为\n"
    );
  });

  it("upsert_report_section add_card creates a missing selected report without write_file", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [{ operation: "add_card", cardName: "舞岩", content: "### 舞岩\n\n- 角色定位：七玄门少年。" }]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );

    expect(JSON.parse(result)).toMatchObject({
      outputFileName,
      changed: true,
      operations: [{ operation: "add_card", status: "created_report_and_card", cardName: "舞岩" }]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe("# NPC性格与代表事件\n\n### 舞岩\n\n- 角色定位：七玄门少年。\n");
  });

  it("upsert_report_section add_field creates a missing selected report", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [{ operation: "add_field", cardName: "舞岩", fieldName: "角色定位", content: "- 角色定位：七玄门少年。" }]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );

    expect(JSON.parse(result)).toMatchObject({
      outputFileName,
      changed: true,
      operations: [{ operation: "add_field", status: "created_report_card_and_field", cardName: "舞岩", fieldName: "角色定位" }]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe("# NPC性格与代表事件\n\n### 舞岩\n\n- 角色定位：七玄门少年。\n");
  });

  it("upsert_report_section add_card returns existingContent without rewriting existing cards", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 舞岩\n\n- 角色定位：旧定位\n";
    fs.writeFileSync(reportPath, original, "utf8");

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [{ operation: "add_card", cardName: "舞岩", content: "### 舞岩\n\n- 角色定位：新定位" }]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );

    expect(JSON.parse(result)).toMatchObject({
      outputFileName,
      changed: false,
      operations: [{ operation: "add_card", status: "card_already_exists", cardName: "舞岩", existingContent: original }]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);
  });

  it("upsert_report_section add_card rejects mismatched headings", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName,
          updates: [{ operation: "add_card", cardName: "舞岩", content: "### 韩立\n\n- 角色定位：主角。" }]
        },
        { ...context, allowedReportFileNames: [outputFileName] }
      )
    ).rejects.toMatchObject({ code: "INVALID_CARD_CONTENT" });
  });

  it("upsert_report_section add_field creates missing card and returns JSON", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    fs.writeFileSync(reportPath, "# NPC性格与代表事件\n", "utf8");

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [{ operation: "add_field", cardName: "舞岩", fieldName: "角色定位", content: "- 角色定位：七玄门少年。" }]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );

    expect(JSON.parse(result)).toMatchObject({
      outputFileName,
      changed: true,
      operations: [{ operation: "add_field", status: "created_card_and_field", cardName: "舞岩", fieldName: "角色定位" }]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe("# NPC性格与代表事件\n\n### 舞岩\n\n- 角色定位：七玄门少年。\n");
  });

  it("upsert_report_section add_field returns JSON without rewriting existing fields", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 舞岩\n\n- 角色定位：旧定位\n";
    fs.writeFileSync(reportPath, original, "utf8");

    const result = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [{ operation: "add_field", cardName: "舞岩", fieldName: "角色定位", content: "- 角色定位：新定位" }]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );

    expect(JSON.parse(result)).toMatchObject({
      outputFileName,
      changed: false,
      operations: [
        { operation: "add_field", status: "field_already_exists", cardName: "舞岩", fieldName: "角色定位", existingContent: "- 角色定位：旧定位\n" }
      ]
    });
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);
  });

  it("upsert_report_section pre-scans batches before writing when a later add target exists", async () => {
    const context = makeContext();
    const outputFileName = "NPC性格与代表事件.md";
    const reportPath = path.join(context.reportsRoot, outputFileName);
    const original = "### 韩立\n\n- 核心性格：谨慎\n";
    fs.writeFileSync(reportPath, original, "utf8");

    const existingFieldResult = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [
          { operation: "add_card", cardName: "舞岩", content: "### 舞岩\n\n- 角色定位：七玄门少年。" },
          { operation: "add_field", cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新内容" }
        ]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );
    const existingFieldParsed = JSON.parse(existingFieldResult);
    expect(existingFieldParsed).toMatchObject({
      changed: false,
      operations: [{ operation: "add_field", status: "field_already_exists", cardName: "韩立", fieldName: "核心性格" }]
    });
    expect(existingFieldParsed.operations).toHaveLength(1);
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);

    const existingCardResult = await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName,
        updates: [
          { operation: "add_field", cardName: "舞岩", fieldName: "角色定位", content: "- 角色定位：七玄门少年。" },
          { operation: "add_card", cardName: "韩立", content: "### 韩立\n\n- 核心性格：新内容" }
        ]
      },
      { ...context, allowedReportFileNames: [outputFileName] }
    );
    const existingCardParsed = JSON.parse(existingCardResult);
    expect(existingCardParsed).toMatchObject({
      changed: false,
      operations: [{ operation: "add_card", status: "card_already_exists", cardName: "韩立" }]
    });
    expect(existingCardParsed.operations).toHaveLength(1);
    expect(fs.readFileSync(reportPath, "utf8")).toBe(original);
  });

  it.each([
    [{ operation: "remove_field", cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }],
    [{ operation: "add_field", cardName: "韩立", content: "- 核心性格：新" }],
    [{ operation: "replace_field", cardName: "韩立", content: "- 核心性格：新" }],
    [{ cardName: "韩立", content: "- 核心性格：新" }],
    [{ operation: "add_card", cardName: "", content: "### 韩立\n\n- 核心性格：新" }],
    [{ operation: "add_field", cardName: "韩立", fieldName: "", content: "- 核心性格：新" }],
    [{ operation: "add_card", cardName: "韩立", content: "" }]
  ])("upsert_report_section rejects invalid update arguments before field block handling: %#", async (updates) => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        { outputFileName: "丹药分析.md", updates },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
  });

  it("includes field coordinate in FIELD_NOT_FOUND errors for upsert_report_section", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "丹药分析.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新内容" }]
        },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({
      code: "CARD_NOT_FOUND",
      message: expect.stringContaining("韩立")
    });
  });

  it("does not create reportsRoot before verifying it is inside projectRoot", async () => {
    const context = makeContext();
    const outsideParent = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-outside-parent-"));
    const outsideReportsRoot = path.join(outsideParent, "new-reports-root");

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "新报告.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }]
        },
        { ...context, reportsRoot: outsideReportsRoot, allowedReportFileNames: ["新报告.md"] }
      )
    ).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "UNSAFE_PATH"
    });
    expect(fs.existsSync(outsideReportsRoot)).toBe(false);
  });

  it.skipIf(directoryLinkType === null)("rejects missing reportsRoot under a symlink parent before creating it", async () => {
    const context = makeContext();
    const outsideParent = fs.mkdtempSync(path.join(os.tmpdir(), "novel-tools-outside-symlink-parent-"));
    const linkPath = path.join(context.projectRoot, "linked-reports-parent");
    const linkedReportsRoot = path.join(linkPath, "reports");
    fs.symlinkSync(outsideParent, linkPath, directoryLinkType ?? "dir");

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "新报告.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }]
        },
        { ...context, reportsRoot: linkedReportsRoot, allowedReportFileNames: ["新报告.md"] }
      )
    ).rejects.toMatchObject({
      name: "ToolExecutionError",
      code: "UNSAFE_PATH"
    });
    expect(fs.existsSync(path.join(outsideParent, "reports"))).toBe(false);
  });

  it("rejects upsert_report_section old_string, extra fields, and unselected reports", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "丹药分析.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }],
          old_string: "旧内容"
        },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      message: expect.stringContaining("字段级更新不接受 old_string/sectionId/writeMode")
    });

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "丹药分析.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }],
          unsupported: true
        },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });

    await expect(
      executeBuiltinFileTool(
        "upsert_report_section",
        {
          outputFileName: "其他.md",
          updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：新" }]
        },
        { ...context, allowedReportFileNames: ["丹药分析.md"] }
      )
    ).rejects.toMatchObject({ code: "UNSAFE_PATH" });
  });

  it("re-reads the latest report content for consecutive upsert_report_section calls", async () => {
    const context = makeContext();
    const reportPath = path.join(context.reportsRoot, "NPC性格与代表事件.md");
    fs.writeFileSync(reportPath, "### 韩立\n- 核心性格：旧性格\n- 代表行为：旧行为\n", "utf8");

    await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName: "NPC性格与代表事件.md",
        updates: [{ cardName: "韩立", fieldName: "核心性格", content: "- 核心性格：批次 A 内容" }]
      },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );
    await executeBuiltinFileTool(
      "upsert_report_section",
      {
        outputFileName: "NPC性格与代表事件.md",
        updates: [{ cardName: "韩立", fieldName: "代表行为", content: "- 代表行为：批次 B 内容" }]
      },
      { ...context, allowedReportFileNames: ["NPC性格与代表事件.md"] }
    );

    const finalReport = fs.readFileSync(reportPath, "utf8");
    const reportReadCount = readFileMock.mock.calls.filter(([filePath]) => path.normalize(String(filePath)) === reportPath).length;
    expect(reportReadCount).toBe(2);
    expect(finalReport).toContain("批次 A 内容");
    expect(finalReport).toContain("批次 B 内容");
  });

  it.each(["../outside.md", "nested/report.md", path.resolve("outside.md")])("rejects unsafe report path %s", async (candidate) => {
    const context = makeContext();

    await expect(executeBuiltinFileTool("write_file", { path: candidate, content: "x" }, context)).rejects.toMatchObject({
      code: "UNSAFE_PATH"
    });
  });

  it.skipIf(directoryLinkType === null)("rejects writes through symlink or junction escapes", async () => {
    const context = makeContext();
    const outsideRoot = path.join(context.projectRoot, "outside");
    const linkPath = path.join(context.reportsRoot, "linked-out");
    fs.mkdirSync(outsideRoot);
    fs.symlinkSync(outsideRoot, linkPath, directoryLinkType ?? "dir");

    await expect(executeBuiltinFileTool("write_file", { path: "linked-out/逃逸.md", content: "x" }, context)).rejects.toMatchObject({
      code: "UNSAFE_PATH"
    });
  });

  it("maps edit_file replacement misses from ReportWriterError to ToolExecutionError", async () => {
    const context = makeContext();

    await expect(executeBuiltinFileTool("edit_file", { path: "丹药分析.md", old_string: "missing", new_string: "x" }, context)).rejects.toSatisfy(
      (error: unknown) => {
        expectToolExecutionErrorCode(error, "INVALID_ARGUMENTS");
        return true;
      }
    );
  });

  it("maps edit_file symlink escapes from ReportWriterError to ToolExecutionError", async () => {
    const context = makeContext();
    const outsideFile = path.join(context.projectRoot, "outside-secret.md");
    const linkPath = path.join(context.reportsRoot, "linked.md");
    fs.writeFileSync(outsideFile, "EXTERNAL_SECRET_BETA\n", "utf8");
    fs.symlinkSync(outsideFile, linkPath, "file");

    await expect(
      executeBuiltinFileTool("edit_file", { path: "linked.md", old_string: "EXTERNAL_SECRET_BETA", new_string: "x" }, context)
    ).rejects.toSatisfy(
      (error: unknown) => {
        expectToolExecutionErrorCode(error, "UNSAFE_PATH");
        return true;
      }
    );
  });

  it("maps multi_edit replacement misses from ReportWriterError to ToolExecutionError", async () => {
    const context = makeContext();

    await expect(
      executeBuiltinFileTool("multi_edit", { path: "丹药分析.md", edits: [{ old_string: "missing", new_string: "x" }] }, context)
    ).rejects.toSatisfy((error: unknown) => {
      expectToolExecutionErrorCode(error, "INVALID_ARGUMENTS");
      return true;
    });
  });
});
