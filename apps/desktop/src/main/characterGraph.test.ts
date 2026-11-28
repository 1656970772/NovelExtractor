import { describe, expect, it } from "vitest";
import { DEFAULT_CHARACTER_GRAPH_POLICY } from "@novel-extractor/config";
import { parseReportCards } from "@novel-extractor/tools";
import { buildCharacterGraph } from "./characterGraph";

const report = (content: string) => ({ reportId: "report-1", reportName: "[报告]角色卡.md", relativePath: "assets/books/book-1/reports/[报告]角色卡.md", content });
const card = (name: string, relations = "", extra = "") => `### ${name}\n\n- **基础身份与生存状态**：${name}的身份说明。\n${extra}\n- **重要关系与关系机制**：\n${relations}\n`;
const graph = (content: string) => buildCharacterGraph({ bookId: "book-1", generatedAt: "2026-09-08T00:00:00Z", reports: [report(content)] });
const edges = (result: ReturnType<typeof graph>) => result.relations.map((edge) => ({
  source: result.people.find((person) => person.id === edge.sourceId)?.name,
  target: result.people.find((person) => person.id === edge.targetId)?.name,
  kind: edge.kind, label: edge.label
}));

describe("buildCharacterGraph", () => {
  it("从现有角色卡的编号关系头构建关系，保留真实卡片 ID、hash 和完整来源", () => {
    const content = card("萧炎", "  1. 父亲萧战：父子，相互关心。\n  2. 药老（师徒）：核心导师，传授炼药术。\n  3. 纳兰嫣然：宿敌。\n  4. 雅妃：好友。") +
      card("萧战") + card("药老") + card("纳兰嫣然") + card("雅妃");
    const result = graph(content);
    expect(result.people).toHaveLength(5);
    expect(result.relations).toHaveLength(4);
    expect(edges(result)).toEqual(expect.arrayContaining([
      { source: "萧炎", target: "萧战", kind: "family", label: "父子" },
      { source: "萧炎", target: "药老", kind: "mentor", label: "师徒" },
      { source: "萧炎", target: "纳兰嫣然", kind: "hostile", label: "敌对" },
      { source: "萧炎", target: "雅妃", kind: "friendly", label: "好友" }
    ]));
    const parsed = parseReportCards({ content, reportRelativePath: report(content).relativePath });
    const mentor = result.relations.find((edge) => edge.kind === "mentor")!;
    expect(mentor.sources[0]).toMatchObject({ reportId: "report-1", cardId: parsed.cards[0].cardId, cardHash: parsed.cards[0].cardHash, fieldName: "重要关系与关系机制", excerpt: "药老（师徒）：核心导师，传授炼药术。" });
  });

  it("合并重复卡和唯一显式别名，反向证据并入同一条关系", () => {
    const result = graph(card("萧炎", "  1. 药尘：师徒。") + card("药老（药尘）", "  1. 萧炎：师徒。") + card("药老", "  1. 萧炎：师徒。"));
    expect(result.sourceCardCount).toBe(3);
    expect(result.people).toHaveLength(2);
    expect(result.people.find((person) => person.name === "药老")?.aliases).toContain("药尘");
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0].sources).toHaveLength(3);
    expect(result.people.find((person) => person.name === "药老")?.sources).toHaveLength(2);
  });

  it("从关系对象的显式别名和角色称号补充身份，不按姓名任意后缀合并", () => {
    const result = graph(card("萧炎", "  1. 美杜莎（彩鳞）：道侣。\n  2. 薰儿：好友。") + card("美杜莎", "", "- **角色称号**：美杜莎女王、本王") + card("美杜莎女王") + card("萧薰儿", "", "- **角色称号**：族人称其‘薰儿小姐’。") + card("薰儿长老"));
    expect(result.people).toHaveLength(4);
    expect(result.people.find((person) => person.name === "美杜莎")?.aliases).toEqual(expect.arrayContaining(["美杜莎女王", "彩鳞"]));
    expect(edges(result)).toEqual(expect.arrayContaining([{ source: "萧炎", target: "萧薰儿", kind: "friendly", label: "好友" }]));
    expect(result.people.some((person) => person.name === "薰儿长老")).toBe(true);
  });

  it("共享别名有歧义时不合并真实人物，不以泛称老师/父亲造关系", () => {
    const result = graph(card("主角甲", "  1. 林云：朋友。\n  2. 老师：师徒。\n  3. 父亲：父子。") + card("张三（林云）", "", "- **角色称号**：老师、父亲") + card("李四（林云）", "", "- **角色称号**：老师"));
    expect(result.people).toHaveLength(3);
    expect(result.relations).toHaveLength(0);
    expect(result.unresolvedRelationCount).toBe(3);
  });

  it("借用或化名不合并为另一个已存在的真实人物，身份括号不会成为别名", () => {
    const result = graph(card("韩立（化名厉飞雨）", "", "- **角色称号**：曾借用‘厉飞雨’化名。") + card("厉飞雨") + card("张三（宗主）"));
    expect(result.people).toHaveLength(3);
    expect(result.people.find((person) => person.name === "韩立")?.aliases).toContain("厉飞雨");
    expect(result.people.flatMap((person) => person.aliases)).not.toContain("宗主");
    expect(result.people.some((person) => person.name === "厉飞雨")).toBe(true);
    const historical = graph(card("韩立（厉飞雨）", "", "- **角色称号**：厉飞雨（通缉化名）") + card("韩立", "  1. 厉飞雨：好友。") + card("厉飞雨（厉师兄）"));
    expect(historical.people).toHaveLength(2);
    expect(historical.people.find((person) => person.name === "厉飞雨（厉师兄）")?.aliases).toContain("厉飞雨");
    expect(historical.relations).toHaveLength(0);
    expect(historical.unresolvedRelationCount).toBe(1);
  });

  it("只连对象头部，多对象可分别连线，未知对象计数且不创建节点", () => {
    const result = graph(card("萧炎", "  1. 萧鼎、萧厉：兄弟，一起对抗韩枫。\n  2. 雅妃：盟友，帮助萧炎对抗韩枫。\n  3. 未收录者：朋友。") + card("萧鼎") + card("萧厉") + card("雅妃") + card("韩枫"));
    expect(result.relations).toHaveLength(3);
    expect(edges(result).some((edge) => edge.target === "韩枫")).toBe(false);
    expect(edges(result)).toContainEqual({ source: "萧炎", target: "雅妃", kind: "friendly", label: "盟友" });
    expect(result.unresolvedRelationCount).toBe(1);
  });

  it("否定、往昔和复杂关系显示待核对或变化，不推断为确定现状", () => {
    const result = graph(card("萧炎", "  1. 药老：并非师徒，仅是友人。\n  2. 韩枫：曾是盟友，后来转为敌对。\n  3. 张三：名义师徒，实际互相提防。") + card("药老") + card("韩枫") + card("张三"));
    expect(result.relations.some((edge) => edge.kind === "mentor" || edge.kind === "hostile")).toBe(false);
    expect(result.relations.map((edge) => edge.label)).toEqual(expect.arrayContaining(["并非师徒", "曾是盟友", "转为敌对", "名义师徒"]));
    expect(result.relations.every((edge) => edge.sources[0].excerpt.length > 10)).toBe(true);
  });

  it("同一对可以保留师徒与盟友，不使用单方亲属称谓猜测双方性别", () => {
    const result = graph(card("女主甲", "  1. 人物乙（师徒、盟友）：互相信任。\n  2. 父亲人物丙：互相关心。\n  3. 人物丁：妹妹。") + card("人物乙") + card("人物丙") + card("人物丁"));
    expect(result.relations.filter((edge) => edge.targetId === result.people.find((person) => person.name === "人物乙")?.id)).toHaveLength(2);
    expect(edges(result)).toContainEqual({ source: "女主甲", target: "人物丙", kind: "family", label: "亲子" });
    expect(edges(result)).toContainEqual({ source: "女主甲", target: "人物丁", kind: "family", label: "手足" });
  });

  it("无冒号关系仅采纳句首对象，叙事中的第三方不会被扩为目标", () => {
    const result = graph(card("萧炎", "  1. 与药老为师徒，一起追查韩枫。\n  2. 雅妃帮助萧炎对抗韩枫。") + card("药老") + card("雅妃") + card("韩枫"));
    expect(result.relations).toHaveLength(2);
    expect(edges(result).some((edge) => edge.target === "韩枫")).toBe(false);
  });

  it("真实报告中的称谓叙事、交易对手、潜在合作和拟亲属不会污染关系分类", () => {
    const result = graph(card("萧炎", "  1. 风尊者：通过玉片传信召集救援老师的人手，是解救任务的关键合作者。\n  2. 莫崖：被父亲警告暂时隐忍。\n  3. 金石：当前为交易对手与驱毒的希望所在。\n  4. 唐火儿：潜在合作对象与同辈对手。\n  5. 薰儿：名为兄妹、实为情感羁绊。\n  6. 紫研：视其为哥哥。\n  7. 魂崖：宿命对手，先祖曾共同参与大战。") + ["风尊者", "莫崖", "金石", "唐火儿", "薰儿", "紫研", "魂崖"].map((name) => card(name)).join(""));
    expect(edges(result)).toContainEqual({ source: "萧炎", target: "风尊者", kind: "cooperation", label: "合作" });
    expect(edges(result).filter((edge) => edge.target === "风尊者")).toHaveLength(1);
    for (const name of ["莫崖", "唐火儿", "紫研"]) expect(edges(result).filter((edge) => edge.target === name).every((edge) => edge.kind === "other")).toBe(true);
    expect(edges(result)).toContainEqual({ source: "萧炎", target: "金石", kind: "trade", label: "交易" });
    expect(edges(result).some((edge) => edge.target === "薰儿" && edge.kind === "family")).toBe(false);
    expect(edges(result).filter((edge) => edge.target === "魂崖")).toEqual([{ source: "萧炎", target: "魂崖", kind: "hostile", label: "敌对" }]);
  });

  it("别名只取完整声明，剥一次最长称谓后缀，不采集斜杠叙事和关系身份", () => {
    const result = graph(card("萧炎", "", "- **角色称号**：黑皇城期间化名'岩枭'；内院学员称'萧炎学长'，为磐门/萧门核心；'萧炎小少爷'（外部称谓）；窗口内获'丹会冠军'称号。") + card("药老", "  1. 萧炎（唯一弟子）：师徒。") + card("萧厉", "  1. 萧炎（亲弟）：兄弟。") + card("薰儿", "  1. 萧炎（童年玩伴/暗中守护对象/自认情感羁绊）：好友。"));
    const aliases = result.people.find((person) => person.name === "萧炎")!.aliases;
    expect(aliases).toEqual(expect.arrayContaining(["岩枭", "萧炎学长", "萧炎小少爷", "丹会冠军"]));
    for (const invalid of ["为磐门", "萧门核心", "唯一弟子", "亲弟", "自认情感羁绊", "萧炎小"]) expect(aliases).not.toContain(invalid);
  });

  it("多对象含不同关系时不会把各个类别笛卡尔分配给每个人", () => {
    const result = graph(card("萧炎", "  1. 药老/萧战（师徒、父子）：分别是师父与父亲。\n  2. 萧鼎/萧厉：兄长。") + ["药老", "萧战", "萧鼎", "萧厉"].map((name) => card(name)).join(""));
    expect(result.relations).toHaveLength(4);
    for (const name of ["药老", "萧战"]) expect(edges(result).filter((edge) => edge.target === name).every((edge) => edge.kind === "other")).toBe(true);
    for (const name of ["萧鼎", "萧厉"]) expect(edges(result)).toContainEqual({ source: "萧炎", target: name, kind: "family", label: "手足" });
  });

  it("输入顺序和生成时间不改变内容签名，内容或政策改变会使签名变化", () => {
    const a = report(card("张三"));
    const b = { ...report(card("李四")), reportId: "report-2", relativePath: "other.md" };
    const input = { bookId: "book-1", generatedAt: "one", reports: [a, b] };
    const first = buildCharacterGraph(input);
    expect(buildCharacterGraph({ ...input, generatedAt: "two", reports: [b, a] }).sourceSignature).toBe(first.sourceSignature);
    expect(buildCharacterGraph({ ...input, reports: [{ ...a, content: card("王五") }, b] }).sourceSignature).not.toBe(first.sourceSignature);
    expect(buildCharacterGraph({ ...input, policy: { ...DEFAULT_CHARACTER_GRAPH_POLICY, version: DEFAULT_CHARACTER_GRAPH_POLICY.version + 1 } }).sourceSignature).not.toBe(first.sourceSignature);
  });

  it("空报告可正常返回，字段名、关系词、摘要长度可通过政策调整", () => {
    expect(graph("").people).toEqual([]);
    const result = buildCharacterGraph({ bookId: "book-1", generatedAt: "now", reports: [report("### 张三\n- 简介：很长很长的身份简介\n- 社交：李四：同盟。\n### 李四\n- 简介：另一人。")], policy: { ...DEFAULT_CHARACTER_GRAPH_POLICY, summaryFieldNames: ["简介"], relationFieldNames: ["社交"], summaryMaxChars: 4, relationRules: [{ kind: "friendly", label: "同盟", keywords: ["同盟"] }] } });
    expect(result.people.find((person) => person.name === "张三")?.summary).toBe("很长很长…");
    expect(result.relations[0]).toMatchObject({ kind: "friendly", label: "同盟" });
  });

  it("保留报告中的同门、主从、交易、救助、保护、合作、竞争与情感等具体关系", () => {
    const examples = [
      ["人物甲", "同门师兄弟", "sect", "同门"],
      ["人物乙", "主从关系", "hierarchy", "主从"],
      ["人物丙", "忠诚追随者", "hierarchy", "追随"],
      ["人物丁", "交易伙伴", "trade", "交易"],
      ["人物戊", "救命恩人", "rescue", "救助"],
      ["人物己", "暗中守护者", "protection", "保护"],
      ["人物庚", "合作伙伴", "cooperation", "合作"],
      ["人物辛", "竞争对手", "competition", "竞争"],
      ["人物壬", "追求者", "romance", "恋慕"],
      ["人物癸", "有婚约", "engagement", "婚约"],
      ["人物子", "相互利用", "instrumental", "利用"],
      ["人物丑", "控制对象", "control", "控制"]
    ];
    const result = graph(card("主角甲", examples.map(([name, relation], index) => `  ${index + 1}. ${name}：${relation}。`).join("\n")) + examples.map(([name]) => card(name)).join(""));
    for (const [name, , kind, label] of examples) expect(edges(result)).toContainEqual({ source: "主角甲", target: name, kind, label });
    expect(edges(result).some((edge) => edge.target === "人物甲" && edge.kind === "family")).toBe(false);
    expect(edges(result).some((edge) => edge.target === "人物丁" && edge.kind === "hostile")).toBe(false);
  });

  it("未配置的明确关系原词可以成为具体标签，无需改代码枚举", () => {
    const result = graph(card("主角甲", "  1. 人物乙：双方互为镜像共生。\n  2. 人物丙（契约见证人）：维系契约。\n  3. 人物丁：关系类型：梦境同频。") + card("人物乙") + card("人物丙") + card("人物丁"));
    expect(edges(result)).toEqual(expect.arrayContaining([
      { source: "主角甲", target: "人物乙", kind: "other", label: "镜像共生" },
      { source: "主角甲", target: "人物丙", kind: "other", label: "契约见证人" },
      { source: "主角甲", target: "人物丁", kind: "other", label: "梦境同频" }
    ]));
    expect(result.relations.some((edge) => edge.label === "关联")).toBe(false);
    const custom = buildCharacterGraph({ bookId: "book-1", generatedAt: "now", reports: [report(card("主角甲", "人物乙：镜像共生。") + card("人物乙"))], policy: { ...DEFAULT_CHARACTER_GRAPH_POLICY, relationRules: [{ kind: "novel-specific-bond", label: "镜像共生", keywords: ["镜像共生"] }] } });
    expect(custom.relations[0]).toMatchObject({ kind: "novel-specific-bond", label: "镜像共生" });
    expect(custom.relationStyles.some((style) => style.kind === "novel-specific-bond")).toBe(true);
  });

  it("后续关系陈述保留具体标签和限定语，同时排除第三方命名的关系", () => {
    const result = graph(card("主角甲", "  1. 人物乙：保持联络；双方存在交易关系；后期成为道侣。\n  2. 人物丙：朋友；人物丁是其救命恩人。") + card("人物乙") + card("人物丙") + card("人物丁"));
    expect(edges(result)).toEqual(expect.arrayContaining([
      { source: "主角甲", target: "人物乙", kind: "trade", label: "交易" },
      { source: "主角甲", target: "人物乙", kind: "other", label: "后期成为道侣" }
    ]));
    expect(edges(result).some((edge) => edge.target === "人物丙" && edge.kind === "rescue")).toBe(false);
    expect(edges(result).some((edge) => edge.target === "人物丁")).toBe(false);
  });

  it("扩展标签仍区分未来合作、第三方受恩、职业说明和具体人物关系", () => {
    const result = graph(card("主角甲", "  1. 人物乙：未来可能成为情报来源或合作对象。\n  2. 人物丙：家族晚辈曾受主角甲救命之恩，双方借此构建合作关系。\n  3. 人物丁：某地现任掌权者。\n  4. 人物戊：非常信任的盟友。") + card("人物乙") + card("人物丙") + card("人物丁") + card("人物戊"));
    expect(edges(result).some((edge) => edge.target === "人物乙" && edge.kind === "cooperation")).toBe(false);
    expect(edges(result).some((edge) => edge.target === "人物丙" && edge.kind === "rescue")).toBe(false);
    expect(edges(result).some((edge) => edge.label === "某地现任掌权者")).toBe(false);
    expect(edges(result)).toContainEqual({ source: "主角甲", target: "人物戊", kind: "friendly", label: "盟友" });
  });
});
