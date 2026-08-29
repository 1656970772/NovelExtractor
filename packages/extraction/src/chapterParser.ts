export interface ParsedChapter {
  index: number;
  title: string;
  content: string;
}

export interface ChapterParserOptions {
  maxHeadingLength: number;
  maxUnseparatedChapterTitleLength: number;
  chineseChapterUnits: readonly string[];
  chineseSectionUnits: readonly string[];
  specialChapterHeadings: readonly string[];
  englishChapterUnits: readonly string[];
  englishSectionUnits: readonly string[];
  englishSpecialChapterHeadings: readonly string[];
  sectionTitleSeparator: string;
}

export class ChapterParseError extends Error {
  readonly code = "CHAPTER_PARSE_FAILED";

  constructor(message = "No chapter headings were found") {
    super(message);
    this.name = "ChapterParseError";
  }
}

export const DEFAULT_CHAPTER_PARSER_OPTIONS: Readonly<ChapterParserOptions> = Object.freeze({
  maxHeadingLength: 120,
  maxUnseparatedChapterTitleLength: 28,
  chineseChapterUnits: Object.freeze(["章", "节", "回"]),
  chineseSectionUnits: Object.freeze(["卷", "部", "篇", "集"]),
  specialChapterHeadings: Object.freeze([
    "楔子",
    "序章",
    "序言",
    "前言",
    "引子",
    "尾声",
    "后记",
    "终章",
    "番外",
    "附录"
  ]),
  englishChapterUnits: Object.freeze(["chapter", "section", "episode"]),
  englishSectionUnits: Object.freeze(["volume", "part", "book"]),
  englishSpecialChapterHeadings: Object.freeze([
    "prologue",
    "epilogue",
    "preface",
    "afterword",
    "appendix",
    "interlude"
  ]),
  sectionTitleSeparator: " · "
});

type HeadingKind = "chapter" | "section" | "special";

interface ClassifiedHeading {
  kind: HeadingKind;
  title: string;
  hasSectionContext: boolean;
  hasExplicitTitleBoundary: boolean;
  chapterIdentity: string | null;
  chapterIdentityWithoutSiteSuffix: string | null;
  chapterTitleIdentity: string | null;
}

interface ChapterHeadingMatcher {
  maxHeadingLength: number;
  maxUnseparatedChapterTitleLength: number;
  chapterPatterns: readonly RegExp[];
  chapterCorePatterns: readonly RegExp[];
  chapterTitlePatterns: readonly RegExp[];
  chapterRepeatedOrdinalPatterns: readonly RegExp[];
  sectionQualifiedChapterPatterns: readonly RegExp[];
  sectionPatterns: readonly RegExp[];
  sectionTitlePatterns: readonly RegExp[];
  sectionNestedOrdinalPatterns: readonly RegExp[];
  specialPatterns: readonly RegExp[];
  sectionTitleSeparator: string;
}

interface ParsedChapterAccumulator {
  heading: ClassifiedHeading;
  title: string;
  content: string;
}

const CHINESE_NUMBER = "[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟0-9０-９]+";
const ENGLISH_NUMBER =
  "(?:[0-9０-９]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)";
