#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  DEFAULT_CHAPTER_PARSER_OPTIONS,
  parseChapters,
  type ParsedChapter
} from "../packages/extraction/src/chapterParser.ts";
import {
  decodeNovelText,
  type NovelTextEncoding
} from "../packages/extraction/src/textEncoding.ts";

export interface NovelAuditThresholds {
  minChapters: number;
  shortChapterChars: number;
  maxTitleChars: number;
  maxSectionPrefixChars: number;
  maxEmptyRate: number;
  maxShortRate: number;
  maxDuplicateRate: number;
  maxTitleAnomalyRate: number;
  maxExamples: number;
}

export const DEFAULT_NOVEL_AUDIT_THRESHOLDS: Readonly<NovelAuditThresholds> = Object.freeze({
  minChapters: 1,
  shortChapterChars: 100,
  maxTitleChars: 80,
  maxSectionPrefixChars: 40,
  maxEmptyRate: 0.05,
  maxShortRate: 0.25,
  maxDuplicateRate: 0.05,
  maxTitleAnomalyRate: 0.05,
  maxExamples: 5
});

export type NovelAuditStatus = "pass" | "fail" | "error";
export type TitleAnomalyReason = "overlong" | "suspected-prose-prefix";

export interface AuditFailure {
  code:
    | "TOO_FEW_CHAPTERS"
    | "EMPTY_RATE_EXCEEDED"
    | "SHORT_RATE_EXCEEDED"
    | "DUPLICATE_RATE_EXCEEDED"
    | "TITLE_ANOMALY_RATE_EXCEEDED";
  actual: number;
  limit: number;
}

export interface DuplicateTitleExample {
  title: string;
  count: number;
}

export interface TitleAnomalyExample {
  chapterIndex: number;
  title: string;
  reasons: TitleAnomalyReason[];
}

export interface NovelAuditMetrics {
  bytes: number;
  characters: number;
  chapters: number;
  emptyChapters: number;
  emptyRate: number;
  shortChapters: number;
  shortRate: number;
  duplicateTitles: number;
  duplicateRate: number;
  titleAnomalies: number;
  titleAnomalyRate: number;
  titleAnomalyTypes: {
    overlong: number;
    suspectedProsePrefix: number;
  };
}

export interface NovelAuditFileResult {
  file: string;
  status: NovelAuditStatus;
  encoding?: NovelTextEncoding;
  metrics?: NovelAuditMetrics;
  failures?: AuditFailure[];
  duplicateTitleExamples?: DuplicateTitleExample[];
  titleAnomalyExamples?: TitleAnomalyExample[];
  error?: {
    code: string;
    message: string;
  };
}

export interface NovelDirectoryAudit {
  ok: boolean;
  inputDirectory: string;
  thresholds: NovelAuditThresholds;
  summary: {
    files: number;
    passed: number;
    failed: number;
    errors: number;
  };
  issues: string[];
  books: NovelAuditFileResult[];
}

interface ParsedArguments {
  inputDirectory?: string;
  thresholds: NovelAuditThresholds;
  help: boolean;
}

const HELP = `用法：
  pnpm audit:novels -- --input <小说目录> [阈值参数]

说明：
  递归扫描目录中的 .txt 文件，使用项目真实的 decodeNovelText + parseChapters，
  将每本小说的编码、章节数及质量指标以 JSON 输出到标准输出。不会修改原文。

参数：
  --input <path>                    必填，待审计目录
  --min-chapters <整数>             最少章节数（默认 1）
  --short-chapter-chars <整数>      非空短章字符阈值（默认 100）
  --max-title-chars <整数>          过长标题字符阈值（默认 80）
  --max-section-prefix-chars <整数> 疑似正文卷名前缀长度阈值（默认 40）
  --max-empty-rate <0..1>           最大空章率（默认 0.05）
  --max-short-rate <0..1>           最大短章率（默认 0.25）
  --max-duplicate-rate <0..1>       最大重复标题率（默认 0.05）
  --max-title-anomaly-rate <0..1>   最大异常标题率（默认 0.05）
  --max-examples <整数>             每类最多输出的样例数（默认 5）
  --help, -h                        显示帮助

退出码：
  0  全部文件通过
  1  空目录、文件处理错误或至少一本小说超过阈值
  2  参数或输入目录无效
`;

const INTEGER_ARGUMENTS: Readonly<Record<string, keyof NovelAuditThresholds>> = Object.freeze({
  "--min-chapters": "minChapters",
  "--short-chapter-chars": "shortChapterChars",
  "--max-title-chars": "maxTitleChars",
  "--max-section-prefix-chars": "maxSectionPrefixChars",
  "--max-examples": "maxExamples"
});

const RATE_ARGUMENTS: Readonly<Record<string, keyof NovelAuditThresholds>> = Object.freeze({
  "--max-empty-rate": "maxEmptyRate",
  "--max-short-rate": "maxShortRate",
  "--max-duplicate-rate": "maxDuplicateRate",
  "--max-title-anomaly-rate": "maxTitleAnomalyRate"
});

