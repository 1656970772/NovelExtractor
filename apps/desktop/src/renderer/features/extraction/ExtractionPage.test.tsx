/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TemplateDto } from "../../../shared/ipcTypes";
import {
  AUTO_PROVIDER_OPTION_ID,
  type ExtractionProviderOption
} from "../providers/providerViewModel";
import { ExtractionPage } from "./ExtractionPage";
import type { ExtractionJob } from "./extractionViewModel";

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock("@novel-extractor/config");
  vi.useRealTimers();
});

const providerOptionsForTest: ExtractionProviderOption[] = [
  {
    id: AUTO_PROVIDER_OPTION_ID,
    kind: "auto",
    displayName: "自动",
    models: []
  },
  {
    id: "provider-1",
    kind: "provider",
    displayName: "DeepSeek",
    providerConfigId: "provider-1",
    defaultModelId: "model-a",
    models: [{ id: "model-a", displayName: "模型 A", isDefault: true }]
  }
];

const multiProviderOptionsForTest: ExtractionProviderOption[] = [
  {
    id: AUTO_PROVIDER_OPTION_ID,
    kind: "auto",
    displayName: "自动",
    models: []
  },
  {
    id: "provider-1",
    kind: "provider",
    displayName: "DeepSeek",
    providerConfigId: "provider-1",
    defaultModelId: "model-b",
    models: [
      { id: "model-a", displayName: "模型 A", isDefault: false },
      { id: "model-b", displayName: "模型 B", isDefault: true }
    ]
  },
  {
    id: "provider-2",
    kind: "provider",
    displayName: "Moonshot",
    providerConfigId: "provider-2",
    defaultModelId: "moonshot-a",
    models: [{ id: "moonshot-a", displayName: "Moonshot A", isDefault: true }]
  }
];

const uploadedBookForTest = {
  id: "book-1",
  displayName: "凡人修仙传",
  fileName: "凡人修仙传.txt",
  byteSize: 2048,
  encoding: "utf-8" as const,
  chapterCount: 3
};

const globalTemplateForTest: TemplateDto = {
  id: "global-world",
  scope: "global",
  name: "世界观模板",
  fileName: "world.md",
  body: "记录势力、地名与修炼体系。",
  createdAt: "2026-06-28T00:00:00.000Z",
  updatedAt: "2026-06-28T00:00:00.000Z"
};

const projectTemplateForTest: TemplateDto = {
  id: "project-foreshadow",
  scope: "project",
  projectId: "project-a",
  name: "伏笔模板",
  fileName: "foreshadow.txt",
  body: "记录当前项目专属伏笔。",
  createdAt: "2026-06-28T00:00:00.000Z",
  updatedAt: "2026-06-28T00:00:00.000Z"
};

