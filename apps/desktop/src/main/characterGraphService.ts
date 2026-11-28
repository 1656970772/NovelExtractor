import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_CHARACTER_GRAPH_POLICY,
  isCharacterGraphReport,
  type CharacterGraphPolicy
} from "@novel-extractor/config";
import type { Project, ReportAsset } from "@novel-extractor/domain";
import { renderSafeMarkdown } from "@novel-extractor/markdown/preview";
import { parseReportCards } from "@novel-extractor/tools";
import type { CharacterGraphDto, GetCharacterGraphDto, GetGraphSourceDto } from "../shared/graphTypes";
import type { BuildCharacterGraphInput } from "./characterGraph";
import { buildCharacterGraphInWorker } from "./characterGraphWorkerClient";
import type { DesktopIpcHandlers } from "./ipc";
import type { ProjectRuntimeState } from "./projectRuntimeStore";
import type { MainProjectStore } from "./projectStore";

export interface CharacterGraphServiceOptions {
  projectStore: Pick<MainProjectStore, "getProject">;
  readSnapshot(project: Project): Promise<ProjectRuntimeState>;
  now(): string;
  policy?: CharacterGraphPolicy;
  buildGraph?(input: BuildCharacterGraphInput): Promise<CharacterGraphDto>;
}

function assertId(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || /[\0/\\:]/u.test(value) || value === "." || value === "..") {
    throw new Error(`${label}无效`);
  }
}

function assertWithin(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) {
    throw new Error("角色报告路径不在当前书籍目录内");
  }
}

/** The graph reads its own scoped snapshot; opening it must never hydrate or schedule jobs. */
export function createCharacterGraphHandlers(
  options: CharacterGraphServiceOptions
): Pick<DesktopIpcHandlers, "graph:get" | "graph:source"> {
  const policy = options.policy ?? DEFAULT_CHARACTER_GRAPH_POLICY;
  const buildGraph = options.buildGraph ?? buildCharacterGraphInWorker;

  async function context(input: GetCharacterGraphDto) {
    if (!input || typeof input !== "object") throw new Error("图谱请求无效");
    assertId(input.projectId, "项目 ID");
    assertId(input.bookId, "书籍 ID");
    const project = await options.projectStore.getProject(input.projectId);
    if (!project) throw new Error("项目不存在，请重新选择项目");
    const state = await options.readSnapshot(project);
    const book = state.books.find((record) => record.book.id === input.bookId)?.book;
    if (!book || book.projectId !== project.id) throw new Error("当前项目中未找到这本书籍");
    return { project, state, book };
  }

  async function readReport(project: Project, bookId: string, report: ReportAsset) {
    if (report.bookId !== bookId || report.reportKind === "raw-window" || !isCharacterGraphReport(report.fileName, policy)) {
      throw new Error("来源报告不属于当前书籍的角色资料");
    }
    const relativePath = report.relativePath.replace(/\\/gu, "/");
    if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) || relativePath.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("角色报告路径无效");
    }
    const projectRoot = await fs.realpath(project.rootPath);
    const expectedBookRoot = path.join(projectRoot, "assets", "books", bookId);
    const bookRoot = await fs.realpath(expectedBookRoot);
    assertWithin(projectRoot, bookRoot);
    // Reject a book directory redirected into another book in the same project.
    if (path.relative(expectedBookRoot, bookRoot)) throw new Error("书籍目录不能重定向到其他位置");
    const expectedReportsRoot = path.join(bookRoot, "reports");
    const reportsRoot = await fs.realpath(expectedReportsRoot);
    if (path.relative(expectedReportsRoot, reportsRoot)) throw new Error("角色报告目录不能重定向到其他位置");
    const requestedPath = path.resolve(projectRoot, relativePath);
    assertWithin(reportsRoot, requestedPath);
    if (path.basename(requestedPath) !== report.fileName || path.relative(reportsRoot, path.dirname(requestedPath))) {
      throw new Error("角色报告名称或目录与报告记录不一致");
    }
    const reportPath = await fs.realpath(requestedPath);
    assertWithin(reportsRoot, reportPath);
    if (path.relative(requestedPath, reportPath)) throw new Error("角色报告不能重定向到其他文件");
    const handle = await fs.open(reportPath, "r");
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new Error("角色报告不是普通文件");
      if (before.size > policy.maxReportBytes) throw new Error("角色报告过大，超出图谱读取上限");
      // One extra byte detects growth without allowing an unbounded read during extraction.
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new Error("角色报告正在更新，请稍后更新图谱");
      }
      return {
        reportId: report.id,
        reportName: report.fileName,
        relativePath,
        content: buffer.subarray(0, length).toString("utf8").replace(/^\uFEFF/u, "")
      };
    } finally {
      await handle.close();
    }
  }

  return {
    "graph:get": async (input) => {
      const { project, state, book } = await context(input);
      const reports = [];
      for (const report of state.reports) {
        if (report.bookId === book.id && report.reportKind !== "raw-window" && isCharacterGraphReport(report.fileName, policy)) {
          reports.push(await readReport(project, book.id, report));
        }
      }
      return buildGraph({ bookId: book.id, generatedAt: options.now(), reports, policy });
    },
    "graph:source": async (input: GetGraphSourceDto) => {
      const { project, state, book } = await context(input);
      assertId(input.reportId, "报告 ID");
      assertId(input.cardId, "卡片 ID");
      if (typeof input.cardHash !== "string" || !/^[a-f0-9]{64}$/u.test(input.cardHash)) {
        throw new Error("来源卡片校验信息无效，请更新图谱");
      }
      const report = state.reports.find((item) => item.id === input.reportId && item.bookId === book.id);
      if (!report) throw new Error("来源报告已删除，请更新图谱");
      const source = await readReport(project, book.id, report);
      const card = parseReportCards({ content: source.content, reportRelativePath: source.relativePath }).cards.find((item) => item.cardId === input.cardId);
      if (!card || card.cardHash !== input.cardHash) {
        throw new Error("来源卡片已更新，请更新图谱后重新查看");
      }
      const preview = renderSafeMarkdown(card.cardMarkdown);
      return {
        cardName: card.cardName,
        reportName: report.displayName,
        preview: {
          reportId: report.id,
          html: preview.html,
          headings: preview.headings,
          generatedAt: options.now()
        }
      };
    }
  };
}
