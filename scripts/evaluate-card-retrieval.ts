#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import { evaluateHistoricalWeakLabelsFromProject } from "../packages/retrieval/src/evaluation.ts";

const HELP = `用法：
  node scripts/evaluate-card-retrieval.ts --project-root <项目目录> [--book <bookId>] [--job <jobId>] [--audit-decisions <JSON文件>]

说明：
  只读扫描 runs 下成对的 *.state.json / *.cards.json，以及 metadata/card-index。
  历史弱标签按 matchedCardIds 减 rejectedCardIds 计算。
  如提供审计决策文件，只应用具有 sampleId、candidateId、targetCardId、reason、evidence 的明确 reject 决策。
  标准输出为 JSON，只包含聚合统计和各类 ID，不包含卡片正文、摘要或项目绝对路径。

参数：
  --project-root <path>  必填，NovelExtractor 项目根目录
  --book <bookId>       可选，只评估指定书籍
  --job <jobId>         可选，只评估指定任务
  --audit-decisions <path> 可选，只读应用弱标签审计决策文件
  --help, -h            显示帮助
`;

function parseArguments(argv: readonly string[]): {
  projectRoot?: string;
  bookId?: string;
  jobId?: string;
  auditDecisionFilePath?: string;
  help: boolean;
} {
  const result: {
    projectRoot?: string;
    bookId?: string;
    jobId?: string;
    auditDecisionFilePath?: string;
    help: boolean;
  } = {
    help: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      result.help = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} 缺少参数值`);
    }
    if (argument === "--project-root") result.projectRoot = value;
    else if (argument === "--book") result.bookId = value;
    else if (argument === "--job") result.jobId = value;
    else if (argument === "--audit-decisions") result.auditDecisionFilePath = value;
    else throw new Error(`未知参数：${argument}`);
    index += 1;
  }
  return result;
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseArguments>;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!parsed.projectRoot) {
    process.stderr.write(`必须提供 --project-root。\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  try {
    const evaluation = await evaluateHistoricalWeakLabelsFromProject({
      projectRoot: path.resolve(parsed.projectRoot),
      ...(parsed.bookId ? { bookId: parsed.bookId } : {}),
      ...(parsed.jobId ? { jobId: parsed.jobId } : {}),
      ...(parsed.auditDecisionFilePath
        ? { auditDecisionFilePath: path.resolve(parsed.auditDecisionFilePath) }
        : {})
    });
    process.stdout.write(`${JSON.stringify(evaluation, null, 2)}\n`);
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown; artifactId?: unknown };
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: typeof record.code === "string" ? record.code : "HISTORICAL_EVALUATION_FAILED",
      message: typeof record.message === "string" ? record.message : String(error),
      ...(typeof record.artifactId === "string" ? { artifactId: record.artifactId } : {})
    })}\n`);
    process.exitCode = 1;
  }
}

await main();