const HEADING_SEPARATOR = "[\\s　:：、.．·•—–_-]";
const OUTER_WRAPPERS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  Object.freeze(["**", "**"] as const),
  Object.freeze(["__", "__"] as const),
  Object.freeze(["~~", "~~"] as const),
  Object.freeze(["【", "】"] as const),
  Object.freeze(["[", "]"] as const),
  Object.freeze(["（", "）"] as const),
  Object.freeze(["(", ")"] as const),
  Object.freeze(["《", "》"] as const),
  Object.freeze(["〈", "〉"] as const),
  Object.freeze(["「", "」"] as const),
  Object.freeze(["『", "』"] as const)
]);
const PAIRED_LINE_DECORATION = /^([-—–_=~*·•]{2,})\s*(.+?)\s*\1$/u;
const PROSE_SENTENCE_ENDING = /[。．.][”’"')）】》〉」』]*$/u;
const CHAPTER_PROSE_OPENING =
  /^(?:(?:本章|这一章|该章)(?:将|会|主要|内容|讲|介绍|描述)|(?:中|里|内)(?:[，,]|我们|将|会|主要)|(?:他|她|它)(?:开始|已经|正在|将|又|便|也|没有|并|却|仍|终于)|是(?:我|我们|本书|全书|作者)|讲(?:的?是|述了?)|写(?:的?是|了)|介绍了?|描述了?|主要(?:讲|介绍|描述)|内容(?:是|为)|节选(?:自|于)|作者(?:在|将)|我们(?:将|会|要))/u;
const CHAPTER_BODY_PLACEHOLDER = /^正文$/u;
const CHAPTER_PROSE_CONTINUATION =
  /^(?:合(?:[，,。．.!！？?；;：:、]|时|中|前|后|的|结束|开始)|节(?:选|中|内容)|目(?:中|是|为))/u;
const CHAPTER_UPDATE_ANNOUNCEMENT =
  /^(?:[，,]\s*)?(?:送到|奉上|更新(?:了|送上)?|卷名更新|求(?:月票|票|推荐|订阅|收藏))/u;
const SECTION_PROSE_CONTINUATION = /^分(?:$|[\s，,。．.!！？?；;：:、])/u;
const TRAILING_SITE_SUFFIX =
  /(?:\s*(?:[（(][^()（）]*[）)]|[【[][^【】\[\]]*[】\]]|[~～]{2,}))+\s*$/u;
const HEADING_TITLE_BOUNDARY = new RegExp(`^(?:${HEADING_SEPARATOR}|[《【（(])`, "u");

const DEFAULT_MATCHER = createHeadingMatcher(DEFAULT_CHAPTER_PARSER_OPTIONS);

export function parseChapters(
  text: string,
  options: Partial<ChapterParserOptions> = {}
): ParsedChapter[] {
  const matcher = resolveHeadingMatcher(options);
  const lines = text.split("\n");
  const headings = lines.map((line) => classifyHeading(line, matcher));
  const hasPrimaryChapterHeadings = headings.some(
    (heading) => heading?.kind === "chapter" || heading?.kind === "special"
  );
  const chapters: ParsedChapterAccumulator[] = [];
  let currentHeading: ClassifiedHeading | null = null;
  let currentTitle: string | null = null;
  let currentCanMergeWithPrevious = false;
  let currentBodyLines: string[] = [];
  let sectionTitle: string | null = null;
  let sectionPreludeLines: string[] = [];
  let hasSectionBreakBeforeNextChapter = false;

  for (let index = 0; index < lines.length; index += 1) {
    const heading = headings[index];
    if (!heading) {
      if (currentHeading !== null) {
        currentBodyLines.push(lines[index]);
      } else if (sectionTitle !== null) {
        sectionPreludeLines.push(lines[index]);
      }
      continue;
    }

    if (heading.kind === "section" && hasPrimaryChapterHeadings) {
      appendCurrentChapter(
        chapters,
        currentHeading,
        currentTitle,
        currentBodyLines,
        currentCanMergeWithPrevious
      );
      currentHeading = null;
      currentTitle = null;
      currentCanMergeWithPrevious = false;
      currentBodyLines = [];
      sectionTitle = heading.title;
      sectionPreludeLines = [];
      hasSectionBreakBeforeNextChapter = true;
      continue;
    }

    appendCurrentChapter(
      chapters,
      currentHeading,
      currentTitle,
      currentBodyLines,
      currentCanMergeWithPrevious
    );
    currentHeading = heading;
    currentTitle = sectionTitle && !heading.hasSectionContext
      ? `${sectionTitle}${matcher.sectionTitleSeparator}${heading.title}`
      : heading.title;
    currentCanMergeWithPrevious = !hasSectionBreakBeforeNextChapter;
    currentBodyLines = sectionPreludeLines;
    sectionPreludeLines = [];
    hasSectionBreakBeforeNextChapter = false;
  }

  appendCurrentChapter(
    chapters,
    currentHeading,
    currentTitle,
    currentBodyLines,
    currentCanMergeWithPrevious
  );

  if (chapters.length === 0) {
    throw new ChapterParseError();
  }

  return chapters.map(({ title, content }, index) => ({ index, title, content }));
}

export function isChapterHeading(
  line: string,
  options: Partial<ChapterParserOptions> = {}
): boolean {
  return classifyHeading(line, resolveHeadingMatcher(options)) !== null;
}

function resolveHeadingMatcher(options: Partial<ChapterParserOptions>): ChapterHeadingMatcher {
  if (Object.keys(options).length === 0) {
    return DEFAULT_MATCHER;
  }

  return createHeadingMatcher({
    ...DEFAULT_CHAPTER_PARSER_OPTIONS,
    ...options
  });
}

function createHeadingMatcher(options: ChapterParserOptions): ChapterHeadingMatcher {
  const chineseChapterUnits = createAlternation(options.chineseChapterUnits);
  const chineseSectionUnits = createAlternation(options.chineseSectionUnits);
  const chineseSpecialHeadings = createAlternation(options.specialChapterHeadings);
  const englishChapterUnits = createAlternation(options.englishChapterUnits);
  const englishSectionUnits = createAlternation(options.englishSectionUnits);
  const englishSpecialHeadings = createAlternation(options.englishSpecialChapterHeadings);
  const chineseSectionPrefix =
    `(?:第\\s*${CHINESE_NUMBER}\\s*(?:${chineseSectionUnits})|` +
    `(?:${chineseSectionUnits})\\s*${CHINESE_NUMBER})`;
  const englishSectionPrefix = `(?:${englishSectionUnits})\\s*${ENGLISH_NUMBER}`;
  const requiredTitleBoundary = `(?:$|${HEADING_SEPARATOR}.*)`;
  const chineseChapterPrefix = `第\\s*${CHINESE_NUMBER}\\s*(?:${chineseChapterUnits})`;
  const chineseChapterCore = `${chineseChapterPrefix}.*`;
  const sectionTitleBoundary = `(?=${HEADING_SEPARATOR}|[《【（(])`;
  const englishChapterCore =
    `(?:${englishChapterUnits})\\s*${ENGLISH_NUMBER}${requiredTitleBoundary}`;
  const sectionQualifiedChapterPatterns = [
    new RegExp(
      `^${chineseSectionPrefix}${sectionTitleBoundary}.*?${chineseChapterCore}`,
      "u"
    ),
    new RegExp(`^${englishSectionPrefix}(?:\\s*[-—·:：]\\s*|\\s+)${englishChapterCore}`, "iu")
  ];

  return {
    maxHeadingLength: options.maxHeadingLength,
    maxUnseparatedChapterTitleLength: options.maxUnseparatedChapterTitleLength,
    chapterPatterns: [
      ...sectionQualifiedChapterPatterns,
      new RegExp(`^${chineseChapterCore}`, "u"),
      new RegExp(`^${englishChapterCore}`, "iu")
    ],
    chapterCorePatterns: [
      new RegExp(`(${chineseChapterPrefix}.*)$`, "u"),
      new RegExp(`(${englishChapterCore})$`, "iu")
    ],
    chapterTitlePatterns: [
      new RegExp(`${chineseChapterPrefix}(.*)$`, "u"),
      new RegExp(`(?:${englishChapterUnits})\\s*${ENGLISH_NUMBER}(.*)$`, "iu")
    ],
    chapterRepeatedOrdinalPatterns: [
      new RegExp(`^第\\s*${CHINESE_NUMBER}\\s*回`, "u")
    ],
    sectionQualifiedChapterPatterns,
    sectionPatterns: [
      new RegExp(`^${chineseSectionPrefix}${requiredTitleBoundary}`, "u"),
      new RegExp(`^(?:${englishSectionUnits})\\s*${ENGLISH_NUMBER}${requiredTitleBoundary}`, "iu")
    ],
    sectionTitlePatterns: [
      new RegExp(`^${chineseSectionPrefix}(.*)$`, "u"),
      new RegExp(`^(?:${englishSectionUnits})\\s*${ENGLISH_NUMBER}(.*)$`, "iu")
    ],
    sectionNestedOrdinalPatterns: [
      new RegExp(`第\\s*${CHINESE_NUMBER}`, "u"),
      new RegExp(`(?:${englishChapterUnits})\\s*${ENGLISH_NUMBER}`, "iu")
    ],
    specialPatterns: [
      new RegExp(
        `^(?:${chineseSpecialHeadings})(?:\\s*第?\\s*${CHINESE_NUMBER})?${requiredTitleBoundary}`,
        "u"
      ),
      new RegExp(`^(?:${englishSpecialHeadings})(?:\\s*${ENGLISH_NUMBER})?${requiredTitleBoundary}`, "iu")
    ],
    sectionTitleSeparator: options.sectionTitleSeparator
  };
}

function createAlternation(values: readonly string[]): string {
  if (values.length === 0) {
    return "(?!)";
  }
  return values.map(escapeRegExp).join("|");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifyHeading(line: string, matcher: ChapterHeadingMatcher): ClassifiedHeading | null {
  const title = normalizeHeadingCandidate(line);
  if (!title || title.length > matcher.maxHeadingLength) {
    return null;
  }

  if (matcher.chapterPatterns.some((pattern) => pattern.test(title))) {
    if (looksLikeChapterProse(title, matcher)) {
      return null;
    }
    const chapterIdentity = extractFirstMatch(title, matcher.chapterCorePatterns);
    const rawChapterTitle = extractFirstRawMatch(title, matcher.chapterTitlePatterns);
    return {
      kind: "chapter",
      title,
      hasSectionContext: matcher.sectionQualifiedChapterPatterns.some((pattern) => pattern.test(title)),
      hasExplicitTitleBoundary:
        rawChapterTitle !== null && HEADING_TITLE_BOUNDARY.test(rawChapterTitle),
      chapterIdentity,
      chapterIdentityWithoutSiteSuffix: chapterIdentity
        ? normalizeChapterIdentity(chapterIdentity.replace(TRAILING_SITE_SUFFIX, ""))
        : null,
      chapterTitleIdentity:
        rawChapterTitle === null
          ? null
          : normalizeDuplicateIdentity(
              rawChapterTitle
                .replace(new RegExp(`^${HEADING_SEPARATOR}+`, "u"), "")
                .replace(TRAILING_SITE_SUFFIX, "")
            )
    };
  }
  if (PROSE_SENTENCE_ENDING.test(title)) {
    return null;
  }
  if (matcher.specialPatterns.some((pattern) => pattern.test(title))) {
    return {
      kind: "special",
      title,
      hasSectionContext: false,
      hasExplicitTitleBoundary: false,
      chapterIdentity: null,
      chapterIdentityWithoutSiteSuffix: null,
      chapterTitleIdentity: null
    };
  }
  if (matcher.sectionPatterns.some((pattern) => pattern.test(title))) {
    if (looksLikeSectionProse(title, matcher)) {
      return null;
    }
    return {
      kind: "section",
      title,
      hasSectionContext: false,
      hasExplicitTitleBoundary: false,
      chapterIdentity: null,
      chapterIdentityWithoutSiteSuffix: null,
      chapterTitleIdentity: null
    };
  }
  return null;
}

function looksLikeChapterProse(title: string, matcher: ChapterHeadingMatcher): boolean {
  const rawChapterTitle = extractFirstRawMatch(title, matcher.chapterTitlePatterns);
  if (rawChapterTitle === null) {
    return false;
  }
  const hasExplicitTitleBoundary = HEADING_TITLE_BOUNDARY.test(rawChapterTitle);
  const chapterTitle = normalizeChapterIdentity(
    rawChapterTitle.replace(new RegExp(`^${HEADING_SEPARATOR}+`, "u"), "")
  );
  if (CHAPTER_BODY_PLACEHOLDER.test(chapterTitle)) {
    return true;
  }
  if (matcher.chapterRepeatedOrdinalPatterns.some((pattern) => pattern.test(chapterTitle))) {
    return true;
  }
  if (
    !hasExplicitTitleBoundary &&
    (chapterTitle.length > matcher.maxUnseparatedChapterTitleLength ||
      CHAPTER_PROSE_CONTINUATION.test(chapterTitle) ||
      CHAPTER_UPDATE_ANNOUNCEMENT.test(chapterTitle))
  ) {
    return true;
  }

  const proseChapterTitle = chapterTitle.replace(/^[，,]\s*/u, "");
  return PROSE_SENTENCE_ENDING.test(title) && CHAPTER_PROSE_OPENING.test(proseChapterTitle);
}

function looksLikeSectionProse(title: string, matcher: ChapterHeadingMatcher): boolean {
  const sectionTitle = extractFirstMatch(title, matcher.sectionTitlePatterns)?.trimStart();
  return sectionTitle
    ? SECTION_PROSE_CONTINUATION.test(sectionTitle) ||
        matcher.sectionNestedOrdinalPatterns.some((pattern) => pattern.test(sectionTitle))
    : false;
}

function extractFirstMatch(title: string, patterns: readonly RegExp[]): string | null {
  const match = extractFirstRawMatch(title, patterns);
  return match === null ? null : normalizeChapterIdentity(match);
}

function extractFirstRawMatch(title: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = title.match(pattern);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return null;
}

function normalizeChapterIdentity(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function normalizeHeadingCandidate(line: string): string {
  let title = line.trim().replace(/^#{1,6}\s*/u, "").trim();

  let previousTitle: string;
  do {
    previousTitle = title;
    const decoratedLine = title.match(PAIRED_LINE_DECORATION);
    if (decoratedLine) {
      title = decoratedLine[2].trim();
      continue;
    }

    for (const [opening, closing] of OUTER_WRAPPERS) {
      if (title.startsWith(opening) && title.endsWith(closing)) {
        title = title.slice(opening.length, -closing.length).trim();
        break;
      }
    }
  } while (title !== previousTitle);

  return title;
}

function appendCurrentChapter(
  chapters: ParsedChapterAccumulator[],
  currentHeading: ClassifiedHeading | null,
  currentTitle: string | null,
  currentBodyLines: string[],
  canMergeWithPrevious: boolean
): void {
  if (currentHeading === null || currentTitle === null) {
    return;
  }

  const content = currentBodyLines.join("\n").trim();
  const previousChapter = chapters.at(-1);
  if (
    canMergeWithPrevious &&
    previousChapter &&
    areAdjacentDuplicateChapters(
      previousChapter.heading,
      currentHeading,
      previousChapter.content,
      content
    )
  ) {
    previousChapter.content = [previousChapter.content, content].filter(Boolean).join("\n");
    if (headingPreferenceScore(currentHeading) > headingPreferenceScore(previousChapter.heading)) {
      previousChapter.heading = currentHeading;
      previousChapter.title = currentTitle;
    }
    return;
  }

  chapters.push({
    heading: currentHeading,
    title: currentTitle,
    content
  });
}

function areAdjacentDuplicateChapters(
  previousHeading: ClassifiedHeading,
  currentHeading: ClassifiedHeading,
  previousContent: string,
  currentContent: string
): boolean {
  if (
    previousHeading.kind !== "chapter" ||
    currentHeading.kind !== "chapter" ||
    !previousHeading.chapterIdentity ||
    !currentHeading.chapterIdentity
  ) {
    return false;
  }

  if (previousHeading.chapterIdentity === currentHeading.chapterIdentity) {
    return true;
  }

  if (
    normalizeDuplicateIdentity(previousHeading.chapterIdentity) ===
      normalizeDuplicateIdentity(currentHeading.chapterIdentity) ||
    (previousHeading.hasSectionContext !== currentHeading.hasSectionContext &&
      previousHeading.chapterIdentityWithoutSiteSuffix !== null &&
      currentHeading.chapterIdentityWithoutSiteSuffix !== null &&
      normalizeDuplicateIdentity(previousHeading.chapterIdentityWithoutSiteSuffix) ===
        normalizeDuplicateIdentity(currentHeading.chapterIdentityWithoutSiteSuffix))
  ) {
    return true;
  }

  return (
    (previousContent.length === 0 || currentContent.length === 0) &&
    previousHeading.chapterTitleIdentity !== null &&
    previousHeading.chapterTitleIdentity.length > 0 &&
    previousHeading.chapterTitleIdentity === currentHeading.chapterTitleIdentity
  );
}

function headingPreferenceScore(heading: ClassifiedHeading): number {
  return Number(heading.hasSectionContext) * 2 + Number(heading.hasExplicitTitleBoundary);
}

function normalizeDuplicateIdentity(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, "");
}
