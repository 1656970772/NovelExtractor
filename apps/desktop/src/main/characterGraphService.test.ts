import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHARACTER_GRAPH_POLICY } from "@novel-extractor/config";
import type { Project } from "@novel-extractor/domain";
import type { ProjectRuntimeState } from "./projectRuntimeStore";
import { createCharacterGraphHandlers } from "./characterGraphService";
import { buildCharacterGraph, type BuildCharacterGraphInput } from "./characterGraph";

const roots: string[] = [];
const fixedNow = "2026-09-08T00:00:00.000Z";
const markdown = "### 林澈\n\n- **基础身份与生存状态**：游历中的修士。\n- **重要关系与关系机制**：\n  1. 沈先生（师父）：传授剑术的师徒关系。\n\n### 沈先生\n\n- **基础身份与生存状态**：隐居剑师。\n";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novel-graph-service-"));
  roots.push(root);
  const project: Project = { id: "project-a", displayName: "测试项目", slug: "project-a", rootPath: root, createdAt: fixedNow };
  const relativePath = "assets/books/book-a/reports/[报告]角色卡.md";
  const reportPath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, markdown, "utf8");
  const book = { id: "book-a", projectId: project.id, displayName: "测试小说", sourceAssetId: "source-a", sourceTextPath: "assets/books/book-a/source/original.txt", chapterCount: 10, createdAt: fixedNow };
  const state: ProjectRuntimeState = {
    schemaVersion: 1,
    books: [{ book, upload: { bookId: book.id, displayName: book.displayName, sourceAssetId: book.sourceAssetId, sourceTextPath: book.sourceTextPath, fileName: "测试小说.txt", byteSize: 30, encoding: "utf-8", chapterCount: 10 } }],
    jobs: [],
    reports: [{ id: "report-a", bookId: book.id, fileName: "[报告]角色卡.md", displayName: "角色卡", reportKind: "template-output", relativePath, byteSize: Buffer.byteLength(markdown), createdAt: fixedNow, updatedAt: fixedNow }],
    reportPathById: { "report-a": reportPath }
  };
  const readSnapshot = vi.fn(async () => structuredClone(state));
  const getProject = vi.fn(async (id: string) => id === project.id ? project : undefined);
  const options = { projectStore: { getProject }, readSnapshot, now: () => fixedNow, buildGraph: async (input: BuildCharacterGraphInput) => buildCharacterGraph(input) };
  const handlers = createCharacterGraphHandlers(options);
  const request = { projectId: project.id, bookId: book.id };
  return { root, project, state, reportPath, handlers, request, options, readSnapshot };
}

