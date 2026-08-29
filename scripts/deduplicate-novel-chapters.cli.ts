#!/usr/bin/env node
import process from "node:process";
import {
  deduplicateNovelChapters,
  parseDeduplicateArguments
} from "./deduplicate-novel-chapters.ts";

const HELP = `用法：
  pnpm dedupe:novel -- \\
    --input <单个小说.txt> --output <独立输出.txt> [--report <报告.json>]

说明：
  显式 opt-in 的章节精确去重工具，绝不覆盖输入源。
  使用项目 decoder 和 parseChapters 生成规范化章节序列；仅删除规范化标题相同且
  ParsedChapter.content 字符串完全相同的后续章节。同名但正文有任何差异时全部保留。
  输出为无 BOM UTF-8，并保留第一个可识别标题之前的原始前言。

参数：
  --input <path>    必填，单个可被项目 decoder/parser 读取的文本文件
  --output <path>   必填，独立输出文件；不能与输入源相同
  --report <path>   JSON 报告（默认 <output>.report.json）
  --help, -h        显示帮助

退出码：
  0  去重输出和报告均成功写入
  2  参数、解码、解析、安全校验或写入失败
`;

export async function runDeduplicateNovelChaptersCli(
  argv: readonly string[]
): Promise<number> {
  let parsed;
  try {
    parsed = parseDeduplicateArguments(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!parsed.inputPath || !parsed.outputPath) {
    process.stderr.write(`必须同时提供 --input 和 --output。\n\n${HELP}`);
    return 2;
  }

  try {
    const report = await deduplicateNovelChapters({
      inputPath: parsed.inputPath,
      outputPath: parsed.outputPath,
      reportPath: parsed.reportPath
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown };
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: typeof record.code === "string"
        ? record.code
        : "EXACT_CHAPTER_DEDUPLICATION_FAILED",
      message: typeof record.message === "string" ? record.message : String(error)
    })}\n`);
    return 2;
  }
}

process.exitCode = await runDeduplicateNovelChaptersCli(process.argv.slice(2));
