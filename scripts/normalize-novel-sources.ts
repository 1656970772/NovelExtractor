#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  decodeNovelText,
  type NovelTextEncoding
} from "../packages/extraction/src/textEncoding.ts";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const REPLACEMENT_CHARACTER = "\uFFFD";

export const DEFAULT_MISSING_CHARACTER_MARKER = "〔原文缺字〕";
export const DEFAULT_NORMALIZATION_MANIFEST_NAME = "normalization-manifest.json";

export interface NormalizeNovelSourcesOptions {
  inputPath: string;
  outputDirectory: string;
  replacementMarker?: string;
  manifestPath?: string;
}

export interface ParsedNormalizeArguments {
  inputPath?: string;
  outputDirectory?: string;
  replacementMarker: string;
  manifestPath?: string;
  help: boolean;
}

export interface SourceReplacementLocation {
  line: number;
  column: number;
}

export type NovelSourceNormalizationStatus = "unchanged" | "normalized" | "error";

export interface NovelSourceNormalizationFile {
  relativePath: string;
  sourcePath: string;
  outputPath: string;
  status: NovelSourceNormalizationStatus;
  source: {
    sha256: string;
    bytes: number;
    encoding?: NovelTextEncoding;
    bom: "utf-8" | null;
  };
  output?: {
    sha256: string;
    bytes: number;
    encoding: "utf-8";
    bom: null;
  };
  replacementCount: number;
  replacements: SourceReplacementLocation[];
  error?: {
    code: string;
    message: string;
  };
}

export interface NovelSourceNormalizationManifest {
  schemaVersion: 1;
  operation: "normalize-novel-sources";
  ok: boolean;
  inputPath: string;
  inputKind: "file" | "directory";
  outputDirectory: string;
  manifestPath: string;
  replacementMarker: string;
  replacementCoordinates: "one-based-unicode-code-points";
  outputEncoding: "utf-8-without-bom";
  issues: string[];
  summary: {
    files: number;
    normalized: number;
    unchanged: number;
    errors: number;
    replacements: number;
  };
  files: NovelSourceNormalizationFile[];
}

interface PreparedSource {
  text: string;
  encoding: NovelTextEncoding;
  replacements: SourceReplacementLocation[];
}

interface SourceFile {
  absolutePath: string;
  relativePath: string;
}

export function parseNormalizeArguments(argv: readonly string[]): ParsedNormalizeArguments {
  let inputPath: string | undefined;
  let outputDirectory: string | undefined;
  let replacementMarker = DEFAULT_MISSING_CHARACTER_MARKER;
  let manifestPath: string | undefined;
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

    if (!["--input", "--output", "--marker", "--manifest"].includes(argument)) {
      throw new Error(`未知参数：${argument}`);
    }
    const value = argv[index + 1];
    if (value === undefined || (value.startsWith("--") && argument !== "--marker")) {
      throw new Error(`${argument} 缺少参数值`);
    }

    if (argument === "--input") {
      inputPath = value;
    } else if (argument === "--output") {
      outputDirectory = value;
    } else if (argument === "--marker") {
      replacementMarker = value;
    } else {
      manifestPath = value;
    }
    index += 1;
  }

  return { inputPath, outputDirectory, replacementMarker, manifestPath, help };
}

/**
 * 将小说源复制到独立输出目录，并仅执行以下可审计变换：
 * 1. 将真实 U+FFFD 替换为显式标记；2. 转码为无 BOM UTF-8。
 */
