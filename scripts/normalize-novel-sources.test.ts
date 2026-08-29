import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeNovelText } from "../packages/extraction/src/textEncoding.ts";
import {
  DEFAULT_NORMALIZATION_MANIFEST_NAME,
  normalizeNovelSources,
  parseNormalizeArguments
} from "./normalize-novel-sources.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe("小说源规范化", () => {
  it("只替换真实 U+FFFD、保留 CRLF，并记录源坐标和哈希", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "source", "缺字.txt");
    const outputDirectory = path.join(root, "normalized");
    await mkdir(path.dirname(sourcePath));
    const sourceText = "第一�章😀\r\n正�文";
    const sourceBuffer = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(sourceText, "utf8")
    ]);
    await writeFile(sourcePath, sourceBuffer);

    const manifest = await normalizeNovelSources({ inputPath: sourcePath, outputDirectory });

    const outputPath = path.join(outputDirectory, "缺字.txt");
    const outputBuffer = await readFile(outputPath);
    const expectedText = "第一〔原文缺字〕章😀\r\n正〔原文缺字〕文";
    expect(outputBuffer.equals(Buffer.from(expectedText, "utf8"))).toBe(true);
    expect((await readFile(sourcePath)).equals(sourceBuffer)).toBe(true);
    expect(decodeNovelText(outputBuffer, { preserveLineEndings: true })).toEqual({
      text: expectedText,
      encoding: "utf-8"
    });
    expect(manifest.files[0]).toEqual({
      relativePath: "缺字.txt",
      sourcePath,
      outputPath,
      status: "normalized",
      source: {
        sha256: sha256(sourceBuffer),
        bytes: sourceBuffer.byteLength,
        encoding: "utf-8-bom",
        bom: "utf-8"
      },
      output: {
        sha256: sha256(outputBuffer),
        bytes: outputBuffer.byteLength,
        encoding: "utf-8",
        bom: null
      },
      replacementCount: 2,
      replacements: [{ line: 1, column: 3 }, { line: 2, column: 2 }]
    });
  });

  it("使用项目真实解码器读取 GBK，并仅转码为 UTF-8", async () => {
    const root = await temporaryDirectory();
    const inputDirectory = path.join(root, "source");
    const outputDirectory = path.join(root, "normalized");
    const sourceText = "第一章";
    await mkdir(path.join(inputDirectory, "nested"), { recursive: true });
    await writeFile(
      path.join(inputDirectory, "nested", "正文.TXT"),
      Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2])
    );
    await writeFile(path.join(inputDirectory, "忽略.md"), "不会进入输出", "utf8");

    const manifest = await normalizeNovelSources({ inputPath: inputDirectory, outputDirectory });

    expect(manifest.ok).toBe(true);
    expect(manifest.summary).toEqual({
      files: 1,
      normalized: 1,
      unchanged: 0,
      errors: 0,
      replacements: 0
    });
    expect(manifest.files[0]).toMatchObject({
      relativePath: "nested/正文.TXT",
      status: "normalized",
      source: { encoding: "gbk", bom: null },
      output: { encoding: "utf-8", bom: null },
      replacementCount: 0,
      replacements: []
    });
    expect(await readFile(path.join(outputDirectory, "nested", "正文.TXT"), "utf8")).toBe(sourceText);
  });

  it("相同输入重复运行时输出和 manifest 完全稳定", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "source.txt");
    const outputDirectory = path.join(root, "normalized");
    await writeFile(sourcePath, "第一章\n这里�少一个字。", "utf8");

    await normalizeNovelSources({ inputPath: sourcePath, outputDirectory, replacementMarker: "[缺字]" });
    const firstOutput = await readFile(path.join(outputDirectory, "source.txt"));
    const firstManifest = await readFile(path.join(outputDirectory, DEFAULT_NORMALIZATION_MANIFEST_NAME));

    await normalizeNovelSources({ inputPath: sourcePath, outputDirectory, replacementMarker: "[缺字]" });
    const secondOutput = await readFile(path.join(outputDirectory, "source.txt"));
    const secondManifest = await readFile(path.join(outputDirectory, DEFAULT_NORMALIZATION_MANIFEST_NAME));

    expect(secondOutput.equals(firstOutput)).toBe(true);
    expect(secondManifest.equals(firstManifest)).toBe(true);
  });

  it("不可解码源只进入错误报告，不会生成猜测后的正文", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "broken.bin");
    const outputDirectory = path.join(root, "normalized");
    await writeFile(sourcePath, Buffer.from([0xff, 0x00, 0x80, 0x00, 0x1f, 0x00]));

    const manifest = await normalizeNovelSources({ inputPath: sourcePath, outputDirectory });

    expect(manifest.ok).toBe(false);
    expect(manifest.summary.errors).toBe(1);
    expect(manifest.files[0]).toMatchObject({
      status: "error",
      source: { bytes: 6, bom: null },
      replacementCount: 0,
      replacements: [],
      error: { code: "TEXT_DECODING_FAILED" }
    });
    await expect(readFile(path.join(outputDirectory, "broken.bin"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  it("拒绝覆盖单文件源、目录内输出和含 U+FFFD 的自定义标记", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "source.txt");
    await writeFile(sourcePath, "第一章 正文", "utf8");

    await expect(normalizeNovelSources({ inputPath: sourcePath, outputDirectory: root }))
      .rejects.toMatchObject({ code: "SOURCE_OUTPUT_COLLISION" });
    await expect(normalizeNovelSources({
      inputPath: root,
      outputDirectory: path.join(root, "nested-output")
    })).rejects.toMatchObject({ code: "OUTPUT_INSIDE_INPUT" });
    await expect(normalizeNovelSources({
      inputPath: sourcePath,
      outputDirectory: path.join(root, "outside"),
      replacementMarker: "仍然�"
    })).rejects.toMatchObject({ code: "INVALID_REPLACEMENT_MARKER" });
  });

  it("解析文件、目录及可配置 manifest 参数", () => {
    expect(parseNormalizeArguments([
      "--input", "books",
      "--output", "normalized",
      "--marker", "[原缺]",
      "--manifest", "normalized/report.json"
    ])).toEqual({
      inputPath: "books",
      outputDirectory: "normalized",
      replacementMarker: "[原缺]",
      manifestPath: "normalized/report.json",
      help: false
    });
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "novel-normalizer-"));
  temporaryDirectories.push(directory);
  return directory;
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
