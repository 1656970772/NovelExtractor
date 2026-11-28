/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SafeMarkdownPreviewDto } from "../../../shared/ipcTypes";
import { MarkdownPreview } from "./MarkdownPreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const preview: SafeMarkdownPreviewDto = {
  reportId: "report-1",
  html: [
    '<h1 id="heading-1">报告标题</h1>',
    '<h2 id="heading-2">报告分组</h2>',
    '<h3 id="heading-3">第一张卡片</h3>',
    '<h4 id="heading-4">卡片字段</h4>',
    '<h3 id="heading-5">第二张卡片</h3>'
  ].join(""),
  headings: [
    { id: "heading-1", depth: 1, text: "报告标题" },
    { id: "heading-2", depth: 2, text: "报告分组" },
    { id: "heading-3", depth: 3, text: "第一张卡片" },
    { id: "heading-4", depth: 4, text: "卡片字段" },
    { id: "heading-5", depth: 3, text: "第二张卡片" }
  ],
  generatedAt: "2026-09-04T00:00:00.000Z"
};

describe("MarkdownPreview card navigator", () => {
  it("uses only level-three headings and jumps inside the report with keyboard controls", () => {
    const { container } = render(<MarkdownPreview preview={preview} state="ready" />);
    const article = screen.getByLabelText("安全 Markdown 预览");
    const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });
    const secondHeading = container.querySelector<HTMLElement>("#heading-5");
    const scrollTo = vi.fn();

    Object.defineProperties(article, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 1_000 },
      scrollTo: { configurable: true, value: scrollTo }
    });
    Object.defineProperty(secondHeading, "offsetTop", { configurable: true, value: 600 });

    expect(screen.getByRole("navigation", { name: "报告卡片导航" })).toBeInTheDocument();
    const baseNodes = container.querySelectorAll<HTMLElement>(".report-card-map__node--base");
    expect(baseNodes).toHaveLength(2);
    expect(baseNodes[0]).toHaveStyle({ top: "calc(50% - 6px)" });
    expect(baseNodes[1]).toHaveStyle({ top: "calc(50% + 6px)" });
    expect(scrollbar).toHaveAttribute("aria-controls", article.id);
    expect(scrollbar).toHaveAttribute("aria-valuemax", "2");
    expect(scrollbar).toHaveAttribute("aria-valuetext", "第 1 张，共 2 张：第一张卡片");

    fireEvent.focus(scrollbar);
    expect(container.querySelector(".report-card-map__tooltip")).toHaveTextContent("第一张卡片");

    fireEvent.keyDown(scrollbar, { key: "ArrowDown" });

    expect(scrollbar).toHaveAttribute("aria-valuenow", "2");
    expect(scrollbar).toHaveAttribute("aria-valuetext", "第 2 张，共 2 张：第二张卡片");
    expect(container.querySelector(".report-card-map__tooltip")).toHaveTextContent("第二张卡片");
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 584 });
  });

  it("uses an immediate local jump when reduced motion is requested", () => {
    const matchMedia = vi.fn().mockReturnValue({ matches: true });
    vi.stubGlobal("matchMedia", matchMedia);
    const { container } = render(<MarkdownPreview preview={preview} state="ready" />);
    const article = screen.getByLabelText("安全 Markdown 预览");
    const secondHeading = container.querySelector<HTMLElement>("#heading-5");
    const scrollTo = vi.fn();

    Object.defineProperties(article, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 1_000 },
      scrollTo: { configurable: true, value: scrollTo }
    });
    Object.defineProperty(secondHeading, "offsetTop", { configurable: true, value: 600 });

    fireEvent.keyDown(screen.getByRole("scrollbar", { name: "报告卡片滚动导航" }), {
      key: "End"
    });

    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "auto", top: 584 });
  });

  it("coalesces production scroll events and synchronizes the active card in animation frames", () => {
    const restoreLayout = mockReportLayout({
      clientHeight: 300,
      offsetForId: (id) => ({ "heading-3": 100, "heading-5": 500 })[id] ?? 0,
      scrollHeight: 1_000
    });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      })
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      render(<MarkdownPreview preview={preview} state="ready" />);
      const article = screen.getByLabelText("安全 Markdown 预览");
      const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });

      act(() => frames.shift()?.(0));
      expect(scrollbar).toHaveAttribute("aria-valuenow", "1");

      article.scrollTop = 460;
      fireEvent.scroll(article);
      fireEvent.scroll(article);
      expect(frames).toHaveLength(1);
      expect(scrollbar).toHaveAttribute("aria-valuenow", "1");

      act(() => frames.shift()?.(16));
      expect(scrollbar).toHaveAttribute("aria-valuenow", "2");
      expect(scrollbar).toHaveAttribute("aria-valuetext", "第 2 张，共 2 张：第二张卡片");
    } finally {
      restoreLayout();
    }
  });

  it("shows the nearest card name on hover and clicks only the local report scroller", () => {
    const restoreLayout = mockReportLayout({
      clientHeight: 300,
      offsetForId: (id) => ({ "heading-3": 100, "heading-5": 500 })[id] ?? 0,
      scrollHeight: 1_000
    });
    vi.stubGlobal("requestAnimationFrame", undefined);
    vi.stubGlobal("cancelAnimationFrame", undefined);

    try {
      const { container } = render(<MarkdownPreview preview={preview} state="ready" />);
      const article = screen.getByLabelText("安全 Markdown 预览");
      const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });
      const scrollTo = vi.fn();
      Object.defineProperty(article, "scrollTo", { configurable: true, value: scrollTo });
      vi.spyOn(scrollbar, "getBoundingClientRect").mockReturnValue(createRect(100));

      fireEvent.pointerMove(scrollbar, { clientY: 90 });
      expect(container.querySelector('[data-distance="0"]')).toHaveAttribute("data-card-index", "1");
      expect(container.querySelector(".report-card-map__tooltip")).toHaveTextContent("第二张卡片");

      fireEvent.pointerLeave(scrollbar);
      expect(container.querySelector(".report-card-map__tooltip")).not.toBeInTheDocument();

      fireEvent.click(scrollbar, { clientY: 90, detail: 1 });
      expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 484 });
      expect(document.documentElement.scrollTop).toBe(0);
    } finally {
      restoreLayout();
    }
  });

  it("moves a seven-node emphasis wave with the hovered card", () => {
    const headings = Array.from({ length: 9 }, (_, index) => ({
      id: `wave-heading-${index + 1}`,
      depth: 3,
      text: `波形卡片 ${index + 1}`
    }));
    const wavePreview: SafeMarkdownPreviewDto = {
      ...preview,
      html: headings.map((heading) => `<h3 id="${heading.id}">${heading.text}</h3>`).join(""),
      headings
    };
    vi.stubGlobal("requestAnimationFrame", undefined);
    vi.stubGlobal("cancelAnimationFrame", undefined);

    const { container } = render(<MarkdownPreview preview={wavePreview} state="ready" />);
    const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });
    vi.spyOn(scrollbar, "getBoundingClientRect").mockReturnValue(createRect(100));

    fireEvent.pointerMove(scrollbar, { clientY: 50 });

    expect(container.querySelectorAll(".report-card-map__node--indicator")).toHaveLength(7);
    expect(getIndicator(container, 4)).toHaveAttribute("data-distance", "0");
    expect(getIndicator(container, 3)).toHaveAttribute("data-distance", "1");
    expect(getIndicator(container, 5)).toHaveAttribute("data-distance", "1");
    expect(getIndicator(container, 2)).toHaveAttribute("data-distance", "2");
    expect(getIndicator(container, 6)).toHaveAttribute("data-distance", "2");
    expect(getIndicator(container, 1)).toHaveAttribute("data-distance", "3");
    expect(getIndicator(container, 7)).toHaveAttribute("data-distance", "3");
    expect(getIndicator(container, 0)).not.toBeInTheDocument();
    expect(getIndicator(container, 8)).not.toBeInTheDocument();

    fireEvent.pointerMove(scrollbar, { clientY: 62 });
    expect(getIndicator(container, 5)).toHaveAttribute("data-distance", "0");
    expect(getIndicator(container, 4)).toHaveAttribute("data-distance", "1");
  });

  it("keeps the plain local preview when a report has no card headings", () => {
    const withoutCards: SafeMarkdownPreviewDto = {
      ...preview,
      html: '<h1 id="heading-1">报告标题</h1>',
      headings: [{ id: "heading-1", depth: 1, text: "报告标题" }]
    };
    const { container } = render(<MarkdownPreview preview={withoutCards} state="ready" />);

    expect(screen.queryByRole("navigation", { name: "报告卡片导航" })).not.toBeInTheDocument();
    expect(container.querySelector(".report-preview__body")).not.toBeInTheDocument();
    expect(screen.getByLabelText("安全 Markdown 预览")).toHaveClass("asset-scroll-region");
  });

  it("keeps the active index valid when a report refresh removes card headings", () => {
    const { rerender } = render(<MarkdownPreview preview={preview} state="ready" />);
    const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });
    fireEvent.keyDown(scrollbar, { key: "End" });
    expect(scrollbar).toHaveAttribute("aria-valuenow", "2");

    const refreshedPreview: SafeMarkdownPreviewDto = {
      ...preview,
      html: '<h3 id="heading-1">刷新后的卡片</h3>',
      headings: [{ id: "heading-1", depth: 3, text: "刷新后的卡片" }]
    };
    rerender(<MarkdownPreview preview={refreshedPreview} state="ready" />);

    expect(screen.getByRole("scrollbar", { name: "报告卡片滚动导航" }))
      .toHaveAttribute("aria-valuenow", "1");
    expect(screen.getByRole("scrollbar", { name: "报告卡片滚动导航" }))
      .toHaveAttribute("aria-valuemax", "1");
  });

  it("compresses dense nodes evenly while keeping the navigator on one keyboard stop", () => {
    const headings = Array.from({ length: 1_034 }, (_, index) => ({
      id: `heading-${index + 1}`,
      depth: 3,
      text: `卡片 ${index + 1}`
    }));
    const densePreview: SafeMarkdownPreviewDto = {
      ...preview,
      html: headings.map((heading) => `<h3 id="${heading.id}">${heading.text}</h3>`).join(""),
      headings
    };
    const restoreLayout = mockReportLayout({
      clientHeight: 300,
      offsetForId: (id) => (Number(id.replace("heading-", "")) - 1) * 10,
      scrollHeight: 10_340
    });
    vi.stubGlobal("requestAnimationFrame", undefined);
    vi.stubGlobal("cancelAnimationFrame", undefined);

    try {
      const { container } = render(<MarkdownPreview preview={densePreview} state="ready" />);
      const article = screen.getByLabelText("安全 Markdown 预览");
      const navigator = screen.getByRole("navigation", { name: "报告卡片导航" });
      const scrollbar = screen.getByRole("scrollbar", { name: "报告卡片滚动导航" });
      const baseNodes = container.querySelectorAll<HTMLElement>(".report-card-map__node--base");
      const scrollTo = vi.fn();
      Object.defineProperty(article, "scrollTo", { configurable: true, value: scrollTo });

      expect(baseNodes).toHaveLength(1_034);
      const firstOffset = getNodeOffset(baseNodes[0]);
      const firstGap = getNodeOffset(baseNodes[1]) - firstOffset;
      const middleGap = getNodeOffset(baseNodes[517]) - getNodeOffset(baseNodes[516]);
      expect(firstOffset).toBeCloseTo(-140, 3);
      expect(firstGap).toBeLessThan(1);
      expect(middleGap).toBeCloseTo(firstGap, 10);
      expect(getNodeOffset(baseNodes[1_033])).toBeCloseTo(140, 3);
      expect(navigator.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
      expect(scrollbar).toHaveAttribute("aria-valuemax", "1034");

      fireEvent.keyDown(scrollbar, { key: "End" });
      expect(scrollbar).toHaveAttribute("aria-valuenow", "1034");
      expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 10_040 });
    } finally {
      restoreLayout();
    }
  });
});

