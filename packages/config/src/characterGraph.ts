export type CharacterGraphRelationKind = string;

export interface CharacterGraphRelationRule {
  kind: CharacterGraphRelationKind;
  label: string;
  keywords: readonly string[];
  supersedes?: readonly string[];
  directKeywords?: readonly string[];
  excludedPhrases?: readonly string[];
  directPrefixes?: readonly string[];
  directSuffixes?: readonly string[];
}

/** Domain vocabulary is shared by report selection, graph extraction and its legend. */
export interface CharacterGraphPolicy {
  version: number;
  reportNames: readonly string[];
  reportPrefixes: readonly string[];
  relationFieldNames: readonly string[];
  summaryFieldNames: readonly string[];
  aliasFieldNames: readonly string[];
  aliasPrefixes: readonly string[];
  nonMergingAliasWords: readonly string[];
  aliasDeclarationWords: readonly string[];
  aliasDescriptivePrefixes: readonly string[];
  aliasHonorificSuffixes: readonly string[];
  stopNames: readonly string[];
  nonNameWords: readonly string[];
  nonNameSuffixes: readonly string[];
  minNameChars: number;
  maxAliasChars: number;
  summaryMaxChars: number;
  maxReportBytes: number;
  graphBuildTimeoutMs: number;
  relationHeadMaxChars: number;
  targetPrefixWords: readonly string[];
  targetJoinWords: readonly string[];
  directRelationPrefixes: readonly string[];
  directRelationSuffixes: readonly string[];
  qualifierWindowChars: number;
  negativeWords: readonly string[];
  changingWords: readonly string[];
  uncertainWords: readonly string[];
  emptyRelationValues: readonly string[];
  openRelationLabelMaxChars: number;
  openRelationMarkers: readonly string[];
  openRelationSuffixes: readonly string[];
  openRelationStopWords: readonly string[];
  openRelationActionPrefixes: readonly string[];
  relationContextSuffixes: readonly string[];
  relationRules: readonly CharacterGraphRelationRule[];
  relationStyles: readonly { kind: CharacterGraphRelationKind; label: string; color: string }[];
}