describe("read-only character graph service", () => {
  it("passes only scoped report content to the asynchronous graph builder and propagates its errors", async () => {
    const f = await fixture();
    const buildGraph = vi.fn(async (_input: BuildCharacterGraphInput) => { throw new Error("图谱线程测试失败"); });
    const handlers = createCharacterGraphHandlers({ ...f.options, buildGraph });
    await expect(handlers["graph:get"](f.request)).rejects.toThrow("图谱线程测试失败");
    expect(buildGraph).toHaveBeenCalledWith(expect.objectContaining({
      bookId: f.request.bookId,
      reports: [{ reportId: "report-a", reportName: "[报告]角色卡.md", relativePath: f.state.reports[0]!.relativePath, content: markdown }]
    }));
  });
  it("reads real report content and previews only its selected card, without mutating the snapshot or report", async () => {
    const f = await fixture();
    const before = JSON.stringify(f.state);
    const graph = await f.handlers["graph:get"](f.request);
    expect(graph.people.map((person) => person.name)).toContain("林澈");
    expect(graph.bookId).toBe("book-a");
    const source = graph.people.find((person) => person.name === "林澈")!.sources[0]!;
    const result = await f.handlers["graph:source"]({ ...f.request, ...source });
    expect(result.cardName).toBe("林澈");
    expect(result.preview.headings.filter((heading) => heading.depth === 3).map((heading) => heading.text)).toEqual(["林澈"]);
    expect(await fs.readFile(f.reportPath, "utf8")).toBe(markdown);
    expect(JSON.stringify(f.state)).toBe(before);
  });

  it("does not create unknown projects and rejects a book belonging to another project", async () => {
    const f = await fixture();
    await expect(f.handlers["graph:get"]({ ...f.request, projectId: "unknown" })).rejects.toThrow("项目不存在");
    expect(f.readSnapshot).not.toHaveBeenCalled();
    f.state.books[0]!.book.projectId = "project-b";
    await expect(f.handlers["graph:get"](f.request)).rejects.toThrow("当前项目");
  });

  it("validates renderer input and refuses foreign report ids", async () => {
    const f = await fixture();
    await expect(f.handlers["graph:get"]({ ...f.request, bookId: "../book-b" })).rejects.toThrow("书籍 ID");
    await expect(f.handlers["graph:get"](null as never)).rejects.toThrow("请求无效");
    const graph = await f.handlers["graph:get"](f.request);
    const source = graph.people[0]!.sources[0]!;
    f.state.reports[0]!.bookId = "book-b";
    await expect(f.handlers["graph:source"]({ ...f.request, ...source })).rejects.toThrow("来源报告已删除");
  });

  it("rejects stale sources after a card has changed or been removed", async () => {
    const f = await fixture();
    const graph = await f.handlers["graph:get"](f.request);
    const source = graph.people.find((person) => person.name === "林澈")!.sources[0]!;
    await fs.writeFile(f.reportPath, markdown.replace("游历中的修士", "定居的剑修"), "utf8");
    await expect(f.handlers["graph:source"]({ ...f.request, ...source })).rejects.toThrow("来源卡片已更新");
    const next = await f.handlers["graph:get"](f.request);
    expect(next.sourceSignature).not.toBe(graph.sourceSignature);
  });

  it("ignores an unrelated absolute path in the old report map", async () => {
    const f = await fixture();
    f.state.reportPathById["report-a"] = path.join(f.root, "untrusted.md");
    const graph = await f.handlers["graph:get"](f.request);
    expect(graph.people.map((person) => person.name)).toContain("林澈");
  });

  it("blocks metadata paths outside the book reports folder", async () => {
    const f = await fixture();
    f.state.reports[0]!.relativePath = "assets/books/book-b/reports/[报告]角色卡.md";
    await expect(f.handlers["graph:get"](f.request)).rejects.toThrow("当前书籍目录");
    f.state.reports[0]!.relativePath = "assets/books/book-a/reports/../../../../secret.md";
    await expect(f.handlers["graph:get"](f.request)).rejects.toThrow("路径无效");
  });

  it("blocks a junction within reports from exposing a file outside the book", async () => {
    const f = await fixture();
    const outside = path.join(f.root, "other-data");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "角色卡.md"), markdown, "utf8");
    await fs.symlink(outside, path.join(path.dirname(f.reportPath), "jump"), "junction");
    f.state.reports[0]!.relativePath = "assets/books/book-a/reports/jump/角色卡.md";
    await expect(f.handlers["graph:get"](f.request)).rejects.toThrow("记录不一致");
  });

  it("does not accept a character report name attached to a different file", async () => {
    const f = await fixture();
    f.state.reports[0]!.relativePath = "assets/books/book-a/reports/other.md";
    await expect(f.handlers["graph:get"](f.request)).rejects.toThrow("记录不一致");
  });

  it("enforces the configured report size limit instead of silently truncating", async () => {
    const f = await fixture();
    const handlers = createCharacterGraphHandlers({ ...f.options, policy: { ...DEFAULT_CHARACTER_GRAPH_POLICY, maxReportBytes: 5 } });
    await expect(handlers["graph:get"](f.request)).rejects.toThrow("读取上限");
  });

  it("returns an empty graph for books without a character report and excludes raw windows", async () => {
    const f = await fixture();
    f.state.reports[0]!.reportKind = "raw-window";
    const graph = await f.handlers["graph:get"](f.request);
    expect(graph.people).toEqual([]);
    expect(graph.relations).toEqual([]);
  });

  it("sanitizes the source card HTML and rejects missing source hashes", async () => {
    const f = await fixture();
    await fs.writeFile(f.reportPath, markdown.replace("游历中的修士。", "游历中的修士。<script>alert(1)</script><img src=x onerror=alert(1)>"), "utf8");
    const graph = await f.handlers["graph:get"](f.request);
    const source = graph.people.find((person) => person.name === "林澈")!.sources[0]!;
    const result = await f.handlers["graph:source"]({ ...f.request, ...source });
    expect(result.preview.html).not.toMatch(/<(?:script|img)\b/iu);
    expect(result.preview.html).toContain("&lt;script&gt;");
    await expect(f.handlers["graph:source"]({ ...f.request, ...source, cardHash: "" })).rejects.toThrow("校验信息无效");
  });
});