export async function normalizeNovelSources(
  options: NormalizeNovelSourcesOptions
): Promise<NovelSourceNormalizationManifest> {
  const replacementMarker = validateReplacementMarker(
    options.replacementMarker ?? DEFAULT_MISSING_CHARACTER_MARKER
  );
  const absoluteInputPath = path.resolve(options.inputPath);
  const absoluteOutputDirectory = path.resolve(options.outputDirectory);
  const inputStats = await stat(absoluteInputPath);
  const inputKind = inputStats.isDirectory()
    ? "directory"
    : inputStats.isFile()
      ? "file"
      : undefined;
  if (!inputKind) {
    throw createCodedError("INVALID_INPUT_TYPE", "输入必须是普通文件或目录");
  }

  assertLexicallySeparatePaths(absoluteInputPath, absoluteOutputDirectory, inputKind);
  await mkdir(absoluteOutputDirectory, { recursive: true });

  const [realInputPath, realOutputDirectory] = await Promise.all([
    realpath(absoluteInputPath),
    realpath(absoluteOutputDirectory)
  ]);
  assertLexicallySeparatePaths(realInputPath, realOutputDirectory, inputKind);

  const absoluteManifestPath = path.resolve(
    options.manifestPath ?? path.join(absoluteOutputDirectory, DEFAULT_NORMALIZATION_MANIFEST_NAME)
  );
  if (!isSameOrWithin(absoluteOutputDirectory, absoluteManifestPath)) {
    throw createCodedError("MANIFEST_OUTSIDE_OUTPUT", "manifest 必须位于独立输出目录中");
  }

  const sourceFiles = await findSourceFiles(absoluteInputPath, inputKind);
  const plannedFiles = sourceFiles.map((sourceFile) => ({
    ...sourceFile,
    outputPath: path.join(absoluteOutputDirectory, ...sourceFile.relativePath.split("/"))
  }));
  if (plannedFiles.some((file) => samePath(file.outputPath, absoluteManifestPath))) {
    throw createCodedError("MANIFEST_OUTPUT_COLLISION", "manifest 路径与规范化输出文件冲突");
  }

  const files: NovelSourceNormalizationFile[] = [];
  for (const sourceFile of plannedFiles) {
    files.push(await normalizeSourceFile(
      sourceFile,
      replacementMarker,
      realInputPath,
      realOutputDirectory,
      inputKind
    ));
  }

  const summary = {
    files: files.length,
    normalized: files.filter((file) => file.status === "normalized").length,
    unchanged: files.filter((file) => file.status === "unchanged").length,
    errors: files.filter((file) => file.status === "error").length,
    replacements: files.reduce((count, file) => count + file.replacementCount, 0)
  };
  const issues = files.length === 0 ? ["NO_TEXT_FILES"] : [];
  const manifest: NovelSourceNormalizationManifest = {
    schemaVersion: 1,
    operation: "normalize-novel-sources",
    ok: issues.length === 0 && summary.errors === 0,
    inputPath: absoluteInputPath,
    inputKind,
    outputDirectory: absoluteOutputDirectory,
    manifestPath: absoluteManifestPath,
    replacementMarker,
    replacementCoordinates: "one-based-unicode-code-points",
    outputEncoding: "utf-8-without-bom",
    issues,
    summary,
    files
  };

  await assertSafeManifestTarget(
    absoluteManifestPath,
    realOutputDirectory,
    sourceFiles.map((file) => file.absolutePath)
  );
  await writeFile(absoluteManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function normalizeSourceFile(
  sourceFile: SourceFile & { outputPath: string },
  replacementMarker: string,
  realInputPath: string,
  realOutputDirectory: string,
  inputKind: "file" | "directory"
): Promise<NovelSourceNormalizationFile> {
  let sourceBuffer: Buffer;
  try {
    sourceBuffer = await readFile(sourceFile.absolutePath);
  } catch (error) {
    return fileError(sourceFile, Buffer.alloc(0), error);
  }

  const sourceMetadata = {
    sha256: sha256(sourceBuffer),
    bytes: sourceBuffer.byteLength,
    bom: hasUtf8Bom(sourceBuffer) ? "utf-8" as const : null
  };

  let prepared: PreparedSource | undefined;
  try {
    prepared = prepareSource(sourceBuffer, replacementMarker);
    const outputBuffer = Buffer.from(prepared.text, "utf8");
    assertProjectDecoderReadsExactly(outputBuffer, prepared.text);
    await assertSafeOutputTarget(
      sourceFile.absolutePath,
      sourceFile.outputPath,
      realInputPath,
      realOutputDirectory,
      inputKind
    );
    await writeFile(sourceFile.outputPath, outputBuffer);

    return {
      relativePath: sourceFile.relativePath,
      sourcePath: sourceFile.absolutePath,
      outputPath: sourceFile.outputPath,
      status: sourceBuffer.equals(outputBuffer) ? "unchanged" : "normalized",
      source: { ...sourceMetadata, encoding: prepared.encoding },
      output: {
        sha256: sha256(outputBuffer),
        bytes: outputBuffer.byteLength,
        encoding: "utf-8",
        bom: null
      },
      replacementCount: prepared.replacements.length,
      replacements: prepared.replacements
    };
  } catch (error) {
    return {
      relativePath: sourceFile.relativePath,
      sourcePath: sourceFile.absolutePath,
      outputPath: sourceFile.outputPath,
      status: "error",
      source: {
        ...sourceMetadata,
        ...(prepared ? { encoding: prepared.encoding } : {})
      },
      replacementCount: prepared?.replacements.length ?? 0,
      replacements: prepared?.replacements ?? [],
      error: errorDetails(error)
    };
  }
}

function prepareSource(sourceBuffer: Buffer, replacementMarker: string): PreparedSource {
  const bom = hasUtf8Bom(sourceBuffer);
  const utf8Payload = bom ? sourceBuffer.subarray(UTF8_BOM.length) : sourceBuffer;
  let sourceText: string;

  try {
    sourceText = new TextDecoder("utf-8", { fatal: true }).decode(utf8Payload);
  } catch (error) {
    if (!isTextDecoderError(error)) {
      throw error;
    }
    const decoded = decodeNovelText(sourceBuffer, { preserveLineEndings: true });
    return {
      text: decoded.text,
      encoding: decoded.encoding,
      replacements: []
    };
  }

  const replacements = locateReplacementCharacters(sourceText);
  return {
    text: replacements.length === 0
      ? sourceText
      : sourceText.replaceAll(REPLACEMENT_CHARACTER, replacementMarker),
    encoding: bom ? "utf-8-bom" : "utf-8",
    replacements
  };
}

function locateReplacementCharacters(text: string): SourceReplacementLocation[] {
  const locations: SourceReplacementLocation[] = [];
  let line = 1;
  let column = 1;

  for (let index = 0; index < text.length;) {
    const codePoint = text.codePointAt(index);
    const character = String.fromCodePoint(codePoint ?? 0);
    if (character === REPLACEMENT_CHARACTER) {
      locations.push({ line, column });
    }

    if (character === "\r") {
      if (text[index + 1] === "\n") {
        index += 1;
      }
      line += 1;
      column = 1;
    } else if (character === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    index += character.length;
  }
  return locations;
}

async function findSourceFiles(
  absoluteInputPath: string,
  inputKind: "file" | "directory"
): Promise<SourceFile[]> {
  if (inputKind === "file") {
    return [{ absolutePath: absoluteInputPath, relativePath: path.basename(absoluteInputPath) }];
  }

  const files = await findTextFilesRecursively(absoluteInputPath);
  return files.map((absolutePath) => ({
    absolutePath,
    relativePath: normalizeRelativePath(path.relative(absoluteInputPath, absolutePath))
  }));
}

async function findTextFilesRecursively(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await findTextFilesRecursively(entryPath));
    } else if (entry.isFile() && path.extname(entry.name).toLocaleLowerCase() === ".txt") {
      files.push(entryPath);
    }
  }
  return files.sort((left, right) => left.localeCompare(right, "zh-CN"));
}

