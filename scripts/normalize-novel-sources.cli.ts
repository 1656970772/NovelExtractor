#!/usr/bin/env node
import process from "node:process";
import {
  DEFAULT_MISSING_CHARACTER_MARKER,
  normalizeNovelSources,
  parseNormalizeArguments
} from "./normalize-novel-sources.ts";

const HELP = `用法：
  pnpm normalize:novels -- \\
    --input <小说文件或目录> --output <独立输出目录> [选项]

说明：
  文件输入会处理该文件；目录输入会递归处理 .txt 文件。
  绝不覆盖源文件，只将真实 U+FFFD 替换为显式缺字标记，并输出为无 BOM UTF-8。
  默认在输出目录写入 deterministic JSON manifest，重复运行的输出与 manifest 稳定。

参数：
  --input <path>       必填，小说文件或目录
  --output <path>      必填，独立输出目录；目录输入时不能位于输入目录内
  --marker <text>      U+FFFD 的替换标记（默认 ${DEFAULT_MISSING_CHARACTER_MARKER}）
  --manifest <path>    manifest 路径（默认 <output>/normalization-manifest.json）
  --help, -h           显示帮助

退出码：
  0  所有源均成功输出
  1  没有找到 .txt，或至少一个源处理失败
  2  参数、输入或安全路径校验失败
`;

export async function runNormalizeCli(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseNormalizeArguments(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!parsed.inputPath || !parsed.outputDirectory) {
    process.stderr.write(`必须同时提供 --input 和 --output。\n\n${HELP}`);
    return 2;
  }

  try {
    const manifest = await normalizeNovelSources({
      inputPath: parsed.inputPath,
      outputDirectory: parsed.outputDirectory,
      replacementMarker: parsed.replacementMarker,
      manifestPath: parsed.manifestPath
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return manifest.ok ? 0 : 1;
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown };
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: typeof record.code === "string" ? record.code : "NOVEL_SOURCE_NORMALIZATION_FAILED",
      message: typeof record.message === "string" ? record.message : String(error)
    })}\n`);
    return 2;
  }
}

process.exitCode = await runNormalizeCli(process.argv.slice(2));