interface MockReportLayoutOptions {
  clientHeight: number;
  offsetForId: (id: string) => number;
  scrollHeight: number;
}

function mockReportLayout(options: MockReportLayoutOptions): () => void {
  const properties = ["offsetTop", "scrollHeight", "clientHeight"] as const;
  const descriptors = new Map(
    properties.map((property) => [
      property,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, property)
    ])
  );

  Object.defineProperties(HTMLElement.prototype, {
    offsetTop: {
      configurable: true,
      get(this: HTMLElement) {
        return options.offsetForId(this.id);
      }
    },
    scrollHeight: {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("aria-label") === "安全 Markdown 预览"
          ? options.scrollHeight
          : 0;
      }
    },
    clientHeight: {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("aria-label") === "安全 Markdown 预览"
          ? options.clientHeight
          : 0;
      }
    }
  });

  return () => {
    for (const property of properties) {
      const descriptor = descriptors.get(property);
      if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, property, descriptor);
      } else {
        delete HTMLElement.prototype[property];
      }
    }
  };
}

function createRect(height: number): DOMRect {
  return {
    bottom: height,
    height,
    left: 0,
    right: 24,
    top: 0,
    width: 24,
    x: 0,
    y: 0,
    toJSON: () => ({})
  };
}

function getIndicator(container: HTMLElement, index: number): HTMLElement | null {
  return container.querySelector(
    `.report-card-map__node--indicator[data-card-index="${index}"]`
  );
}

function getNodeOffset(node: HTMLElement | undefined): number {
  const match = node?.style.top.match(/^calc\(50% ([+-]) ([\d.]+)px\)$/);
  if (!match) {
    throw new Error(`Unexpected node position: ${node?.style.top ?? "missing"}`);
  }
  const value = Number(match[2]);
  return match[1] === "-" ? -value : value;
}