describe("ExtractionPage", () => {
  it("omits legacy daily summary cards from the extraction page", () => {
    const { container } = render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          { id: "job-running", status: "running", progressText: "运行中" },
          { id: "job-completed", status: "completed", progressText: "已完成" },
          { id: "job-failed", status: "failed", progressText: "失败" }
        ]}
        state="ready"
      />
    );

    const summaryCards = Array.from(container.querySelectorAll(".summary-card"));

    expect(screen.queryByText("今日任务")).not.toBeInTheDocument();
    expect(summaryCards).toHaveLength(0);
    expect(
      summaryCards.some((card) =>
        ["进行中", "已完成", "失败"].some((label) => card.textContent?.includes(label))
      )
    ).toBe(false);
  });

  it("keeps both compact upload entries above the novel list", () => {
    const { container } = render(
      <ExtractionPage
        projectId="project-a"
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[]}
        state="ready"
        onSaveTemplate={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const novelUploadPanel = screen.getByRole("region", { name: "上传小说" });
    const templateUploadPanel = screen.getByRole("region", { name: "上传模板" });
    const novelListPanel = screen.getByRole("region", { name: "小说" });
    const dropZone = within(novelUploadPanel).getByRole("button", { name: "拖拽上传小说原文" });
    const templateDropZone = within(templateUploadPanel).getByRole("button", { name: "拖拽上传模板" });

    expect(dropZone).toHaveClass("novel-upload__zone");
    expect(templateDropZone).toHaveClass("template-upload__zone--compact");
    expect(container.querySelector(".extraction-layout")).toBeInTheDocument();
    expect(novelUploadPanel.compareDocumentPosition(templateUploadPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(templateUploadPanel.compareDocumentPosition(novelListPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  });

  it("groups extraction parameters without disabling key inputs", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        templates={[globalTemplateForTest, projectTemplateForTest]}
        selectedTemplateIds={[globalTemplateForTest.id]}
        onOpenTemplateManager={vi.fn()}
      />
    );

    const parametersPanel = screen.getByRole("region", { name: "提取参数" });
    const ruleGroup = within(parametersPanel).getByRole("group", { name: "提取规则" });
    const chapterGroup = within(parametersPanel).getByRole("group", { name: "章节识别" });
    const duplicateFilterGroup = within(parametersPanel).getByRole("group", { name: "重复章节过滤" });
    const modelGroup = within(parametersPanel).getByRole("group", { name: "模型设置" });

    expect(within(ruleGroup).queryByLabelText("书籍")).not.toBeInTheDocument();
    expect(within(ruleGroup).getByRole("button", { name: /选择模板/ })).toBeEnabled();
    expect(within(chapterGroup).getByRole("spinbutton", { name: "单次运行章节数" })).toBeEnabled();
    expect(within(chapterGroup).getByRole("spinbutton", { name: "提取章节窗口" })).toBeEnabled();
    expect(within(chapterGroup).getByRole("spinbutton", { name: "重叠章节数" })).toBeEnabled();
    expect(within(chapterGroup).getByRole("spinbutton", { name: "单批次模板数" })).toBeEnabled();
    expect(within(duplicateFilterGroup).getByRole("checkbox", { name: "跳过已提取章节" })).toBeEnabled();
    expect(within(modelGroup).getByLabelText("模型服务")).toBeEnabled();
  });

  it("selects a novel from its extraction button and updates the chapter window", async () => {
    const user = userEvent.setup();
    const onCreateJob = vi.fn().mockResolvedValue(undefined);
    const secondBook = {
      ...uploadedBookForTest,
      id: "book-2",
      displayName: "第二本小说",
      fileName: "第二本小说.txt",
      chapterCount: 18
    };

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest, secondBook]}
        jobs={[]}
        state="ready"
        onCreateJob={onCreateJob}
      />
    );

    const extractionWindow = screen.getByRole("spinbutton", { name: "提取章节窗口" });
    const firstExtractButton = screen.getByRole("button", { name: "提取 凡人修仙传" });
    const secondExtractButton = screen.getByRole("button", { name: "提取 第二本小说" });

    expect(extractionWindow).toHaveValue(uploadedBookForTest.chapterCount);
    expect(firstExtractButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByLabelText("书籍")).not.toBeInTheDocument();

    await user.click(secondExtractButton);

    expect(extractionWindow).toHaveValue(secondBook.chapterCount);
    expect(firstExtractButton).toHaveAttribute("aria-pressed", "false");
    expect(secondExtractButton).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "创建任务" }));
    expect(onCreateJob).toHaveBeenCalledWith(expect.objectContaining({ bookId: secondBook.id }));
  });

  it("accepts txt and markdown uploads and shows only uploaded novel names", async () => {
    const user = userEvent.setup();
    const onUploadTxt = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[]}
        state="ready"
        onUploadTxt={onUploadTxt}
      />
    );

    const file = createMockFile("markdown.md", "text/markdown", "# 第一章");
    const fileInput = screen.getByLabelText("选择小说文件");
    const dropZone = screen.getByRole("button", { name: "拖拽上传小说原文" });

    expect(fileInput).toHaveAttribute("accept", ".txt,.md,text/plain,text/markdown");
    expect(fileInput).not.toHaveAttribute("multiple");

    await user.upload(fileInput, file);

    expect(onUploadTxt).toHaveBeenCalledWith(file);

    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [new File(["第二本"], "第二本.txt", { type: "text/plain" })]
      }
    });

    expect(onUploadTxt).toHaveBeenCalledWith(expect.objectContaining({ name: "第二本.txt" }));

    rerender(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        onUploadTxt={onUploadTxt}
      />
    );

    const novelListPanel = screen.getByRole("region", { name: "小说" });

    expect(within(novelListPanel).getByText("凡人修仙传")).toBeInTheDocument();
    expect(within(novelListPanel).getByRole("button", { name: "提取 凡人修仙传" })).toBeInTheDocument();
    expect(screen.queryByText("凡人修仙传.txt")).not.toBeInTheDocument();
    expect(screen.queryByText("2 KB")).not.toBeInTheDocument();
    expect(screen.queryByText("utf-8")).not.toBeInTheDocument();
    expect(screen.queryByText("章节数 3")).not.toBeInTheDocument();
  });

  it("shows extracted template counts and queues only novels without extracted templates or unfinished jobs", async () => {
    const user = userEvent.setup();
    const onCreateJobsAndStart = vi.fn().mockResolvedValue(undefined);
    const books = [
      { ...uploadedBookForTest, extractedTemplateCount: 0 },
      {
        ...uploadedBookForTest,
        id: "book-pending",
        displayName: "已有待开始任务",
        extractedTemplateCount: 0
      },
      {
        ...uploadedBookForTest,
        id: "book-extracted",
        displayName: "已经提取",
        extractedTemplateCount: 2
      },
      {
        ...uploadedBookForTest,
        id: "book-failed",
        displayName: "只有失败任务",
        chapterCount: 18,
        extractedTemplateCount: 0
      }
    ];

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={books}
        jobs={[
          { id: "job-pending", bookId: "book-pending", status: "pending" },
          { id: "job-failed", bookId: "book-failed", status: "failed" }
        ]}
        state="ready"
        templates={[globalTemplateForTest, projectTemplateForTest]}
        onCreateJobsAndStart={onCreateJobsAndStart}
      />
    );

    expect(screen.getAllByText("已提取 0/2")).toHaveLength(3);
    expect(screen.getByText("已提取 2/2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "提取未处理小说（2）" }));

    expect(onCreateJobsAndStart).toHaveBeenCalledTimes(1);
    expect(onCreateJobsAndStart).toHaveBeenCalledWith([
      expect.objectContaining({
        bookId: "book-1",
        templateIds: ["global-world", "project-foreshadow"],
        extractionChapterCount: 10
      }),
      expect.objectContaining({
        bookId: "book-failed",
        templateIds: ["global-world", "project-foreshadow"],
        extractionChapterCount: 18
      })
    ]);
  });

  it("prevents repeated bulk extraction while novels are being added to the queue", () => {
    const onCreateJobsAndStart = vi.fn(() => new Promise<void>(() => undefined));

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        onCreateJobsAndStart={onCreateJobsAndStart}
      />
    );

    const bulkButton = screen.getByRole("button", { name: "提取未处理小说（1）" });
    fireEvent.click(bulkButton);
    fireEvent.click(bulkButton);

    expect(onCreateJobsAndStart).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "正在加入队列…" })).toBeDisabled();
  });

  it("disables bulk extraction when no templates are available", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        templates={[]}
        onCreateJobsAndStart={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByRole("button", { name: "提取未处理小说（1）" })).toBeDisabled();
    expect(screen.getByText("已提取 0/0")).toBeInTheDocument();
  });

  it("reports bulk queue failures and restores the bulk controls", async () => {
    const user = userEvent.setup();
    const onCreateJobsAndStart = vi.fn().mockRejectedValue(new Error("第二本小说加入队列失败"));

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        onCreateJobsAndStart={onCreateJobsAndStart}
      />
    );

    await user.click(screen.getByRole("button", { name: "提取未处理小说（1）" }));

    expect(screen.getByRole("alert")).toHaveTextContent("第二本小说加入队列失败");
    expect(screen.getByRole("button", { name: "提取未处理小说（1）" })).toBeEnabled();
  });

  it("starts pending, paused and failed jobs without restarting completed jobs", async () => {
    const user = userEvent.setup();
    const onJobAction = vi.fn().mockResolvedValue(undefined);

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "paused-new",
            status: "paused",
            createdAt: "2026-07-03T10:00:00.000Z"
          },
          {
            id: "completed-old",
            status: "completed",
            createdAt: "2026-06-30T10:00:00.000Z"
          },
          {
            id: "pending-old",
            status: "pending",
            createdAt: "2026-07-02T10:00:00.000Z"
          },
          { id: "failed", status: "failed" },
          { id: "running", status: "running" }
        ]}
        state="ready"
        onJobAction={onJobAction}
      />
    );

    await user.click(screen.getByRole("button", { name: "开始全部任务" }));

    expect(onJobAction.mock.calls).toEqual([
      ["pending-old", "start"],
      ["paused-new", "resume"],
      ["failed", "resume"]
    ]);
  });

  it("continues bulk starting after one runnable task fails and reports the failure count", async () => {
    const user = userEvent.setup();
    const onJobAction = vi
      .fn()
      .mockRejectedValueOnce(new Error("队列已关闭"))
      .mockResolvedValueOnce(undefined);

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          { id: "pending-1", status: "pending", createdAt: "2026-07-01T10:00:00.000Z" },
          { id: "paused-2", status: "paused", createdAt: "2026-07-02T10:00:00.000Z" }
        ]}
        state="ready"
        onJobAction={onJobAction}
      />
    );

    await user.click(screen.getByRole("button", { name: "开始全部任务" }));

    expect(onJobAction).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("1 个任务未能加入运行队列");
    expect(screen.getByRole("button", { name: "开始全部任务" })).toBeEnabled();
  });

  it("pauses queued tasks before runners, continues after a failure and ignores inactive tasks", async () => {
    const user = userEvent.setup();
    const onJobAction = vi.fn().mockRejectedValueOnce(new Error("pause failed")).mockResolvedValue(undefined);
    render(<ExtractionPage providerOptions={providerOptionsForTest} books={[]} state="ready"
      jobs={[
        { id: "running", status: "running" },
        { id: "queued", status: "pending", isQueued: true },
        { id: "pending", status: "pending" },
        { id: "paused", status: "paused" },
        { id: "completed", status: "completed" },
        { id: "retry-waiting", status: "failed", autoRetryOnFailure: true },
        { id: "failed", status: "failed" }
      ]} onJobAction={onJobAction} />);
    await user.click(screen.getByRole("button", { name: "进行中 2" }));
    expect(screen.getByText("排队中")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "暂停全部任务" }));
    expect(onJobAction.mock.calls).toEqual([["queued", "pause"], ["running", "pause"], ["retry-waiting", "pause"]]);
    expect(screen.getByRole("alert")).toHaveTextContent("1 个任务未能暂停");
    expect(screen.getByRole("button", { name: "暂停全部任务" })).toBeEnabled();
  });

  it("rejects unsupported source files before sending upload request", async () => {
    const onUploadTxt = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[]}
        state="ready"
        onUploadTxt={onUploadTxt}
      />
    );

    fireEvent.drop(screen.getByRole("button", { name: "拖拽上传小说原文" }), {
      dataTransfer: {
        files: [createMockFile("book.epub", "application/epub+zip", "data")]
      }
    });

    expect(onUploadTxt).not.toHaveBeenCalled();
    expect(screen.getByText("仅支持 .txt 或 .md 小说文件")).toBeInTheDocument();
  });

  it("rejects dropping more than one novel file at a time", () => {
    const onUploadTxt = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[]}
        state="ready"
        onUploadTxt={onUploadTxt}
      />
    );

    fireEvent.drop(screen.getByRole("button", { name: "拖拽上传小说原文" }), {
      dataTransfer: {
        files: [
          new File(["第一本"], "第一本.txt", { type: "text/plain" }),
          new File(["第二本"], "第二本.txt", { type: "text/plain" })
        ]
      }
    });

    expect(screen.getByRole("alert")).toHaveTextContent("每次只能上传一本小说");
    expect(onUploadTxt).not.toHaveBeenCalled();
  });

  it("builds explicit createJob dto from configured templates, editable windows, ledger strategy, and selected model", async () => {
    const user = userEvent.setup();
    const onCreateJob = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        onCreateJob={onCreateJob}
      />
    );

    expect(screen.getByRole("button", { name: /1 个已选/ })).toBeInTheDocument();

    await user.clear(screen.getByRole("spinbutton", { name: "单次运行章节数" }));
    await user.type(screen.getByRole("spinbutton", { name: "单次运行章节数" }), "4");
    await user.clear(screen.getByRole("spinbutton", { name: "提取章节窗口" }));
    await user.type(screen.getByRole("spinbutton", { name: "提取章节窗口" }), "12");
    expect(screen.getByRole("checkbox", { name: "跳过已提取章节" })).toBeChecked();
    await user.clear(screen.getByRole("spinbutton", { name: "重叠章节数" }));
    await user.type(screen.getByRole("spinbutton", { name: "重叠章节数" }), "0");
    await user.clear(screen.getByRole("spinbutton", { name: "单批次模板数" }));
    await user.type(screen.getByRole("spinbutton", { name: "单批次模板数" }), "2");
    await user.click(screen.getByRole("checkbox", { name: "跳过已提取章节" }));
    await user.selectOptions(screen.getByLabelText("模型服务"), "provider-1");
    await user.selectOptions(screen.getByLabelText("子模型"), "model-a");
    await user.click(screen.getByRole("button", { name: "创建任务" }));

    expect(onCreateJob).toHaveBeenCalledWith({
      bookId: "book-1",
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "model-a",
      modelSelectionMode: "explicit",
      singleRunChapterCount: 4,
      extractionChapterCount: 12,
      overlapChapterCount: 0,
      templateBatchSize: 2,
      skipAlreadyExtracted: false,
      autoRetryOnFailure: true
    });
  });

  it("builds auto createJob dto with the first provider default model", async () => {
    const user = userEvent.setup();
    const onCreateJob = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={multiProviderOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        onCreateJob={onCreateJob}
      />
    );

    expect(screen.getByLabelText("模型服务")).toHaveValue(AUTO_PROVIDER_OPTION_ID);
    expect(screen.queryByLabelText("子模型")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "创建任务" }));

    expect(onCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({
        providerConfigId: "provider-1",
        modelId: "model-b",
        modelSelectionMode: "auto"
      })
    );
  });

  it("shows child model options only for the selected provider", async () => {
    const user = userEvent.setup();
    render(
      <ExtractionPage
        providerOptions={multiProviderOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
      />
    );

    await user.selectOptions(screen.getByLabelText("模型服务"), "provider-1");

    expect(
      within(screen.getByLabelText("子模型")).getAllByRole("option").map((option) => option.textContent)
    ).toEqual(["模型 A", "模型 B"]);

    await user.selectOptions(screen.getByLabelText("模型服务"), "provider-2");

    expect(
      within(screen.getByLabelText("子模型")).getAllByRole("option").map((option) => option.textContent)
    ).toEqual(["Moonshot A"]);
  });

  it("opens template selection in a dedicated dialog entry", async () => {
    const user = userEvent.setup();
    const onTemplateSelectionChange = vi.fn();
    const onOpenTemplateManager = vi.fn();
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        templates={[globalTemplateForTest, projectTemplateForTest]}
        selectedTemplateIds={[globalTemplateForTest.id]}
        onTemplateSelectionChange={onTemplateSelectionChange}
        onOpenTemplateManager={onOpenTemplateManager}
      />
    );

    await user.click(screen.getByRole("button", { name: /选择模板/ }));

    expect(onOpenTemplateManager).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "模板选择" })).not.toBeInTheDocument();
  });

  it("previews selected templates after hovering the selector for half a second", () => {
    vi.useFakeTimers();
    try {
      render(
        <ExtractionPage
          providerOptions={providerOptionsForTest}
          books={[uploadedBookForTest]}
          jobs={[]}
          state="ready"
          templates={[globalTemplateForTest, projectTemplateForTest]}
          selectedTemplateIds={[globalTemplateForTest.id, projectTemplateForTest.id]}
        />
      );

      const trigger = screen.getByRole("button", { name: /选择模板/ });
      const selector = trigger.closest(".template-selector");
      expect(selector).toBeInstanceOf(HTMLElement);

      fireEvent.mouseEnter(selector as HTMLElement);
      act(() => {
        vi.advanceTimersByTime(499);
      });
      expect(screen.queryByRole("region", { name: "已选模板预览" })).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1);
      });

      const preview = screen.getByRole("region", { name: "已选模板预览" });
      expect(within(preview).getByText("世界观模板")).toBeInTheDocument();
      expect(within(preview).getByText("伏笔模板")).toBeInTheDocument();
      expect(preview).toHaveTextContent("仅预览");

      fireEvent.mouseLeave(selector as HTMLElement);
      expect(screen.queryByRole("region", { name: "已选模板预览" })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uploads templates from the extraction page after explicit confirmation", async () => {
    const user = userEvent.setup();
    const onSaveTemplate = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        projectId="project-a"
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[]}
        state="ready"
        templates={[globalTemplateForTest]}
        selectedTemplateIds={[]}
        onSaveTemplate={onSaveTemplate}
      />
    );

    const uploadPanel = screen.getByRole("region", { name: "上传模板" });
    const fileInput = within(uploadPanel).getByLabelText("选择模板文件");

    expect(fileInput).toHaveAttribute("multiple");
    expect(within(uploadPanel).queryByRole("button", { name: "上传模板" })).not.toBeInTheDocument();
    expect(within(uploadPanel).queryByRole("checkbox", { name: "是否全局模板" })).not.toBeInTheDocument();
    expect(within(uploadPanel).queryByRole("button", { name: "手动新增模板" })).not.toBeInTheDocument();

    await user.upload(fileInput, [
      new File(["# 世界规则"], "世界规则.md", { type: "text/markdown" }),
      new File(["伏笔字段"], "伏笔字段.txt", { type: "text/plain" })
    ]);

    expect(onSaveTemplate).not.toHaveBeenCalled();
    expect(within(uploadPanel).getByText("世界规则.md")).toBeInTheDocument();
    expect(within(uploadPanel).getByText("伏笔字段.txt")).toBeInTheDocument();

    await user.click(within(uploadPanel).getByRole("button", { name: "上传模板" }));

    await screen.findByText("已上传 2 个模板");
    expect(onSaveTemplate).toHaveBeenNthCalledWith(1, {
      projectId: "project-a",
      scope: "project",
      name: "世界规则",
      fileName: "世界规则.md",
      body: "# 世界规则"
    });
    expect(onSaveTemplate).toHaveBeenNthCalledWith(2, {
      projectId: "project-a",
      scope: "project",
      name: "伏笔字段",
      fileName: "伏笔字段.txt",
      body: "伏笔字段"
    });

  });

  it("shows empty books, empty models, empty jobs, and opens provider config", async () => {
    const user = userEvent.setup();
    const onOpenProviderConfig = vi.fn();
    render(
      <ExtractionPage
        providerOptions={[]}
        books={[]}
        jobs={[]}
        state="ready"
        onOpenProviderConfig={onOpenProviderConfig}
      />
    );

    expect(screen.getByText("暂无书籍可提取")).toBeInTheDocument();
    expect(screen.getByText("暂无可用模型")).toBeInTheDocument();
    expect(screen.getByText("暂无提取任务")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建任务" })).toBeDisabled();
    expect(screen.getByText("模型状态待确认")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "前往大模型配置" }));

    expect(onOpenProviderConfig).toHaveBeenCalledTimes(1);
  });

  it("renders queue filter buttons with counts and excludes bulk clear completed", async () => {
    const user = userEvent.setup();
    const onJobAction = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running",
            status: "running",
            progressText: "运行窗口",
            createdAt: "2026-07-02T10:00:00.000Z"
          },
          {
            id: "job-paused",
            status: "paused",
            progressText: "暂停窗口",
            createdAt: "2026-07-02T09:00:00.000Z"
          },
          {
            id: "job-failed",
            status: "failed",
            progressText: "失败窗口",
            failureReason: "失败原因",
            createdAt: "2026-07-02T08:00:00.000Z"
          },
          {
            id: "job-completed",
            status: "completed",
            progressText: "完成窗口",
            createdAt: "2026-07-02T07:00:00.000Z"
          },
          {
            id: "job-pending",
            status: "pending",
            progressText: "等待队列",
            createdAt: "2026-07-02T06:00:00.000Z"
          }
        ]}
        state="ready"
        onJobAction={onJobAction}
      />
    );

    const jobPanel = screen.getByRole("region", { name: "提取任务" });
    const filterGroup = within(jobPanel).getByRole("group", { name: "任务状态筛选" });

    expect(within(filterGroup).getAllByRole("button").map((button) => button.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "全部 5",
      "进行中 1",
      "暂停 1",
      "失败 1",
      "已完成 1"
    ]);
    expect(within(filterGroup).getByRole("button", { name: "全部 5" })).toHaveAttribute("aria-pressed", "true");
    expect(within(jobPanel).getByText("5 项")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清空已完成" })).not.toBeInTheDocument();

    await user.click(within(filterGroup).getByRole("button", { name: "暂停 1" }));

    expect(within(filterGroup).getByRole("button", { name: "暂停 1" })).toHaveAttribute("aria-pressed", "true");
    expect(within(jobPanel).getByText("1 项")).toBeInTheDocument();
    expect(within(jobPanel).getByText("暂停窗口")).toBeInTheDocument();
    expect(within(jobPanel).queryByText("等待队列")).not.toBeInTheDocument();
    expect(within(jobPanel).queryByText("运行窗口")).not.toBeInTheDocument();
    expect(within(jobPanel).queryByText("失败窗口")).not.toBeInTheDocument();
    expect(within(jobPanel).queryByText("完成窗口")).not.toBeInTheDocument();
    expect(within(jobPanel).queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();

    await user.click(within(jobPanel).getByRole("button", { name: "继续" }));

    expect(onJobAction).toHaveBeenCalledWith("job-paused", "resume");
  });

  it("renders advanced job cards with structured progress, timing, summary, and output action", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T11:05:32.000Z"));
    const onOpenOutputDirectory = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running",
            status: "running",
            progressText: "窗口 2/6",
            progress: { completedWindowCount: 2, totalWindowCount: 5, percent: 40 },
            timing: {
              startedAt: "2026-07-02T11:00:00.000Z",
              elapsedMs: 332_000,
              estimatedTotalMs: 478_000,
              estimateState: "available"
            } as never,
            inputSummary: {
              bookDisplayName: "凡人修仙传",
              templateNames: ["丹药分析", "人物关系"],
              modelId: "deepseek-chat"
            },
            logFilePath: "runs/job-running/logs/live.txt",
            createdAt: "2026-07-02T11:00:00.000Z"
          },
          {
            id: "job-completed",
            status: "completed",
            progressText: "完成窗口",
            progress: { completedWindowCount: 4, totalWindowCount: 4, percent: 100 },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:12:48.000Z",
              elapsedMs: 768_000,
              estimateState: "unknown"
            },
            output: { outputDirectoryLabel: "凡人修仙传", canOpenOutputDirectory: true },
            inputSummary: {
              bookDisplayName: "已完成的书",
              templateNames: ["世界观模板"],
              modelId: "deepseek-reasoner"
            },
            createdAt: "2026-07-02T10:00:00.000Z"
          }
        ]}
        state="ready"
        onOpenOutputDirectory={onOpenOutputDirectory}
      />
    );

    expect(screen.getByRole("heading", { name: "凡人修仙传" })).toBeInTheDocument();
    expect(screen.queryByText(/模板：/)).not.toBeInTheDocument();
    expect(screen.queryByText("丹药分析、人物关系")).not.toBeInTheDocument();
    expect(screen.getByText("模型：deepseek-chat")).toBeInTheDocument();
    expect(screen.getByText("2 / 5")).toBeInTheDocument();
    expect(screen.getByText("40%")).toBeInTheDocument();
    const runningProgress = screen.getByRole("progressbar", { name: "任务进度 40%" });
    const runningProgressBar = runningProgress.querySelector(".progress-meter__bar");
    expect(runningProgress).toHaveClass("progress-meter");
    expect(runningProgressBar).toHaveClass("job-card__progress-bar--running");
    expect(runningProgressBar).toHaveStyle({ width: "40%" });
    expect(screen.getByText("已用时：00:05:32")).toBeInTheDocument();
    expect(screen.getByText("预计总耗时：00:07:58")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "已完成的书" })).toBeInTheDocument();
    expect(screen.queryByText("世界观模板")).not.toBeInTheDocument();
    expect(screen.getByText("模型：deepseek-reasoner")).toBeInTheDocument();
    expect(screen.getByText("完成时间：2026-07-02 18:12:48")).toBeInTheDocument();
    const completedCard = screen.getByRole("heading", { name: "已完成的书" }).closest("li");
    expect(completedCard).toBeInstanceOf(HTMLElement);
    const outputButton = within(completedCard as HTMLElement).getByRole("button", { name: "打开输出目录" });
    expect(outputButton.closest(".job-log-actions")).toBeInTheDocument();

    fireEvent.click(outputButton);

    expect(onOpenOutputDirectory).toHaveBeenCalledWith("job-completed");
  });

  it("refreshes running elapsed time every second while keeping estimated total time stable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T11:00:05.000Z"));

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running-live-time",
            status: "running",
            progressText: "窗口 1/4",
            progress: { completedWindowCount: 1, totalWindowCount: 4, percent: 25 },
            timing: {
              startedAt: "2026-07-02T11:00:00.000Z",
              elapsedMs: 5_000,
              estimatedTotalMs: 80_000,
              estimateState: "available"
            } as never,
            inputSummary: {
              bookDisplayName: "实时计时小说",
              templateNames: [],
              modelId: "deepseek-chat"
            }
          }
        ]}
        state="ready"
      />
    );

    expect(screen.getByText("已用时：00:00:05")).toBeInTheDocument();
    expect(screen.getByText("预计总耗时：00:01:20")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });

    expect(screen.getByText("已用时：00:00:06")).toBeInTheDocument();
    expect(screen.getByText("预计总耗时：00:01:20")).toBeInTheDocument();
  });

  it("keeps elapsed time frozen while a running job waits for Token Plan reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T13:18:07.000Z"));

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-token-plan-waiting",
            status: "running",
            progressText: "等待 Token Plan 重置",
            progress: { completedWindowCount: 1, totalWindowCount: 4, percent: 25 },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              elapsedMs: 127_000,
              elapsedUpdatedAt: "2026-07-02T10:02:07.000Z",
              elapsedTimerState: "waiting_token_plan",
              estimatedTotalMs: 3_190_000,
              estimateState: "available"
            } as never,
            inputSummary: {
              bookDisplayName: "额度等待小说",
              templateNames: [],
              modelId: "MiniMax-M3"
            }
          }
        ]}
        state="ready"
      />
    );

    expect(screen.getByText("已用时：00:02:07")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText("已用时：00:02:07")).toBeInTheDocument();
    expect(screen.getByText("预计总耗时：00:53:10")).toBeInTheDocument();
  });

  it("renders and opens the output directory action for running jobs", () => {
    const onOpenOutputDirectory = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running-output",
            status: "running",
            progressText: "窗口 1/4",
            output: { outputDirectoryLabel: "未完成输出", canOpenOutputDirectory: true },
            createdAt: "2026-07-02T11:00:00.000Z"
          }
        ]}
        state="ready"
        onOpenOutputDirectory={onOpenOutputDirectory}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "打开输出目录" }));

    expect(onOpenOutputDirectory).toHaveBeenCalledWith("job-running-output");
  });

  it("renders paused remaining time and failed reason with failure timestamp", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-paused",
            status: "paused",
            progressText: "窗口 1/4",
            progress: { completedWindowCount: 1, totalWindowCount: 4, percent: 25 },
            timing: {
              elapsedMs: 180_000,
              estimatedTotalMs: 420_000,
              estimateState: "frozen"
            } as never,
            inputSummary: {
              bookDisplayName: "暂停的书",
              templateNames: [],
              modelId: "model-paused"
            },
            createdAt: "2026-07-02T09:00:00.000Z"
          },
          {
            id: "job-failed",
            status: "failed",
            progressText: "任务失败，5 分钟后自动续跑",
            progress: {
              completedWindowCount: 3,
              totalWindowCount: 5,
              percent: 60
            },
            autoRetryOnFailure: true,
            failureReason: "模型返回格式无效",
            timing: {
              completedAt: "2026-07-02T09:40:30.000Z",
              elapsedMs: 930_000,
              estimateState: "unknown"
            },
            inputSummary: {
              bookDisplayName: "失败的书",
              templateNames: ["失败模板"],
              modelId: "model-failed"
            },
            createdAt: "2026-07-02T09:20:00.000Z"
          }
        ]}
        state="ready"
      />
    );

    expect(screen.getByRole("heading", { name: "暂停的书" })).toBeInTheDocument();
    expect(screen.queryByText(/模板：/)).not.toBeInTheDocument();
    expect(screen.getByText("预计总耗时：已暂停 00:07:00")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "失败的书" })).toBeInTheDocument();
    expect(screen.getByText("模型返回格式无效")).toBeInTheDocument();
    const failureTime = screen.getByText("失败时间：2026-07-02 17:40:30");
    const retryStatus = screen.getByText("任务失败，5 分钟后自动续跑");
    expect(failureTime).toBeInTheDocument();
    expect(retryStatus).toBeInTheDocument();
    expect(failureTime.parentElement).toBe(retryStatus.parentElement);
    expect(failureTime.parentElement).toHaveClass("job-card__failure-meta");
  });

  it("marks job cards with status-specific classes for visual state colors", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running",
            status: "running",
            progressText: "窗口 1/4",
            inputSummary: { bookDisplayName: "运行中的书", templateNames: [], modelId: "model-running" }
          },
          {
            id: "job-failed",
            status: "failed",
            progressText: "窗口 2/4",
            failureReason: "窗口执行失败",
            inputSummary: { bookDisplayName: "失败的书", templateNames: [], modelId: "model-failed" }
          },
          {
            id: "job-completed",
            status: "completed",
            progressText: "完成",
            inputSummary: { bookDisplayName: "完成的书", templateNames: [], modelId: "model-completed" }
          }
        ]}
        state="ready"
      />
    );

    expect(screen.getByRole("heading", { name: "运行中的书" }).closest("li")).toHaveClass(
      "job-card--running"
    );
    expect(screen.getByRole("heading", { name: "失败的书" }).closest("li")).toHaveClass(
      "job-card--failed"
    );
    expect(screen.getByRole("heading", { name: "完成的书" }).closest("li")).toHaveClass(
      "job-card--completed"
    );
  });

  it("shows upload and task loading states", () => {
    render(<ExtractionPage providerOptions={[]} books={[]} jobs={[]} state="loading" />);

    expect(screen.getByLabelText("上传和任务加载中")).toBeInTheDocument();
  });

  it("shows loading error", () => {
    render(
      <ExtractionPage
        providerOptions={[]}
        books={[]}
        jobs={[]}
        state="error"
        errorMessage="读取任务失败"
      />
    );

    expect(screen.getByText("读取任务失败")).toBeInTheDocument();
  });

  it("shows pause when a task is running", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[{ id: "job-1", status: "running", progressText: "1/3", tokenText: "输入 10 / 输出 5" }]}
        state="ready"
      />
    );

    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
  });

  it("shows a disabled pending pause control while the current window is finishing", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[{ id: "job-pausing", status: "pause_requested", progressText: "1/3" }]}
        state="ready"
      />
    );

    const jobPanel = screen.getByRole("region", { name: "提取任务" });
    expect(within(jobPanel).getAllByText("暂停中")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "暂停中" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
  });

  it("shows continue and restart when a task is paused", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[{ id: "job-2", status: "paused", progressText: "1/3", tokenText: "输入 10 / 输出 5" }]}
        state="ready"
      />
    );

    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新开始" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();
  });

  it("shows failure reason and retry entries when a task failed", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[{ id: "job-3", status: "failed", progressText: "2/3", failureReason: "模型返回格式无效" }]}
        state="ready"
      />
    );

    expect(screen.getByText("模型返回格式无效")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新开始" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除任务" })).toBeInTheDocument();
  });

  it("toggles failed-job automatic retry from the task card", async () => {
    const user = userEvent.setup();
    const onRetryPolicyChange = vi.fn().mockResolvedValue(undefined);

    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-retry",
            status: "failed",
            progressText: "2/3",
            autoRetryOnFailure: false
          }
        ]}
        state="ready"
        onRetryPolicyChange={onRetryPolicyChange}
      />
    );

    await user.click(screen.getByRole("checkbox", { name: "失败后自动续跑" }));

    expect(onRetryPolicyChange).toHaveBeenCalledWith("job-retry", true);
  });

  it("keeps the automatic retry toggle editable while a task is running", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-running-retry",
            status: "running",
            progressText: "1/3",
            autoRetryOnFailure: true
          }
        ]}
        state="ready"
        onRetryPolicyChange={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByRole("checkbox", { name: "失败后自动续跑" })).toBeEnabled();
    expect(screen.getAllByText("失败后自动续跑")).toHaveLength(1);
  });

  it("shows automatic retry state and disables the toggle after completion", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-retry-completed",
            status: "completed",
            progressText: "3/3",
            autoRetryOnFailure: true
          }
        ]}
        state="ready"
      />
    );

    expect(screen.getAllByText("失败后自动续跑")).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: "失败后自动续跑" })).toBeDisabled();
  });

  it("orders task rows by creation time with the newest task first inside the active filter", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          {
            id: "job-old",
            status: "failed",
            progressText: "旧任务",
            createdAt: "2026-06-27T09:00:00.000Z"
          },
          {
            id: "job-new",
            status: "failed",
            progressText: "新任务",
            failureReason: "最新失败",
            createdAt: "2026-07-02T09:00:00.000Z"
          },
          {
            id: "job-middle",
            status: "failed",
            progressText: "中间任务",
            createdAt: "2026-06-30T09:00:00.000Z"
          },
          {
            id: "job-running",
            status: "running",
            progressText: "运行任务",
            createdAt: "2026-07-03T09:00:00.000Z"
          }
        ]}
        state="ready"
      />
    );

    const jobPanel = screen.getByRole("region", { name: "提取任务" });
    const filterGroup = within(jobPanel).getByRole("group", { name: "任务状态筛选" });
    fireEvent.click(within(filterGroup).getByRole("button", { name: "失败 3" }));
    const rows = within(jobPanel).getAllByRole("listitem");

    expect(rows[0]).toHaveTextContent("新任务");
    expect(rows[1]).toHaveTextContent("中间任务");
    expect(rows[2]).toHaveTextContent("旧任务");
    expect(within(jobPanel).queryByText("运行任务")).not.toBeInTheDocument();
  });

  it("keeps runners above queued jobs and displays queued retries without stale failure styling", () => {
    const jobs: ExtractionJob[] = [
      { id: "queued", status: "failed", isQueued: true, autoRetryOnFailure: true,
        progressText: "等待可用运行槽", failureReason: "上次失败原因",
        createdAt: "2026-07-03T09:00:00.000Z" },
      { id: "running", status: "running", progressText: "正在执行的任务",
        createdAt: "2026-06-27T09:00:00.000Z" },
      { id: "completed", status: "completed", progressText: "已完成的任务",
        createdAt: "2026-07-04T09:00:00.000Z" }
    ];
    const { rerender } = render(<ExtractionPage providerOptions={providerOptionsForTest}
      books={[]} jobs={jobs} state="ready" />);
    const panel = screen.getByRole("region", { name: "提取任务" });
    const rows = within(panel).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("正在执行的任务");
    expect(rows[1]).toHaveTextContent("排队中");
    expect(rows[1]).toHaveClass("job-card--pending");
    expect(rows[1]).not.toHaveTextContent("上次失败原因");
    expect(rows[1]).not.toHaveTextContent("失败时间");
    expect(rows[2]).toHaveTextContent("已完成的任务");
    fireEvent.click(within(panel).getByRole("button", { name: "进行中 2" }));
    expect(within(panel).getAllByRole("listitem")).toHaveLength(2);
    rerender(<ExtractionPage providerOptions={providerOptionsForTest} books={[]}
      jobs={[
        { ...jobs[0]!, status: "running", isQueued: false, progressText: "续跑任务开始运行" },
        { ...jobs[1]!, status: "completed" }, jobs[2]!
      ]} state="ready" />);
    expect(within(panel).getAllByRole("listitem")).toHaveLength(1);
    expect(within(panel).getAllByRole("listitem")[0]).toHaveTextContent("续跑任务开始运行");
  });

  it("shows start when a task is pending", () => {
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[{ id: "job-4", status: "pending", progressText: "等待排队" }]}
        state="ready"
      />
    );

    expect(screen.getByRole("button", { name: "开始" })).toBeInTheDocument();
  });

  it("renders task action labels from config allowed actions", async () => {
    vi.resetModules();
    vi.doMock("@novel-extractor/config", () => ({
      getTaskStatusConfig: () => ({
        pending: { label: "待开始", allowedActions: ["start"] },
        running: { label: "运行中", allowedActions: ["pause"] },
        pause_requested: { label: "暂停中", allowedActions: [] },
        paused: { label: "已暂停", allowedActions: ["resume"] },
        completed: { label: "已完成", allowedActions: ["delete"] },
        failed: { label: "失败", allowedActions: ["resume", "restart", "delete"] }
      }),
      getTaskActionConfig: () => ({
        start: { label: "配置开始" },
        pause: { label: "配置暂停" },
        resume: { label: "配置继续" },
        restart: { label: "配置重试" },
        delete: { label: "配置删除" }
      }),
      getBuiltInTemplates: () => [
        {
          id: "pill-analysis",
          name: "丹药分析模板",
          description: "提取丹药信息。",
          defaultOutputFileName: "丹药分析.md"
        }
      ],
      getExtractionParameterDefaults: () => ({
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1
      }),
      getDefaultConfig: () => ({
        extractionRuleDefaults: {
          templateBatching: {
            maxTemplatesPerCall: 1
          }
        }
      })
    }));
    const { ExtractionPage: ConfiguredExtractionPage } = await import("./ExtractionPage");

    render(
      <ConfiguredExtractionPage
        providerOptions={providerOptionsForTest}
        books={[]}
        jobs={[
          { id: "job-running", status: "running" },
          { id: "job-paused", status: "paused" },
          { id: "job-failed", status: "failed" },
          { id: "job-pending", status: "pending" }
        ]}
        state="ready"
      />
    );

    expect(screen.getByRole("button", { name: "配置暂停" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "配置继续" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "配置重试" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "配置删除" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "配置开始" })).toBeInTheDocument();
  });

  it("calls configured task actions from job rows", async () => {
    const user = userEvent.setup();
    const onJobAction = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[
          { id: "job-running", status: "running", progressText: "窗口 1/3" },
          { id: "job-paused", status: "paused", progressText: "窗口 1/3" }
        ]}
        state="ready"
        onJobAction={onJobAction}
      />
    );

    await user.click(screen.getByRole("button", { name: "暂停" }));
    await user.click(screen.getByRole("button", { name: "继续" }));

    expect(onJobAction).toHaveBeenCalledTimes(2);
    expect(onJobAction).toHaveBeenNthCalledWith(1, "job-running", "pause");
    expect(onJobAction).toHaveBeenNthCalledWith(2, "job-paused", "resume");
  });

  it("routes failed task continue and restart actions", async () => {
    const user = userEvent.setup();
    const onJobAction = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[
          { id: "job-failed", status: "failed", progressText: "窗口 7/10", failureReason: "窗口执行失败" }
        ]}
        state="ready"
        onJobAction={onJobAction}
      />
    );

    const failedRow = screen.getByText("窗口执行失败").closest("li");
    expect(failedRow).toBeInstanceOf(HTMLElement);

    await user.click(within(failedRow as HTMLElement).getByRole("button", { name: "继续" }));
    await user.click(within(failedRow as HTMLElement).getByRole("button", { name: "重新开始" }));

    expect(onJobAction).toHaveBeenNthCalledWith(1, "job-failed", "resume");
    expect(onJobAction).toHaveBeenNthCalledWith(2, "job-failed", "restart");
  });

  it("confirms deletion without claiming shared report files are deleted", async () => {
    const user = userEvent.setup();
    const onDeleteJob = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[{ id: "job-failed", status: "failed", progressText: "2/3", failureReason: "模型返回格式无效" }]}
        state="ready"
        onDeleteJob={onDeleteJob}
      />
    );

    await user.click(screen.getByRole("button", { name: "删除任务" }));

    const dialog = screen.getByRole("dialog", { name: "确认删除任务" });
    expect(dialog).toHaveTextContent("只移除任务记录和运行日志索引");
    expect(dialog).toHaveTextContent("共享报告文件不在本次操作范围内");
    expect(dialog).not.toHaveTextContent("删除共享报告文件");

    await user.click(screen.getByRole("button", { name: "确认删除" }));

    expect(onDeleteJob).toHaveBeenCalledWith("job-failed");
  });

  it("expands a job progress log and opens the full log on demand", async () => {
    const user = userEvent.setup();
    const onReadJobLog = vi.fn().mockResolvedValue(
      "15:30:12 开始任务：凡人修仙传.txt\n15:30:13 请求模型：窗口 1/3，第 1 轮"
    );
    const onOpenJobLog = vi.fn().mockResolvedValue(undefined);
    render(
      <ExtractionPage
        providerOptions={providerOptionsForTest}
        books={[uploadedBookForTest]}
        jobs={[
          {
            id: "job-running",
            status: "running",
            progressText: "窗口 1/3",
            logFilePath: "runs/job-running/logs/20260630-153012.txt"
          }
        ]}
        state="ready"
        onOpenJobLog={onOpenJobLog}
        onReadJobLog={onReadJobLog}
      />
    );

    expect(screen.queryByText(/开始任务/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "展开流程" }));

    expect(onReadJobLog).toHaveBeenCalledWith("job-running");
    expect(await screen.findByText(/开始任务/)).toBeInTheDocument();
    expect(screen.getByText(/请求模型/)).toBeInTheDocument();
    expect(screen.queryByText(/\[大模型请求\]\[Prompt\]/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "打开完整日志" }));
    expect(onOpenJobLog).toHaveBeenCalledWith("job-running");
  });

  it("scrolls the progress log to the bottom every time it is expanded", async () => {
    const user = userEvent.setup();
    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.tagName === "PRE" ? 900 : 0;
      }
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.tagName === "PRE" ? 120 : 0;
      }
    });

    const onReadJobLog = vi.fn().mockResolvedValue(
      Array.from({ length: 40 }, (_, index) => `15:30:${String(index).padStart(2, "0")} 流程 ${index}`).join("\n")
    );

    try {
      render(
        <ExtractionPage
          providerOptions={providerOptionsForTest}
          books={[uploadedBookForTest]}
          jobs={[
            {
              id: "job-running",
              status: "running",
              progressText: "窗口 1/3",
              logFilePath: "runs/job-running/logs/20260630-153012.txt"
            }
          ]}
          state="ready"
          onReadJobLog={onReadJobLog}
        />
      );

      await user.click(screen.getByRole("button", { name: "展开流程" }));
      const logText = await screen.findByText(/流程 39/);
      const logElement = logText.closest("pre");
      expect(logElement).not.toBeNull();
      expect(logElement?.scrollTop).toBe(900);

      if (!logElement) {
        return;
      }

      logElement.scrollTop = 240;
      fireEvent.scroll(logElement);
      await user.click(screen.getByRole("button", { name: "收起流程" }));
      await user.click(screen.getByRole("button", { name: "展开流程" }));

      const reopenedLogElement = await screen.findByText(/流程 39/).then((node) => node.closest("pre"));
      expect(reopenedLogElement?.scrollTop).toBe(900);
    } finally {
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
      }
      if (clientHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
      }
    }
  });

  it("shows local scrollbars while extraction panes scroll and hides them after half a second", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <ExtractionPage
          providerOptions={providerOptionsForTest}
          books={[uploadedBookForTest]}
          jobs={[
            { id: "job-1", status: "completed", progressText: "完成 1" },
            { id: "job-2", status: "completed", progressText: "完成 2" }
          ]}
          state="ready"
        />
      );

      const novelList = container.querySelector(".novel-library-panel > .novel-book-list");
      const jobList = container.querySelector(".jobs-panel > .job-list");
      expect(novelList).toBeInstanceOf(HTMLElement);
      expect(jobList).toBeInstanceOf(HTMLElement);
      expect(container.querySelector(".extraction-layout")).not.toHaveClass("transient-scrollbar");
      expect(novelList).toHaveClass("transient-scrollbar");
      expect(jobList).toHaveClass("transient-scrollbar");
      expect(novelList).not.toHaveClass("transient-scrollbar--active");
      expect(jobList).not.toHaveClass("transient-scrollbar--active");

      fireEvent.scroll(novelList as HTMLElement);
      fireEvent.scroll(jobList as HTMLElement);

      expect(novelList).toHaveClass("transient-scrollbar--active");
      expect(jobList).toHaveClass("transient-scrollbar--active");

      act(() => {
        vi.advanceTimersByTime(499);
      });
      expect(novelList).toHaveClass("transient-scrollbar--active");
      expect(jobList).toHaveClass("transient-scrollbar--active");

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(novelList).not.toHaveClass("transient-scrollbar--active");
      expect(jobList).not.toHaveClass("transient-scrollbar--active");
    } finally {
      vi.useRealTimers();
    }
  });
});

function createMockFile(fileName: string, type: string, content: string): File {
  return new File([content], fileName, { type });
}
