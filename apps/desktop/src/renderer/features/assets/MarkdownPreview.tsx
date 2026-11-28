import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  UIEvent
} from "react";
import type { SafeMarkdownPreviewDto } from "../../../shared/ipcTypes";
import type { ResourceState } from "./assetsViewModel";

const CARD_HEADING_DEPTH = 3;
const CARD_SCROLL_OFFSET_PX = 16;
const ACTIVE_HEADING_LINE_PX = 64;
const DEFAULT_NODE_GAP_PX = 12;
const NODE_EDGE_INSET_PX = 2;
const NAVIGATOR_VERTICAL_PADDING_PX = 16;

interface CardHeading {
  id: string;
  text: string;
}

interface MarkdownPreviewContentProps {
  preview: SafeMarkdownPreviewDto;
}

interface ReportCardMapNodesProps {
  headings: CardHeading[];
  offsets: number[];
}

export interface MarkdownPreviewProps {
  preview?: SafeMarkdownPreviewDto | null;
  state: ResourceState;
  errorMessage?: string;
}

export function MarkdownPreview({
  preview = null,
  state,
  errorMessage
}: MarkdownPreviewProps) {
  if (state === "loading") {
    return (
      <div className="paper-preview__loading" aria-label="报告预览加载中">
        正在加载报告预览
      </div>
    );
  }

  if (state === "error") {
    return (
      <div className="state-banner state-banner--danger" role="alert">
        {errorMessage ?? "读取预览失败"}
      </div>
    );
  }

  if (!preview) {
    return <p className="empty-text">选择报告后可预览内容</p>;
  }

  return <MarkdownPreviewContent key={preview.reportId} preview={preview} />;
}