export const DEFAULT_CHARACTER_GRAPH_POLICY: CharacterGraphPolicy = {
  version: 2,
  reportNames: ["角色卡", "人物卡", "人物关系卡"],
  reportPrefixes: ["[报告]", "【报告】"],
  relationFieldNames: ["重要关系与关系机制", "重要关系", "人物关系", "人际关系", "关系网络"],
  summaryFieldNames: ["基础身份与生存状态", "基础身份", "角色定位", "人物简介", "身份"],
  aliasFieldNames: ["角色称号", "人物称号", "别名", "姓名与别名"],
  aliasPrefixes: ["又名", "别名", "亦称", "化名", "本名", "原名", "真名", "旧称", "简称"],
  nonMergingAliasWords: ["化名", "冒用", "借用", "假冒", "伪装"],
  aliasDeclarationWords: ["称其", "称他", "称她", "称为", "称作", "获称", "获", "自称", "称"],
  aliasDescriptivePrefixes: ["未", "自认", "以", "为", "被", "曾", "当前"],
  // Applied only to names explicitly listed in a title/alias field, never to arbitrary card names.
  aliasHonorificSuffixes: ["小少爷", "小姐", "少爷", "哥哥", "姐姐", "先生", "学长"],
  stopNames: ["无", "暂无", "未明", "未知", "无名", "父亲", "母亲", "父", "母", "父母", "师父", "师傅", "老师", "师尊", "弟子", "徒弟", "兄弟", "姐妹", "哥哥", "姐姐", "妹妹", "弟弟", "本王", "女王陛下", "陛下", "本座", "老夫", "小子", "家族", "族人", "众人", "主角", "敌人", "三少爷", "废物", "妹妹+保护者"],
  nonNameWords: ["师徒", "父子", "父女", "母子", "母女", "兄弟", "姐妹", "道侣", "敌对", "盟友", "师父", "老师", "父亲", "母亲", "先祖", "长辈", "间接", "火灵", "关系", "对象", "同伴", "玩伴", "共事者", "守护", "少年期", "青年期", "早期", "后期", "当前", "存活", "死亡", "可能", "疑似", "宗门", "宗主", "掌门", "师兄", "师姐", "族长", "化名", "羁绊", "女性", "男性", "青年", "少年", "核心", "的"],
  nonNameSuffixes: ["宗", "阁", "学院", "势力"],
  minNameChars: 2,
  maxAliasChars: 12,
  summaryMaxChars: 220,
  maxReportBytes: 32 * 1024 * 1024,
  graphBuildTimeoutMs: 60_000,
  relationHeadMaxChars: 100,
  targetPrefixWords: ["与", "和", "父亲", "母亲", "师父", "师傅", "老师", "师尊", "兄长", "哥哥", "姐姐", "弟弟", "妹妹"],
  targetJoinWords: ["、", "/", "／", "与", "和", "及", "以及"],
  directRelationPrefixes: ["为", "是", "其", "他", "她", "的", "之", "与", "和", "互为", "双方", "关系", "核心", "启蒙", "亲生", "亲传", "唯一", "名义", "表面", "当前", "长期", "早期", "后期", "曾", "不", "并非", "仅", "只", "最重要"],
  directRelationSuffixes: ["之一", "关系", "身份", "兼", "及", "与", "和", "/", "、"],
  qualifierWindowChars: 8,
  negativeWords: ["并非", "不是", "并不是", "不再是", "不属于", "没有", "未曾", "未建立", "无血缘", "否认", "非"],
  changingWords: ["曾是", "曾为", "曾经是", "曾经为", "昔日的", "原本是", "原本为", "以前是", "以前为", "早期是", "早期为", "后期成为", "后来成为", "后期为", "后期是", "转为", "变为", "变成", "不再", "解除", "退婚", "由", "从"],
  uncertainWords: ["疑似", "可能", "名义", "名为", "表面", "假扮", "伪装", "复杂", "互相提防", "猜忌", "潜在", "拟", "未来", "有望", "预期", "初步"],
  emptyRelationValues: ["无", "暂无", "未说明", "原文未说明", "未提及", "无明确关系"],
  openRelationLabelMaxChars: 18,
  openRelationMarkers: ["关系类型为", "关系类型是", "关系类型", "关系为", "关系是", "关系：", "关系:", "双方互为", "双方是", "双方为", "互为"],
  openRelationSuffixes: ["关系", "对象", "伙伴", "搭档", "盟友", "同伴", "见证人", "担保人", "见证者", "担保者", "指挥者", "看守者", "追杀者", "追捕者", "报恩者", "受恩者", "围攻者", "协同者", "养育者", "教导者", "发起者", "引荐者", "恩人", "契约", "羁绊", "共生", "共鸣", "关联"],
  openRelationStopWords: ["窗口", "未说明", "原文", "具体", "身份", "境界", "修为", "宗门", "血脉", "成员", "长老", "学院", "势力", "火灵", "间接"],
  openRelationActionPrefixes: ["维系", "建立", "寻找", "进行", "完成", "参与", "通过", "借助", "需要", "承诺", "前往", "开始", "继续", "提供", "获得", "试图", "企图", "希望", "作为", "因", "由", "将", "被"],
  relationContextSuffixes: ["期间", "时期", "阶段", "早期", "后期", "当前", "现在", "过去"],
  relationRules: [
    { kind: "family", label: "父子", keywords: ["父子"], supersedes: ["亲子"] },
    { kind: "family", label: "父女", keywords: ["父女"], supersedes: ["亲子"] },
    { kind: "family", label: "母子", keywords: ["母子"], supersedes: ["亲子"] },
    { kind: "family", label: "母女", keywords: ["母女"], supersedes: ["亲子"] },
    { kind: "family", label: "亲子", keywords: ["父亲", "母亲", "儿子", "女儿"], directKeywords: ["父亲", "母亲", "儿子", "女儿"] },
    { kind: "family", label: "兄弟", keywords: ["兄弟"], supersedes: ["手足"], excludedPhrases: ["师兄弟", "同门兄弟"] },
    { kind: "family", label: "姐妹", keywords: ["姐妹"], supersedes: ["手足"], excludedPhrases: ["师姐妹", "同门姐妹"] },
    { kind: "family", label: "手足", keywords: ["哥哥", "弟弟", "兄长", "姐姐", "妹妹", "兄妹", "姐弟", "亲弟", "亲兄", "二弟", "三弟"], directKeywords: ["哥哥", "弟弟", "兄长", "姐姐", "妹妹"] },
    { kind: "family", label: "道侣", keywords: ["道侣", "夫妻", "丈夫", "妻子", "夫妇", "伴侣"] },
    { kind: "family", label: "亲属", keywords: ["亲属", "血亲", "先祖", "祖父", "祖母", "祖孙", "族兄", "族弟", "表兄", "表弟"], directKeywords: ["先祖", "祖父", "祖母", "族兄", "族弟", "表兄", "表弟"] },
    { kind: "mentor", label: "师徒", keywords: ["师徒", "师父", "师傅", "老师", "师尊", "导师", "徒弟", "弟子", "传道授业"], directKeywords: ["师父", "师傅", "老师", "师尊", "导师", "徒弟", "弟子"] },
    { kind: "friendly", label: "好友", keywords: ["好友", "朋友", "友人", "挚友", "玩伴", "青梅竹马"] },
    { kind: "friendly", label: "盟友", keywords: ["盟友", "联盟伙伴"] },
    { kind: "friendly", label: "同伴", keywords: ["同伴", "同行者", "同行同伴", "队友", "伙伴"] },
    { kind: "hostile", label: "敌对", keywords: ["敌对", "宿敌", "仇敌", "敌人", "死敌", "仇恨关系", "宿命对手", "仇人", "对立", "敌视"] },
    { kind: "sect", label: "同门", keywords: ["同门", "师兄弟", "师姐妹", "同门师兄", "同门师弟"] },
    { kind: "hierarchy", label: "主从", keywords: ["主从", "主人", "仆从", "仆人", "侍从", "侍女", "属下", "部下", "上下级"], directKeywords: ["主人", "仆人", "侍女", "属下", "部下"] },
    { kind: "hierarchy", label: "追随", keywords: ["追随者", "追随对象", "效忠对象", "效忠者", "忠诚追随"] },
    { kind: "trade", label: "交易", keywords: ["交易关系", "交易对象", "交易对手", "交易伙伴", "交易搭档", "利益交换", "资源交换"] },
    { kind: "rescue", label: "救助", keywords: ["救命恩人", "救命之恩", "救助者", "救治者", "救助对象", "救治对象", "救援对象"], directKeywords: ["救命之恩"], directPrefixes: ["因", "受", "接受", "被", "受到", "欠下", "曾受", "多次", "对", "以", "并以", "救治与", "兼具"], directSuffixes: ["所", "而", "换取", "建立"] },
    { kind: "protection", label: "保护", keywords: ["保护者", "守护者", "庇护者", "保护对象", "守护对象", "庇护对象", "暗护者"] },
    { kind: "cooperation", label: "合作", keywords: ["合作者", "合作伙伴", "合作对象", "临时合作", "协作", "共同行动", "合作关系", "短期合作"] },
    { kind: "competition", label: "竞争", keywords: ["竞争者", "竞争对手", "竞争对象", "同辈对手", "竞争关系", "约战对手"] },
    { kind: "romance", label: "恋慕", keywords: ["恋慕", "爱慕", "追求者", "追求对象", "情感对象", "情感羁绊", "暗恋", "单恋"] },
    { kind: "romance", label: "暧昧", keywords: ["暧昧"] },
    { kind: "engagement", label: "婚约", keywords: ["婚约", "未婚妻", "未婚夫", "订婚对象"] },
    { kind: "instrumental", label: "利用", keywords: ["相互利用", "互相利用", "利用对象", "被利用者", "单方面利用"] },
    { kind: "control", label: "控制", keywords: ["控制者", "被控者", "控制对象", "操控对象", "控制关系", "操控关系"] }
  ],
  relationStyles: [
    { kind: "family", label: "亲属", color: "#cf9e23" },
    { kind: "mentor", label: "师徒", color: "#218577" },
    { kind: "friendly", label: "友好", color: "#497fc1" },
    { kind: "hostile", label: "敌对", color: "#ca644c" },
    { kind: "sect", label: "同门", color: "#65858b" },
    { kind: "hierarchy", label: "主从与追随", color: "#79699d" },
    { kind: "trade", label: "交易", color: "#ab824e" },
    { kind: "rescue", label: "救助", color: "#679464" },
    { kind: "protection", label: "保护", color: "#499895" },
    { kind: "cooperation", label: "合作", color: "#578eac" },
    { kind: "competition", label: "竞争", color: "#b27c54" },
    { kind: "romance", label: "情感", color: "#b17391" },
    { kind: "engagement", label: "婚约", color: "#a87c8e" },
    { kind: "instrumental", label: "利用", color: "#8c8660" },
    { kind: "control", label: "控制", color: "#937068" },
    { kind: "other", label: "其他", color: "#8a9099" }
  ]
};

export function isCharacterGraphReport(
  reportName: string,
  policy: CharacterGraphPolicy = DEFAULT_CHARACTER_GRAPH_POLICY
): boolean {
  let name = (reportName.split(/[\\/]/u).pop() ?? reportName).normalize("NFKC").trim().replace(/\.(?:md|txt)$/iu, "");
  for (const prefix of policy.reportPrefixes) {
    if (name.startsWith(prefix.normalize("NFKC"))) name = name.slice(prefix.normalize("NFKC").length).trim();
  }
  return policy.reportNames.some((candidate) => candidate.normalize("NFKC").trim() === name);
}