export function parseAuditArguments(argv: readonly string[]): ParsedArguments {
  const thresholds = { ...DEFAULT_NOVEL_AUDIT_THRESHOLDS };
  let inputDirectory: string | undefined;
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

    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} 缺少参数值`);
    }

    if (argument === "--input") {
      inputDirectory = value;
    } else if (argument in INTEGER_ARGUMENTS) {
      thresholds[INTEGER_ARGUMENTS[argument]] = parseNonNegativeInteger(argument, value);
    } else if (argument in RATE_ARGUMENTS) {
      thresholds[RATE_ARGUMENTS[argument]] = parseRate(argument, value);
    } else {
      throw new Error(`未知参数：${argument}`);
    }
    index += 1;
  }

  if (thresholds.maxTitleChars === 0 || thresholds.maxSectionPrefixChars === 0) {
    throw new Error("标题长度阈值必须大于 0");
  }

  return { inputDirectory, thresholds, help };
}

export async function auditNovelDirectory(
  inputDirectory: string,
  thresholds: NovelAuditThresholds = { ...DEFAULT_NOVEL_AUDIT_THRESHOLDS }
): Promise<NovelDirectoryAudit> {
  const absoluteInputDirectory = path.resolve(inputDirectory);
  const files = await findTextFiles(absoluteInputDirectory);
  const books: NovelAuditFileResult[] = [];

  for (const absoluteFilePath of files) {
    const relativeFilePath = normalizeRelativePath(path.relative(absoluteInputDirectory, absoluteFilePath));
    books.push(await auditNovelFile(absoluteFilePath, relativeFilePath, thresholds));
  }

  const summary = {
    files: books.length,
    passed: books.filter((book) => book.status === "pass").length,
    failed: books.filter((book) => book.status === "fail").length,
    errors: books.filter((book) => book.status === "error").length
  };
  const issues = books.length === 0 ? ["NO_TEXT_FILES"] : [];

  return {
    ok: issues.length === 0 && summary.failed === 0 && summary.errors === 0,
    inputDirectory: absoluteInputDirectory,
    thresholds: { ...thresholds },
    summary,
    issues,
    books
  };
}

export function auditParsedChapters(
  chapters: readonly ParsedChapter[],
  bytes: number,
  characters: number,
  thresholds: NovelAuditThresholds
): Pick<
  NovelAuditFileResult,
  "status" | "metrics" | "failures" | "duplicateTitleExamples" | "titleAnomalyExamples"
> {
  const emptyChapters = chapters.filter((chapter) => chapter.content.trim().length === 0).length;
  const shortChapters = chapters.filter((chapter) => {
    const length = chapter.content.trim().length;
    return length > 0 && length < thresholds.shortChapterChars;
  }).length;
  const duplicateTitles = findDuplicateTitles(chapters);
  const duplicateTitleCount = duplicateTitles.reduce((sum, item) => sum + item.count - 1, 0);
  const titleAnomalies = chapters
    .map((chapter) => ({
      chapterIndex: chapter.index,
      title: chapter.title,
      reasons: classifyTitleAnomalies(chapter.title, thresholds)
    }))
    .filter((item) => item.reasons.length > 0);
  const metrics: NovelAuditMetrics = {
    bytes,
    characters,
    chapters: chapters.length,
    emptyChapters,
    emptyRate: ratio(emptyChapters, chapters.length),
    shortChapters,
    shortRate: ratio(shortChapters, chapters.length),
    duplicateTitles: duplicateTitleCount,
    duplicateRate: ratio(duplicateTitleCount, chapters.length),
    titleAnomalies: titleAnomalies.length,
    titleAnomalyRate: ratio(titleAnomalies.length, chapters.length),
    titleAnomalyTypes: {
      overlong: titleAnomalies.filter((item) => item.reasons.includes("overlong")).length,
      suspectedProsePrefix: titleAnomalies.filter((item) =>
        item.reasons.includes("suspected-prose-prefix")
      ).length
    }
  };
  const failures = evaluateFailures(metrics, thresholds);

  return {
    status: failures.length === 0 ? "pass" : "fail",
    metrics,
    ...(failures.length > 0 ? { failures } : {}),
    ...(duplicateTitles.length > 0
      ? { duplicateTitleExamples: duplicateTitles.slice(0, thresholds.maxExamples) }
      : {}),
    ...(titleAnomalies.length > 0
      ? { titleAnomalyExamples: titleAnomalies.slice(0, thresholds.maxExamples) }
      : {})
  };
}

async function auditNovelFile(
  absoluteFilePath: string,
  relativeFilePath: string,
  thresholds: NovelAuditThresholds
): Promise<NovelAuditFileResult> {
  try {
    const input = await readFile(absoluteFilePath);
    const decoded = decodeNovelText(input);
    const chapters = parseChapters(decoded.text);
    return {
      file: relativeFilePath,
      encoding: decoded.encoding,
      ...auditParsedChapters(chapters, input.byteLength, decoded.text.length, thresholds)
    };
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown };
    return {
      file: relativeFilePath,
      status: "error",
      error: {
        code: typeof record.code === "string" ? record.code : "NOVEL_AUDIT_FILE_FAILED",
        message: typeof record.message === "string" ? record.message : String(error)
      }
    };
  }
}

async function findTextFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await findTextFiles(entryPath));
    } else if (entry.isFile() && path.extname(entry.name).toLocaleLowerCase() === ".txt") {
      files.push(entryPath);
    }
  }
  return files.sort((left, right) => left.localeCompare(right, "zh-CN"));
}

function findDuplicateTitles(chapters: readonly ParsedChapter[]): DuplicateTitleExample[] {
  const titles = new Map<string, { title: string; count: number }>();
  for (const chapter of chapters) {
    const normalizedTitle = chapter.title.normalize("NFKC").replace(/\s+/gu, " ").trim();
    const existing = titles.get(normalizedTitle);
    if (existing) {
      existing.count += 1;
    } else {
      titles.set(normalizedTitle, { title: chapter.title, count: 1 });
    }
  }
  return [...titles.values()]
    .filter((item) => item.count > 1)
    .sort((left, right) => right.count - left.count || left.title.localeCompare(right.title, "zh-CN"));
}

function classifyTitleAnomalies(
  title: string,
  thresholds: NovelAuditThresholds
): TitleAnomalyReason[] {
  const reasons: TitleAnomalyReason[] = [];
  if (title.length > thresholds.maxTitleChars) {
    reasons.push("overlong");
  }

  const separator = DEFAULT_CHAPTER_PARSER_OPTIONS.sectionTitleSeparator;
  const separatorIndex = title.indexOf(separator);
  if (separatorIndex >= 0) {
    const sectionPrefix = title.slice(0, separatorIndex).trim();
    const hasMultiplePrefixes = title.indexOf(separator, separatorIndex + separator.length) >= 0;
    const hasProsePunctuation = /[，。！？；…]/u.test(sectionPrefix);
    const prosePunctuationMinimumLength = Math.max(
      12,
      Math.floor(thresholds.maxSectionPrefixChars / 2)
    );
    if (
      sectionPrefix.length > thresholds.maxSectionPrefixChars ||
      (hasProsePunctuation && sectionPrefix.length > prosePunctuationMinimumLength) ||
      hasMultiplePrefixes
    ) {
      reasons.push("suspected-prose-prefix");
    }
  }
  return reasons;
}

function evaluateFailures(
  metrics: NovelAuditMetrics,
  thresholds: NovelAuditThresholds
): AuditFailure[] {
  const failures: AuditFailure[] = [];
  if (metrics.chapters < thresholds.minChapters) {
    failures.push({ code: "TOO_FEW_CHAPTERS", actual: metrics.chapters, limit: thresholds.minChapters });
  }
  appendRateFailure(failures, "EMPTY_RATE_EXCEEDED", metrics.emptyRate, thresholds.maxEmptyRate);
  appendRateFailure(failures, "SHORT_RATE_EXCEEDED", metrics.shortRate, thresholds.maxShortRate);
  appendRateFailure(
    failures,
    "DUPLICATE_RATE_EXCEEDED",
    metrics.duplicateRate,
    thresholds.maxDuplicateRate
  );
  appendRateFailure(
    failures,
    "TITLE_ANOMALY_RATE_EXCEEDED",
    metrics.titleAnomalyRate,
    thresholds.maxTitleAnomalyRate
  );
  return failures;
}

function appendRateFailure(
  failures: AuditFailure[],
  code: AuditFailure["code"],
  actual: number,
  limit: number
): void {
  if (actual > limit) {
    failures.push({ code, actual, limit });
  }
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Number((numerator / denominator).toFixed(6));
}

function parseNonNegativeInteger(argument: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${argument} 必须是非负整数`);
  }
  return parsed;
}

function parseRate(argument: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${argument} 必须是 0 到 1 之间的数字`);
  }
  return parsed;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export async function runAuditCli(argv: readonly string[]): Promise<number> {
  let parsed: ParsedArguments;
  try {
    parsed = parseAuditArguments(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!parsed.inputDirectory) {
    process.stderr.write(`必须提供 --input。\n\n${HELP}`);
    return 2;
  }

  try {
    const audit = await auditNovelDirectory(parsed.inputDirectory, parsed.thresholds);
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
    return audit.ok ? 0 : 1;
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown };
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: typeof record.code === "string" ? record.code : "NOVEL_AUDIT_FAILED",
      message: typeof record.message === "string" ? record.message : String(error)
    })}\n`);
    return 2;
  }
}