async function assertSafeOutputTarget(
  sourcePath: string,
  outputPath: string,
  realInputPath: string,
  realOutputDirectory: string,
  inputKind: "file" | "directory"
): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const realOutputParent = await realpath(path.dirname(outputPath));
  const effectiveOutputPath = path.join(realOutputParent, path.basename(outputPath));
  if (!isSameOrWithin(realOutputDirectory, realOutputParent)) {
    throw createCodedError("OUTPUT_SYMLINK_ESCAPE", "输出路径通过符号链接离开了输出目录");
  }
  if (
    (inputKind === "directory" && isSameOrWithin(realInputPath, effectiveOutputPath)) ||
    (inputKind === "file" && samePath(realInputPath, effectiveOutputPath))
  ) {
    throw createCodedError("SOURCE_OUTPUT_COLLISION", "输出路径会覆盖输入源");
  }

  const existing = await optionalLstat(outputPath);
  if (existing?.isSymbolicLink()) {
    throw createCodedError("OUTPUT_SYMLINK_REJECTED", "拒绝写入符号链接输出文件");
  }
  if (existing) {
    const [sourceStats, outputStats] = await Promise.all([stat(sourcePath), stat(outputPath)]);
    if (sourceStats.dev === outputStats.dev && sourceStats.ino === outputStats.ino) {
      throw createCodedError("SOURCE_OUTPUT_COLLISION", "输出文件与输入源指向同一文件");
    }
  }
}

