import { describe, expect, it } from "vitest";
import { ChapterParseError, isChapterHeading, parseChapters } from "./chapterParser";

describe("parseChapters", () => {
  it("parses common Chinese and English chapter headings", () => {
    const chapters = parseChapters(
      [
        "  第一章 起始  ",
        "起始正文",
        "",
        "第2章 转折",
        "转折正文",
        "第十二章",
        "十二正文",
        "卷一 第三章",
        "卷内正文",
        "Chapter 1",
        "English body"
      ].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第一章 起始", content: "起始正文" },
      { index: 1, title: "第2章 转折", content: "转折正文" },
      { index: 2, title: "第十二章", content: "十二正文" },
      { index: 3, title: "卷一 第三章", content: "卷内正文" },
      { index: 4, title: "Chapter 1", content: "English body" }
    ]);
  });

  it("keeps body text under the preceding chapter", () => {
    const chapters = parseChapters("第一章 起始\n第一段\n第二段\n第2章 转折\n第三段");

    expect(chapters[0]).toEqual({
      index: 0,
      title: "第一章 起始",
      content: "第一段\n第二段"
    });
  });

  it("throws ChapterParseError when no chapter heading exists", () => {
    expect(() => parseChapters("只有正文，没有章节标题")).toThrow(ChapterParseError);
  });

  it("parses section-number headings used by 修真世界", () => {
    const chapters = parseChapters(
      ["正文", "第一节 《小云雨诀》", "第一节正文", "第九百一十五节 大结局", "结局正文"].join(
        "\n"
      )
    );

    expect(chapters).toEqual([
      { index: 0, title: "第一节 《小云雨诀》", content: "第一节正文" },
      { index: 1, title: "第九百一十五节 大结局", content: "结局正文" }
    ]);
  });

  it("parses Chinese chapter headings without whitespace after the ordinal", () => {
    const chapters = parseChapters(
      ["第1章少年萧叶", "第一章正文", "第二节风雨将至", "第二节正文"].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第1章少年萧叶", content: "第一章正文" },
      { index: 1, title: "第二节风雨将至", content: "第二节正文" }
    ]);
  });

  it("uses a configurable length guard for ambiguous unseparated headings", () => {
    expect(isChapterHeading("第一章少年归来", { maxUnseparatedChapterTitleLength: 4 })).toBe(true);
    expect(isChapterHeading("第一章少年归来之风云再起", { maxUnseparatedChapterTitleLength: 4 })).toBe(
      false
    );
    expect(
      isChapterHeading("第一章 少年归来之风云再起", { maxUnseparatedChapterTitleLength: 4 })
    ).toBe(true);
  });

  it("keeps structurally valid chapter headings ending in a full stop", () => {
    expect(isChapterHeading("第八百六十二章 四系领域。")).toBe(true);
    expect(isChapterHeading("第六百三十章 中阴庙免费阅读.")).toBe(true);
    expect(isChapterHeading("第三百七十六章：神魂俱灭！.")).toBe(true);
  });

  it("keeps standalone volume context without creating empty chapters", () => {
    const chapters = parseChapters(
      [
        "第一卷 初入修真",
        "卷首说明",
        "第一章 起点",
        "第一卷正文",
        "第二卷 远行",
        "第一章 重启",
        "第二卷正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      {
        index: 0,
        title: "第一卷 初入修真 · 第一章 起点",
        content: "卷首说明\n第一卷正文"
      },
      {
        index: 1,
        title: "第二卷 远行 · 第一章 重启",
        content: "第二卷正文"
      }
    ]);
  });

  it("supports configurable common heading families and decorated headings", () => {
    const chapters = parseChapters(
      [
        "## 序章 风起",
        "序章正文",
        "【第１２回：再会】",
        "回目正文",
        "Chapter IV - Return",
        "English body",
        "番外 其一",
        "番外正文"
      ].join("\n")
    );

    expect(chapters.map(({ title }) => title)).toEqual([
      "序章 风起",
      "第１２回：再会",
      "Chapter IV - Return",
      "番外 其一"
    ]);
  });

  it("does not treat prose beginning with a structural ordinal as a heading", () => {
    expect(isChapterHeading("第一篇名为《定神篇》，讲的是如何入定安神。")).toBe(false);
    expect(isChapterHeading("第三部 分，这个问题需要另作讨论……")).toBe(false);
  });

  it("recognizes common outer decorations around chapter headings", () => {
    expect(isChapterHeading("**第一章 标题**")).toBe(true);
    expect(isChapterHeading("__第一章 标题__")).toBe(true);
    expect(isChapterHeading("《第一章 标题》")).toBe(true);
    expect(isChapterHeading("--- 第一章 标题 ---")).toBe(true);
  });

  it("does not treat a prose sentence beginning with a chapter ordinal as a heading", () => {
    expect(isChapterHeading("第一章 是我最喜欢的一章，因为情节很好。")).toBe(false);
    expect(isChapterHeading("第二章中，我们将继续讨论这个问题。")).toBe(false);
    expect(isChapterHeading("第3章讲的是主人公如何成长。")).toBe(false);
    expect(isChapterHeading("第一回合的接触，武器便被击落。")).toBe(false);
    expect(isChapterHeading("第三百回合时，石昊摆腿击中猿魔。")).toBe(false);
    expect(isChapterHeading("第四回、第五回……")).toBe(false);
    expect(isChapterHeading("第十回，他开始闭关，闭上了眸子。")).toBe(false);
    expect(isChapterHeading("第五章送到，今天还有三章，大家晚安！")).toBe(false);
    expect(isChapterHeading("第三章，求月票！")).toBe(false);
    expect(
      isChapterHeading(
        "第一百零九章有这样一段：这一道指风冰凉入骨，配合自身特质炼化而成，速度极快。"
      )
    ).toBe(false);
  });

  it("keeps an explicit combined chapter range as a chapter heading", () => {
    expect(isChapterHeading("第1037章—第1038章 合章")).toBe(true);

    const chapters = parseChapters(
      ["第1037章—第1038章 合章", "合章正文", "第1038章 后续", "后续正文"].join("\n")
    );

    expect(chapters.map(({ title }) => title)).toEqual([
      "第1037章—第1038章 合章",
      "第1038章 后续"
    ]);
  });

  it("keeps short chapter titles that use expressive punctuation", () => {
    expect(isChapterHeading("第三百一十九节 要战，就战！")).toBe(true);
    expect(isChapterHeading("第六百五十一节 趁他病，要他命！")).toBe(true);
  });

  it("does not repeat a volume marker already present in the chapter heading", () => {
    const chapters = parseChapters("第一卷 卷名\n第一卷 第一章 开端\n正文");

    expect(chapters).toEqual([
      {
        index: 0,
        title: "第一卷 第一章 开端",
        content: "正文"
      }
    ]);
  });

  it("parses a section title and chapter heading combined on one line", () => {
    const chapters = parseChapters(
      [
        "第一卷 平庸少年 第001章 离乡",
        "第一卷正文",
        "第二部 风云再起 第2章归来",
        "第二部正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      {
        index: 0,
        title: "第一卷 平庸少年 第001章 离乡",
        content: "第一卷正文"
      },
      {
        index: 1,
        title: "第二部 风云再起 第2章归来",
        content: "第二部正文"
      }
    ]);
  });

  it("does not retain a malformed combined heading as section context", () => {
    const chapters = parseChapters(
      [
        "第四部 铁云补天 第三百零四票 小妙姐，我要你做我的老婆！",
        "第三百零五章 为了这份爱",
        "正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第三百零五章 为了这份爱", content: "正文" }
    ]);
  });

  it("merges adjacent duplicate chapter headings without dropping either body segment", () => {
    const chapters = parseChapters(
      [
        "第一章 重逢",
        "前半段",
        "第一章 重逢",
        "后半段",
        "第二章 远行",
        "下一章正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第一章 重逢", content: "前半段\n后半段" },
      { index: 1, title: "第二章 远行", content: "下一章正文" }
    ]);
  });

  it("merges an adjacent combined heading and site-decorated duplicate", () => {
    const chapters = parseChapters(
      [
        "第一部 邪君问世 第一章 邪君君邪",
        "组合标题后的正文",
        "第一章邪君君邪(《绿色小说网》)",
        "普通标题后的正文",
        "第一章邪君君邪【第四更，求月票】",
        "带更新标记标题后的正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      {
        index: 0,
        title: "第一部 邪君问世 第一章 邪君君邪",
        content: "组合标题后的正文\n普通标题后的正文\n带更新标记标题后的正文"
      }
    ]);
  });

  it("merges an empty conflicting ordinal when the core title is identical", () => {
    const chapters = parseChapters(
      [
        "第十三卷 仙界篇",
        "第2503章 要挟",
        "上一章正文",
        "第2504章 破塔而出",
        "第五十章破塔而出",
        "半个月后。",
        "第2505章 重返",
        "下一章正文"
      ].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第十三卷 仙界篇 · 第2503章 要挟", content: "上一章正文" },
      { index: 1, title: "第十三卷 仙界篇 · 第2504章 破塔而出", content: "半个月后。" },
      { index: 2, title: "第十三卷 仙界篇 · 第2505章 重返", content: "下一章正文" }
    ]);
  });

  it("keeps consecutive non-empty chapters with the same core title separate", () => {
    const chapters = parseChapters("第一章 重逢\n甲\n第二章 重逢\n乙");

    expect(chapters).toEqual([
      { index: 0, title: "第一章 重逢", content: "甲" },
      { index: 1, title: "第二章 重逢", content: "乙" }
    ]);
  });

  it("does not merge matching chapter titles across an intervening chapter", () => {
    const chapters = parseChapters(
      ["第一章 重逢", "甲", "第二章 转折", "乙", "第一章 重逢", "丙"].join("\n")
    );

    expect(chapters).toHaveLength(3);
    expect(chapters.map(({ content }) => content)).toEqual(["甲", "乙", "丙"]);
  });

  it("does not merge matching chapter titles across a section boundary", () => {
    const chapters = parseChapters(
      [
        "第一卷 上篇",
        "第一章 重逢",
        "甲",
        "第二卷 下篇",
        "第一章 重逢",
        "乙"
      ].join("\n")
    );

    expect(chapters).toEqual([
      { index: 0, title: "第一卷 上篇 · 第一章 重逢", content: "甲" },
      { index: 1, title: "第二卷 下篇 · 第一章 重逢", content: "乙" }
    ]);
  });
});
