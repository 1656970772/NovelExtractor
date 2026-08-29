import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChapters } from "../packages/extraction/src/chapterParser.ts";
import { decodeNovelText } from "../packages/extraction/src/textEncoding.ts";
import {
  deduplicateNovelChapters,
  normalizeChapterTitle,
  parseDeduplicateArguments
} from "./deduplicate-novel-chapters.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }))
  );
});

describe("小说章节精确去重", () => {
  it("保留原始前言，只删除标题规范化后相同且正文全等的后续章节", async () => {
    const root = await temporaryDirectory();
    const inputPath = path.join(root, "source.txt");
    const outputPath = path.join(root, "result", "deduplicated.txt");
    const sourceText = [
      "作品说明",
      "原始前言第二行",
      "",
      "第一章 开端",
      "甲正文",
      "",
      "第二章 经过",
      "乙正文",
      "",
      "第一章　开端",
      "甲正文",
      "",
      "第三章 转折",
      "丙正文",
      "",
      "第一章 开端",
      "甲正文有差异",
      ""
    ].join("\n");
    await writeFile(inputPath, sourceText, "utf8");

    const report = await deduplicateNovelChapters({ inputPath, outputPath });
    const outputBuffer = await readFile(outputPath);
    const outputText = outputBuffer.toString("utf8");
    const outputChapters = parseChapters(decodeNovelText(outputBuffer).text);

    expect(outputText.startsWith("作品说明\n原始前言第二行\n\n第一章 开端\n")).toBe(true);
    expect(outputChapters.map(({ title, content }) => ({ title, content }))).toEqual([
      { title: "第一章 开端", content: "甲正文" },
      { title: "第二章 经过", content: "乙正文" },
      { title: "第三章 转折", content: "丙正文" },
      { title: "第一章 开端", content: "甲正文有差异" }
    ]);
    expect(report.summary).toEqual({
      originalChapterCount: 5,
      outputChapterCount: 4,
      removedExactDuplicateCount: 1,
      sameTitleDifferentContentGroupCount: 1
    });
    expect(report.removed).toEqual([{
      title: "第一章　开端",
      normalizedTitle: "第一章 开端",
      originalParsedIndex: 2,
      duplicateOfParsedIndex: 0,
      contentSha256: sha256(Buffer.from("甲正文", "utf8")),
      contentUtf8Bytes: Buffer.byteLength("甲正文", "utf8")
    }]);
    expect(report.sameTitleDifferentContentGroups).toEqual([{
      normalizedTitle: "第一章 开端",
      sourceTitles: ["第一章 开端", "第一章　开端"],
      variants: [
        {
          contentSha256: sha256(Buffer.from("甲正文", "utf8")),
          contentUtf8Bytes: Buffer.byteLength("甲正文", "utf8"),
          originalParsedIndexes: [0, 2]
        },
        {
          contentSha256: sha256(Buffer.from("甲正文有差异", "utf8")),
          contentUtf8Bytes: Buffer.byteLength("甲正文有差异", "utf8"),
          originalParsedIndexes: [4]
        }
      ]
    }]);
    expect(report.source.sha256).toBe(sha256(Buffer.from(sourceText, "utf8")));
    expect(report.output.sha256).toBe(sha256(outputBuffer));
    expect((await readFile(inputPath, "utf8"))).toBe(sourceText);
  });

  it("正文存在任意内部空白差异时保留全部异文，不做模糊猜测", async () => {
    const root = await temporaryDirectory();
    const inputPath = path.join(root, "source.txt");
    const outputPath = path.join(root, "deduplicated.txt");
    await writeFile(inputPath, [
      "第一章 标题",
      "第一行\n第二行",
      "第二章 间隔",
      "正文",
      "第一章 标题",
      "第一行\n第二  行"
    ].join("\n"), "utf8");

    const report = await deduplicateNovelChapters({ inputPath, outputPath });

    expect(report.summary.removedExactDuplicateCount).toBe(0);
    expect(report.summary.sameTitleDifferentContentGroupCount).toBe(1);
    expect(parseChapters((await readFile(outputPath, "utf8"))).map((chapter) => chapter.content))
      .toEqual(["第一行\n第二行", "正文", "第一行\n第二  行"]);
  });

  it("输出再次作为输入时字节稳定，重复处理同一源时报告稳定", async () => {
    const root = await temporaryDirectory();
    const inputPath = path.join(root, "source.txt");
    const firstOutputPath = path.join(root, "first.txt");
    const secondOutputPath = path.join(root, "second.txt");
    await writeFile(inputPath, [
      "书籍前言",
      "",
      "第一章 起",
      "内容甲",
      "第二章 承",
      "内容乙",
      "第一章 起",
      "内容甲"
    ].join("\n"), "utf8");

    await deduplicateNovelChapters({ inputPath, outputPath: firstOutputPath });
    const firstOutput = await readFile(firstOutputPath);
    const firstReport = await readFile(`${firstOutputPath}.report.json`);
    await deduplicateNovelChapters({ inputPath, outputPath: firstOutputPath });
    expect((await readFile(firstOutputPath)).equals(firstOutput)).toBe(true);
    expect((await readFile(`${firstOutputPath}.report.json`)).equals(firstReport)).toBe(true);

    const secondReport = await deduplicateNovelChapters({
      inputPath: firstOutputPath,
      outputPath: secondOutputPath
    });
    expect((await readFile(secondOutputPath)).equals(firstOutput)).toBe(true);
    expect(secondReport.summary.removedExactDuplicateCount).toBe(0);
  });

  it("拒绝直接路径、硬链接覆盖源文件及输出/报告别名冲突", async () => {
    const root = await temporaryDirectory();
    const inputPath = path.join(root, "source.txt");
    const hardlinkPath = path.join(root, "hardlink.txt");
    const outputPath = path.join(root, "output.txt");
    const reportPath = path.join(root, "report.json");
    await writeFile(inputPath, "第一章 标题\n正文", "utf8");
    await link(inputPath, hardlinkPath);

    await expect(deduplicateNovelChapters({ inputPath, outputPath: inputPath }))
      .rejects.toMatchObject({ code: "SOURCE_OUTPUT_COLLISION" });
    await expect(deduplicateNovelChapters({ inputPath, outputPath: hardlinkPath }))
      .rejects.toMatchObject({ code: "SOURCE_OUTPUT_COLLISION" });

    await writeFile(outputPath, "先前输出", "utf8");
    await link(outputPath, reportPath);
    await expect(deduplicateNovelChapters({ inputPath, outputPath, reportPath }))
      .rejects.toMatchObject({ code: "OUTPUT_REPORT_COLLISION" });
  });

  it("解码或解析失败时不产生输出和报告", async () => {
    const root = await temporaryDirectory();
    const inputPath = path.join(root, "source.txt");
    const outputPath = path.join(root, "result.txt");
    await writeFile(inputPath, "这是一段没有章节标题的普通正文。", "utf8");

    await expect(deduplicateNovelChapters({ inputPath, outputPath }))
      .rejects.toMatchObject({ code: "CHAPTER_PARSE_FAILED" });
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(`${outputPath}.report.json`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("标题规范化和 CLI 参数解析均保持保守、显式", () => {
    expect(normalizeChapterTitle("  Ｃｈａｐｔｅｒ　１  开始 ")).toBe("Chapter 1 开始");
    expect(normalizeChapterTitle("Chapter 1 开始")).not.toBe(
      normalizeChapterTitle("chapter 1 开始")
    );
    expect(parseDeduplicateArguments([
      "--input", "source.txt",
      "--output", "result.txt",
      "--report", "result.json"
    ])).toEqual({
      inputPath: "source.txt",
      outputPath: "result.txt",
      reportPath: "result.json",
      help: false
    });
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "novel-exact-deduper-"));
  temporaryDirectories.push(directory);
  return directory;
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
