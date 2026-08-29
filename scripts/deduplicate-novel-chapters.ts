import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  isChapterHeading,
  parseChapters,
  type ParsedChapter
} from "../packages/extraction/src/chapterParser.ts";
import {
  decodeNovelText,
  type NovelTextEncoding
} from "../packages/extraction/src/textEncoding.ts";

export interface DeduplicateNovelChaptersOptions {
  inputPath: string;
  outputPath: string;
  reportPath?: string;
}

export interface ParsedDeduplicateArguments {
  inputPath?: string;
  outputPath?: string;
  reportPath?: string;
  help: boolean;
}

export interface RemovedExactChapterDuplicate {
  title: string;
  normalizedTitle: string;
  originalParsedIndex: number;
  duplicateOfParsedIndex: number;
  contentSha256: string;
  contentUtf8Bytes: number;
}

export interface SameTitleContentVariant {
  contentSha256: string;
  contentUtf8Bytes: number;
  originalParsedIndexes: number[];
}

export interface SameTitleDifferentContentGroup {
  normalizedTitle: string;
  sourceTitles: string[];
  variants: SameTitleContentVariant[];
}

export interface ExactChapterDeduplicationReport {
  schemaVersion: 1;
  operation: "exact-deduplicate-novel-chapters";
  source: {
    path: string;
    sha256: string;
    bytes: number;
    encoding: NovelTextEncoding;
  };
  output: {
    path: string;
    sha256: string;
    bytes: number;
    encoding: "utf-8";
    bom: null;
  };
  reportPath: string;
  comparison: {
    titleNormalization: "Unicode NFKC, collapse whitespace, trim, case-sensitive";
    contentEquality: "exact ParsedChapter.content string and UTF-8 bytes";
    hashAlgorithm: "sha256";
    parsedIndexBase: 0;
  };
  preface: {
    preserved: boolean;
    sha256: string;
    utf8Bytes: number;
  };
  summary: {
    originalChapterCount: number;
    outputChapterCount: number;
    removedExactDuplicateCount: number;
    sameTitleDifferentContentGroupCount: number;
  };
  removed: RemovedExactChapterDuplicate[];
  sameTitleDifferentContentGroups: SameTitleDifferentContentGroup[];
}

interface ContentVariantAccumulator {
  content: string;
  contentSha256: string;
  contentUtf8Bytes: number;
  firstParsedIndex: number;
  originalParsedIndexes: number[];
}

interface TitleAccumulator {
  sourceTitles: Set<string>;
  variantsByHash: Map<string, ContentVariantAccumulator[]>;
  variants: ContentVariantAccumulator[];
}

interface DeduplicatedChapterSequence {
  retained: ParsedChapter[];
  removed: RemovedExactChapterDuplicate[];
  sameTitleDifferentContentGroups: SameTitleDifferentContentGroup[];
}