function MarkdownPreviewContent({ preview }: MarkdownPreviewContentProps) {
  const navigatorId = useId();
  const articleId = `${navigatorId}-preview`;
  const articleRef = useRef<HTMLElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const headingElementsRef = useRef<Array<HTMLElement | undefined>>([]);
  const headingOffsetsRef = useRef<number[]>([]);
  const cardHeadings = useMemo<CardHeading[]>(
    () =>
      preview.headings
        .filter((heading) => heading.depth === CARD_HEADING_DEPTH)
        .map(({ id, text }) => ({ id, text })),
    [preview.headings]
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [isNavigatorFocused, setNavigatorFocused] = useState(false);
  const [navigatorHeight, setNavigatorHeight] = useState(0);
  const nodeOffsets = useMemo(
    () => getCenteredNodeOffsets(cardHeadings.length, navigatorHeight),
    [cardHeadings.length, navigatorHeight]
  );
  const resolvedActiveIndex = clamp(activeIndex, 0, Math.max(0, cardHeadings.length - 1));

  useEffect(() => {
    const article = articleRef.current;
    if (!article || cardHeadings.length === 0) {
      return;
    }

    const measure = () => {
      const headingElements = getHeadingElements(article, cardHeadings);
      const fallbackOffsets = getFallbackHeadingOffsets(cardHeadings.length, article.scrollHeight);
      const offsets = headingElements.map(
        (element, index) => element?.offsetTop ?? fallbackOffsets[index] ?? 0
      );

      headingElementsRef.current = headingElements;
      headingOffsetsRef.current = offsets;
      setNavigatorHeight(Math.max(0, article.clientHeight - NAVIGATOR_VERTICAL_PADDING_PX));
      setActiveIndex(() => getActiveHeadingIndex(article, offsets));
    };

    let measureFrame: number | null = null;
    if (typeof window.requestAnimationFrame === "function") {
      measureFrame = window.requestAnimationFrame(measure);
    } else {
      measure();
    }

    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    resizeObserver?.observe(article);

    return () => {
      resizeObserver?.disconnect();
      if (measureFrame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(measureFrame);
      }
      if (scrollFrameRef.current !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, [cardHeadings]);

  function syncActiveHeading(article: HTMLElement): void {
    const offsets = headingOffsetsRef.current;
    if (offsets.length === 0) {
      return;
    }
    setActiveIndex(() => getActiveHeadingIndex(article, offsets));
  }

  function handleScroll(event: UIEvent<HTMLElement>): void {
    const article = event.currentTarget;
    if (scrollFrameRef.current !== null) {
      return;
    }
    if (typeof window.requestAnimationFrame !== "function") {
      syncActiveHeading(article);
      return;
    }
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      syncActiveHeading(article);
    });
  }

  function jumpToCard(index: number): void {
    const article = articleRef.current;
    const heading = cardHeadings[index];
    if (!article || !heading) {
      return;
    }

    const headingElement =
      headingElementsRef.current[index] ?? getHeadingElements(article, [heading])[0];
    const headingTop = headingElement?.offsetTop ?? headingOffsetsRef.current[index];
    if (headingTop === undefined) {
      return;
    }

    const maxScrollTop = Math.max(0, article.scrollHeight - article.clientHeight);
    const top = clamp(headingTop - CARD_SCROLL_OFFSET_PX, 0, maxScrollTop);
    const behavior: ScrollBehavior = window.matchMedia?.("(prefers-reduced-motion: reduce)")
      .matches
      ? "auto"
      : "smooth";

    if (typeof article.scrollTo === "function") {
      article.scrollTo({ behavior, top });
    } else {
      article.scrollTop = top;
    }
    setActiveIndex(index);
  }

  function getPointerIndex(event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>): number {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.height <= 0) {
      return resolvedActiveIndex;
    }
    const pointerOffset = event.clientY - bounds.top - bounds.height / 2;
    return getNearestNodeIndex(nodeOffsets, pointerOffset);
  }

  function handleNavigatorKeyDown(event: KeyboardEvent<HTMLElement>): void {
    let targetIndex = resolvedActiveIndex;
    switch (event.key) {
      case "ArrowDown":
        targetIndex = Math.min(cardHeadings.length - 1, resolvedActiveIndex + 1);
        break;
      case "ArrowUp":
        targetIndex = Math.max(0, resolvedActiveIndex - 1);
        break;
      case "Home":
        targetIndex = 0;
        break;
      case "End":
        targetIndex = cardHeadings.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setHoveredIndex(targetIndex);
    jumpToCard(targetIndex);
  }

  const tooltipIndex = hoveredIndex ?? (isNavigatorFocused ? resolvedActiveIndex : null);
  const tooltipHeading = tooltipIndex === null ? undefined : cardHeadings[tooltipIndex];
  const tooltipOffset = tooltipIndex === null ? undefined : nodeOffsets[tooltipIndex];
  const activeHeading = cardHeadings[resolvedActiveIndex];
  const emphasisIndex = hoveredIndex ?? resolvedActiveIndex;
  const emphasisNodeIndexes = getEmphasisNodeIndexes(emphasisIndex, cardHeadings.length);

  const article = (
    <article
      aria-label="安全 Markdown 预览"
      className="markdown-preview asset-scroll-region"
      dangerouslySetInnerHTML={{ __html: preview.html }}
      id={articleId}
      onScroll={handleScroll}
      ref={articleRef}
      tabIndex={0}
    />
  );

  if (cardHeadings.length === 0) {
    return article;
  }

  return (
    <div className="report-preview__body">
      <nav aria-label="报告卡片导航" className="report-card-map">
        <div
          aria-controls={articleId}
          aria-label="报告卡片滚动导航"
          aria-orientation="vertical"
          aria-valuemax={cardHeadings.length}
          aria-valuemin={1}
          aria-valuenow={resolvedActiveIndex + 1}
          aria-valuetext={`第 ${resolvedActiveIndex + 1} 张，共 ${cardHeadings.length} 张：${activeHeading?.text ?? ""}`}
          className="report-card-map__control"
          onBlur={() => {
            setNavigatorFocused(false);
            setHoveredIndex(null);
          }}
          onClick={(event) => {
            const targetIndex =
              event.detail === 0 ? resolvedActiveIndex : getPointerIndex(event);
            jumpToCard(targetIndex);
          }}
          onFocus={() => setNavigatorFocused(true)}
          onKeyDown={handleNavigatorKeyDown}
          onPointerLeave={() => setHoveredIndex(null)}
          onPointerMove={(event) => setHoveredIndex(getPointerIndex(event))}
          role="scrollbar"
          tabIndex={0}
        >
          <ReportCardMapNodes headings={cardHeadings} offsets={nodeOffsets} />
          {emphasisNodeIndexes.map((nodeIndex) => (
            <span
              aria-hidden="true"
              className="report-card-map__node report-card-map__node--indicator"
              data-card-index={nodeIndex}
              data-distance={Math.abs(nodeIndex - emphasisIndex)}
              key={cardHeadings[nodeIndex]?.id}
              style={{ top: getNodeTop(nodeOffsets[nodeIndex] ?? 0) }}
            />
          ))}
        </div>
      </nav>
      {article}
      {tooltipHeading && tooltipOffset !== undefined ? (
        <span
          aria-hidden="true"
          className="report-card-map__tooltip"
          key={tooltipHeading.id}
          style={
            {
              "--report-card-tooltip-top": getNodeTop(tooltipOffset)
            } as CSSProperties
          }
        >
          {tooltipHeading.text}
        </span>
      ) : null}
    </div>
  );
}

const ReportCardMapNodes = memo(function ReportCardMapNodes({
  headings,
  offsets
}: ReportCardMapNodesProps) {
  return headings.map((heading, index) => (
    <span
      aria-hidden="true"
      className="report-card-map__node report-card-map__node--base"
      key={heading.id}
      style={{ top: getNodeTop(offsets[index] ?? 0) }}
    />
  ));
});

function getHeadingElements(
  article: HTMLElement,
  headings: CardHeading[]
): Array<HTMLElement | undefined> {
  const elementsById = new Map(
    Array.from(article.querySelectorAll<HTMLElement>("h3[id]")).map((element) => [
      element.id,
      element
    ])
  );
  return headings.map((heading) => elementsById.get(heading.id));
}

function getCenteredNodeOffsets(count: number, availableHeight: number): number[] {
  if (count <= 1) {
    return count === 1 ? [0] : [];
  }
  const fittedGap =
    availableHeight > NODE_EDGE_INSET_PX * 2
      ? (availableHeight - NODE_EDGE_INSET_PX * 2) / (count - 1)
      : DEFAULT_NODE_GAP_PX;
  const gap = Math.min(DEFAULT_NODE_GAP_PX, fittedGap);
  const centerIndex = (count - 1) / 2;
  return Array.from(
    { length: count },
    (_, index) => (index - centerIndex) * gap
  );
}

function getNodeTop(offset: number): string {
  const operator = offset < 0 ? "-" : "+";
  return `calc(50% ${operator} ${Math.abs(offset)}px)`;
}

function getEmphasisNodeIndexes(centerIndex: number, count: number): number[] {
  const startIndex = Math.max(0, centerIndex - 3);
  const endIndex = Math.min(count - 1, centerIndex + 3);
  return Array.from(
    { length: Math.max(0, endIndex - startIndex + 1) },
    (_, offset) => startIndex + offset
  );
}

function getFallbackHeadingOffsets(count: number, contentHeight: number): number[] {
  if (count <= 1) {
    return count === 1 ? [0] : [];
  }
  return Array.from({ length: count }, (_, index) => (index / (count - 1)) * contentHeight);
}

function getNearestNodeIndex(positions: number[], target: number): number {
  if (positions.length <= 1) {
    return 0;
  }

  let low = 0;
  let high = positions.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((positions[middle] ?? 0) < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const previous = Math.max(0, low - 1);
  return Math.abs((positions[low] ?? 0) - target) < Math.abs((positions[previous] ?? 0) - target)
    ? low
    : previous;
}

function getActiveHeadingIndex(article: HTMLElement, offsets: number[]): number {
  if (offsets.length === 0) {
    return 0;
  }
  if (
    article.scrollHeight > article.clientHeight &&
    article.scrollTop + article.clientHeight >= article.scrollHeight - 1
  ) {
    return offsets.length - 1;
  }

  const activationTop =
    article.scrollTop + Math.min(ACTIVE_HEADING_LINE_PX, article.clientHeight * 0.2);
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((offsets[middle] ?? Number.POSITIVE_INFINITY) <= activationTop) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return clamp(low - 1, 0, offsets.length - 1);
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
