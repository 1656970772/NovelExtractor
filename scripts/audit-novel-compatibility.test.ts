import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NOVEL_AUDIT_THRESHOLDS,
  auditNovelDirectory,
  auditParsedChapters,
  parseAuditArguments,
  type NovelAuditThresholds
} from "./audit-novel-compatibility.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("小说原文兼容性审计", () => {
  it("递归扫描 txt 并调用真实解码和分章入口", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "novel-audit-"));
    temporaryDirectories.push(directory);
    await mkdir(path.join(directory, "nested"));
    await writeFile(
      path.join(directory, "nested", "示例.TXT"),
      "第1章 开始\n这是第一章足够长的正文。\n第2章 继续\n这是第二章足够长的正文。",
      "utf8"
    );
    await writeFile(path.join(directory, "ignored.md"), "第1章 不应扫描", "utf8");

    const audit = await auditNovelDirectory(directory, thresholds({
      minChapters: 2,
      shortChapterChars: 5
    }));

    expect(audit.ok, JSON.stringify(audit, null, 2)).toBe(true);
    expect(audit.summary).toEqual({ files: 1, passed: 1, failed: 0, errors: 0 });
    expect(audit.books[0]).toMatchObject({
      file: "nested/示例.TXT",
      status: "pass",
      encoding: "utf-8",
      metrics: {
        chapters: 2,
        emptyChapters: 0,
        shortChapters: 0
      }
    });
  });

  it("统计空章、短章、重复标题及两类标题异常", () => {
    const audit = auditParsedChapters(
      [
        { index: 0, title: "第一章 重复", content: "" },
        { index: 1, title: "第一章 重复", content: "短" },
        { index: 2, title: `第二章 ${"长".repeat(101)}`, content: "正常正文足够长" },
        { index: 3, title: "第一部 这其实是一句正文…… · 第三章", content: "正常正文足够长" },
        { index: 4, title: "第六卷：成道！ · 第四章", content: "合法短卷名不应误报" }
      ],
      200,
      180,
      thresholds({
        shortChapterChars: 5,
        maxTitleChars: 100,
        maxSectionPrefixChars: 20,
        maxEmptyRate: 0,
        maxShortRate: 0,
        maxDuplicateRate: 0,
        maxTitleAnomalyRate: 0
      })
    );

    expect(audit.status).toBe("fail");
    expect(audit.metrics).toMatchObject({
      chapters: 5,
      emptyChapters: 1,
      shortChapters: 1,
      duplicateTitles: 1,
      titleAnomalies: 2,
      titleAnomalyTypes: {
        overlong: 1,
        suspectedProsePrefix: 1
      }
    });
    expect(audit.failures?.map((failure) => failure.code)).toEqual([
      "EMPTY_RATE_EXCEEDED",
      "SHORT_RATE_EXCEEDED",
      "DUPLICATE_RATE_EXCEEDED",
      "TITLE_ANOMALY_RATE_EXCEEDED"
    ]);
    expect(audit.duplicateTitleExamples).toEqual([{ title: "第一章 重复", count: 2 }]);
  });

  it("解析可配置阈值并拒绝非法比例", () => {
    expect(parseAuditArguments([
      "--input",
      "books",
      "--min-chapters",
      "10",
      "--max-empty-rate",
      "0.02"
    ])).toMatchObject({
      inputDirectory: "books",
      thresholds: { minChapters: 10, maxEmptyRate: 0.02 }
    });
    expect(() => parseAuditArguments(["--max-short-rate", "1.1"])).toThrow(
      "--max-short-rate 必须是 0 到 1 之间的数字"
    );
  });

  it("空目录给出可用于验收的失败状态", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "novel-audit-empty-"));
    temporaryDirectories.push(directory);

    const audit = await auditNovelDirectory(directory);

    expect(audit.ok).toBe(false);
    expect(audit.issues).toEqual(["NO_TEXT_FILES"]);
  });
});

function thresholds(overrides: Partial<NovelAuditThresholds>): NovelAuditThresholds {
  return { ...DEFAULT_NOVEL_AUDIT_THRESHOLDS, ...overrides };
}