export function parseDeduplicateArguments(
  argv: readonly string[]
): ParsedDeduplicateArguments {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let reportPath: string | undefined;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") {
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (!["--input", "--output", "--report"].includes(argument)) {
      throw new Error(`未知参数：${argument}`);
    }

    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${argument} 缺少参数值`);
    }
    if (argument === "--input") {
      inputPath = value;
    } else if (argument === "--output") {
      outputPath = value;
    } else {
      reportPath = value;
    }
    index += 1;
  }

  return { inputPath, outputPath, reportPath, help };
}

/**
 * 对 parseChapters 的结果做保守、精确去重，并写入独立 UTF-8 文件。
 *
 * 只有规范化标题相同、ParsedChapter.content 字符串全等的后续章节才会删除。
 * 不执行相似度匹配、正文修复或按书名定制规则。
 */
export async function deduplicateNovelChapters(
  options: DeduplicateNovelChaptersOptions
): Promise<ExactChapterDeduplicationReport> {
  const inputPath = path.resolve(options.inputPath);
  const outputPath = path.resolve(options.outputPath);
  const reportPath = path.resolve(options.reportPath ?? `${outputPath}.report.json`);

  const inputStats = await stat(inputPath);
  if (!inputStats.isFile()) {
    throw createCodedError("INVALID_INPUT_TYPE", "输入必须是单个普通文本文件");
  }
  if (path.extname(inputPath).toLocaleLowerCase() !== ".txt") {
    throw createCodedError("INVALID_INPUT_EXTENSION", "输入必须是 .txt 文本文件");
  }
  if (samePath(inputPath, outputPath)) {
    throw createCodedError("SOURCE_OUTPUT_COLLISION", "输出文件不能覆盖输入源");
  }
  if (samePath(inputPath, reportPath)) {
    throw createCodedError("SOURCE_REPORT_COLLISION", "报告文件不能覆盖输入源");
  }
  if (samePath(outputPath, reportPath)) {
    throw createCodedError("OUTPUT_REPORT_COLLISION", "输出文件与报告文件不能相同");
  }

  const sourceBuffer = await readFile(inputPath);
  const decoded = decodeNovelText(sourceBuffer);
  const chapters = parseChapters(decoded.text);
  const preface = extractOriginalPreface(decoded.text);
  const deduplicated = buildExactDeduplicatedSequence(chapters);
  const outputText = serializeChapterSequence(preface, deduplicated.retained);
  const outputBuffer = Buffer.from(outputText, "utf8");

  assertOutputCanBeParsed(outputBuffer, preface, deduplicated.retained);
  await assertSafeTargets(inputPath, outputPath, reportPath);

  const report: ExactChapterDeduplicationReport = {
    schemaVersion: 1,
    operation: "exact-deduplicate-novel-chapters",
    source: {
      path: inputPath,
      sha256: sha256(sourceBuffer),
      bytes: sourceBuffer.byteLength,
      encoding: decoded.encoding
    },
    output: {
      path: outputPath,
      sha256: sha256(outputBuffer),
      bytes: outputBuffer.byteLength,
      encoding: "utf-8",
      bom: null
    },
    reportPath,
    comparison: {
      titleNormalization: "Unicode NFKC, collapse whitespace, trim, case-sensitive",
      contentEquality: "exact ParsedChapter.content string and UTF-8 bytes",
      hashAlgorithm: "sha256",
      parsedIndexBase: 0
    },
    preface: {
      preserved: preface.length > 0,
      sha256: sha256(Buffer.from(preface, "utf8")),
      utf8Bytes: Buffer.byteLength(preface, "utf8")
    },
    summary: {
      originalChapterCount: chapters.length,
      outputChapterCount: deduplicated.retained.length,
      removedExactDuplicateCount: deduplicated.removed.length,
      sameTitleDifferentContentGroupCount:
        deduplicated.sameTitleDifferentContentGroups.length
    },
    removed: deduplicated.removed,
    sameTitleDifferentContentGroups:
      deduplicated.sameTitleDifferentContentGroups
  };

  await writeFile(outputPath, outputBuffer);
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

export function normalizeChapterTitle(title: string): string {
  return title.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function buildExactDeduplicatedSequence(
  chapters: readonly ParsedChapter[]
): DeduplicatedChapterSequence {
  const retained: ParsedChapter[] = [];
  const removed: RemovedExactChapterDuplicate[] = [];
  const titleAccumulators = new Map<string, TitleAccumulator>();

  for (const chapter of chapters) {
    const normalizedTitle = normalizeChapterTitle(chapter.title);
    const contentBuffer = Buffer.from(chapter.content, "utf8");
    const contentSha256 = sha256(contentBuffer);
    const titleAccumulator = titleAccumulators.get(normalizedTitle) ?? {
      sourceTitles: new Set<string>(),
      variantsByHash: new Map<string, ContentVariantAccumulator[]>(),
      variants: []
    };
    titleAccumulators.set(normalizedTitle, titleAccumulator);
    titleAccumulator.sourceTitles.add(chapter.title);

    const hashVariants = titleAccumulator.variantsByHash.get(contentSha256) ?? [];
    titleAccumulator.variantsByHash.set(contentSha256, hashVariants);
    const exactVariant = hashVariants.find((variant) => variant.content === chapter.content);
    if (exactVariant) {
      exactVariant.originalParsedIndexes.push(chapter.index);
      removed.push({
        title: chapter.title,
        normalizedTitle,
        originalParsedIndex: chapter.index,
        duplicateOfParsedIndex: exactVariant.firstParsedIndex,
        contentSha256,
        contentUtf8Bytes: contentBuffer.byteLength
      });
      continue;
    }

    const newVariant: ContentVariantAccumulator = {
      content: chapter.content,
      contentSha256,
      contentUtf8Bytes: contentBuffer.byteLength,
      firstParsedIndex: chapter.index,
      originalParsedIndexes: [chapter.index]
    };
    hashVariants.push(newVariant);
    titleAccumulator.variants.push(newVariant);
    retained.push(chapter);
  }

  const sameTitleDifferentContentGroups = Array.from(titleAccumulators.entries())
    .filter(([, accumulator]) => accumulator.variants.length > 1)
    .map(([normalizedTitle, accumulator]) => ({
      normalizedTitle,
      sourceTitles: Array.from(accumulator.sourceTitles),
      variants: accumulator.variants.map((variant) => ({
        contentSha256: variant.contentSha256,
        contentUtf8Bytes: variant.contentUtf8Bytes,
        originalParsedIndexes: variant.originalParsedIndexes
      }))
    }));

  return { retained, removed, sameTitleDifferentContentGroups };
}

function extractOriginalPreface(text: string): string {
  let lineStart = 0;
  while (lineStart <= text.length) {
    const lineEnd = text.indexOf("\n", lineStart);
    const line = lineEnd === -1 ? text.slice(lineStart) : text.slice(lineStart, lineEnd);
    if (isChapterHeading(line)) {
      return text.slice(0, lineStart);
    }
    if (lineEnd === -1) {
      break;
    }
    lineStart = lineEnd + 1;
  }
  return "";
}

function serializeChapterSequence(
  preface: string,
  chapters: readonly ParsedChapter[]
): string {
  const chapterText = chapters
    .map((chapter) => chapter.content.length > 0
      ? `${chapter.title}\n${chapter.content}`
      : chapter.title)
    .join("\n\n");
  return `${preface}${chapterText}\n`;
}

function assertOutputCanBeParsed(
  outputBuffer: Buffer,
  expectedPreface: string,
  expectedChapters: readonly ParsedChapter[]
): void {
  const decoded = decodeNovelText(outputBuffer);
  if (decoded.encoding !== "utf-8") {
    throw createCodedError(
      "OUTPUT_DECODING_MISMATCH",
      "去重结果无法被项目解码器按无 BOM UTF-8 读取"
    );
  }
  if (extractOriginalPreface(decoded.text) !== expectedPreface) {
    throw createCodedError("OUTPUT_PREFACE_MISMATCH", "去重结果未原样保留前言");
  }

  const reparsed = parseChapters(decoded.text);
  if (
    reparsed.length !== expectedChapters.length ||
    reparsed.some((chapter, index) =>
      chapter.title !== expectedChapters[index].title ||
      chapter.content !== expectedChapters[index].content
    )
  ) {
    throw createCodedError(
      "OUTPUT_REPARSE_MISMATCH",
      "去重结果再次解析后与预期章节序列不一致；未写入任何结果"
    );
  }
}

async function assertSafeTargets(
  inputPath: string,
  outputPath: string,
  reportPath: string
): Promise<void> {
  const realInputPath = await realpath(inputPath);
  await Promise.all([
    mkdir(path.dirname(outputPath), { recursive: true }),
    mkdir(path.dirname(reportPath), { recursive: true })
  ]);
  const [realOutputParent, realReportParent] = await Promise.all([
    realpath(path.dirname(outputPath)),
    realpath(path.dirname(reportPath))
  ]);
  const effectiveOutputPath = path.join(realOutputParent, path.basename(outputPath));
  const effectiveReportPath = path.join(realReportParent, path.basename(reportPath));
  if (samePath(effectiveOutputPath, effectiveReportPath)) {
    throw createCodedError(
      "OUTPUT_REPORT_COLLISION",
      "输出文件与报告文件不能指向同一目标"
    );
  }

  await Promise.all([
    assertSafeTarget(inputPath, realInputPath, outputPath, "OUTPUT"),
    assertSafeTarget(inputPath, realInputPath, reportPath, "REPORT")
  ]);

  const [existingOutput, existingReport] = await Promise.all([
    optionalLstat(outputPath),
    optionalLstat(reportPath)
  ]);
  if (existingOutput && existingReport) {
    const [outputStats, reportStats] = await Promise.all([
      stat(outputPath),
      stat(reportPath)
    ]);
    if (outputStats.dev === reportStats.dev && outputStats.ino === reportStats.ino) {
      throw createCodedError(
        "OUTPUT_REPORT_COLLISION",
        "输出文件与报告文件不能通过硬链接指向同一目标"
      );
    }
  }
}

async function assertSafeTarget(
  inputPath: string,
  realInputPath: string,
  targetPath: string,
  kind: "OUTPUT" | "REPORT"
): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const realParent = await realpath(path.dirname(targetPath));
  const effectiveTarget = path.join(realParent, path.basename(targetPath));
  if (samePath(realInputPath, effectiveTarget)) {
    throw createCodedError(`SOURCE_${kind}_COLLISION`, "目标文件不能覆盖输入源");
  }

  const existing = await optionalLstat(targetPath);
  if (existing?.isSymbolicLink()) {
    throw createCodedError(`${kind}_SYMLINK_REJECTED`, "拒绝写入符号链接目标");
  }
  if (existing) {
    const [sourceStats, targetStats] = await Promise.all([
      stat(inputPath),
      stat(targetPath)
    ]);
    if (sourceStats.dev === targetStats.dev && sourceStats.ino === targetStats.ino) {
      throw createCodedError(`SOURCE_${kind}_COLLISION`, "目标文件与输入源指向同一文件");
    }
  }
}

async function optionalLstat(
  filePath: string
): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function createCodedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase() === normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}