async function assertSafeManifestTarget(
  manifestPath: string,
  realOutputDirectory: string,
  sourcePaths: readonly string[]
): Promise<void> {
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const realManifestParent = await realpath(path.dirname(manifestPath));
  if (!isSameOrWithin(realOutputDirectory, realManifestParent)) {
    throw createCodedError("MANIFEST_SYMLINK_ESCAPE", "manifest 路径通过符号链接离开了输出目录");
  }
  const existing = await optionalLstat(manifestPath);
  if (existing?.isSymbolicLink()) {
    throw createCodedError("MANIFEST_SYMLINK_REJECTED", "拒绝写入符号链接 manifest");
  }
  if (!existing) {
    return;
  }

  const manifestStats = await stat(manifestPath);
  for (const sourcePath of sourcePaths) {
    const sourceStats = await stat(sourcePath);
    if (sourceStats.dev === manifestStats.dev && sourceStats.ino === manifestStats.ino) {
      throw createCodedError("MANIFEST_SOURCE_COLLISION", "manifest 与输入源指向同一文件");
    }
  }
}

function assertProjectDecoderReadsExactly(outputBuffer: Buffer, expectedText: string): void {
  const decoded = decodeNovelText(outputBuffer, { preserveLineEndings: true });
  if (decoded.encoding !== "utf-8" || decoded.text !== expectedText) {
    throw createCodedError(
      "OUTPUT_DECODING_MISMATCH",
      "规范化结果无法被项目严格解码器按 UTF-8 原样读取"
    );
  }
}

function assertLexicallySeparatePaths(
  inputPath: string,
  outputDirectory: string,
  inputKind: "file" | "directory"
): void {
  if (inputKind === "directory" && isSameOrWithin(inputPath, outputDirectory)) {
    throw createCodedError("OUTPUT_INSIDE_INPUT", "输出目录不能等于或位于输入目录内部");
  }
  if (inputKind === "file" && samePath(inputPath, path.join(outputDirectory, path.basename(inputPath)))) {
    throw createCodedError("SOURCE_OUTPUT_COLLISION", "输出路径会覆盖输入源");
  }
}

function validateReplacementMarker(marker: string): string {
  if (marker.length === 0 || marker.trim().length === 0) {
    throw createCodedError("INVALID_REPLACEMENT_MARKER", "缺字标记不能为空或全为空白");
  }
  if (marker.includes(REPLACEMENT_CHARACTER)) {
    throw createCodedError("INVALID_REPLACEMENT_MARKER", "缺字标记本身不能包含 U+FFFD");
  }
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(marker)) {
    throw createCodedError("INVALID_REPLACEMENT_MARKER", "缺字标记不能包含控制字符");
  }
  return marker;
}

function fileError(
  sourceFile: SourceFile & { outputPath: string },
  sourceBuffer: Buffer,
  error: unknown
): NovelSourceNormalizationFile {
  return {
    relativePath: sourceFile.relativePath,
    sourcePath: sourceFile.absolutePath,
    outputPath: sourceFile.outputPath,
    status: "error",
    source: {
      sha256: sha256(sourceBuffer),
      bytes: sourceBuffer.byteLength,
      bom: hasUtf8Bom(sourceBuffer) ? "utf-8" : null
    },
    replacementCount: 0,
    replacements: [],
    error: errorDetails(error)
  };
}

function errorDetails(error: unknown): { code: string; message: string } {
  const record = error as { code?: unknown; message?: unknown };
  return {
    code: typeof record?.code === "string" ? record.code : "NOVEL_SOURCE_NORMALIZATION_FAILED",
    message: typeof record?.message === "string" ? record.message : String(error)
  };
}

function createCodedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function hasUtf8Bom(buffer: Buffer): boolean {
  return buffer.length >= UTF8_BOM.length && buffer.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
}

function isTextDecoderError(error: unknown): boolean {
  return error instanceof TypeError;
}

async function optionalLstat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isSameOrWithin(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase() === normalizedRight.toLocaleLowerCase()
    : normalizedLeft === normalizedRight;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}
