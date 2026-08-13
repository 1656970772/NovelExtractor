#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";

const CONTRACT_VERSION = "template-purity-audit-v1" as const;

interface AuditDecision {
  decision: "delete";
  bookId: string;
  templateId: string;
  outputFileName: string;
  cardId: string;
  cardName: string;
  reason: string;
  ruleEvidence: string;
  confidence: "high";
}

interface AuditFile {
  contractVersion: typeof CONTRACT_VERSION;
  decisions: AuditDecision[];
}

interface IndexCard {
  cardId: string;
  ordinal: number;
  cardName: string;
  summary: string;
  cardHash: string;
  boundaryProfile: ReportCardBoundaryProfile;
}

interface ReportCardBoundaryProfile {
  cardHeadingLevel: 3;
  fieldStrategy: "markdown-fields" | "level-four-sections";
}

interface ParsedReportCard {
  cardId: string;
  ordinal: number;
  cardName: string;
  cardHash: string;
  cardMarkdown: string;
  range: { start: number; end: number };
  boundaryProfile: ReportCardBoundaryProfile;
}

interface ReportCardIndex {
  version: 1;
  bookId: string;
  reportIdentity: string;
  templateId: string;
  outputFileName: string;
  reportHash: string;
  updatedAt: string;
  cards: IndexCard[];
}

interface ProjectRuntimeReport {
  bookId: string;
  fileName: string;
  byteSize: number;
  updatedAt: string;
  [key: string]: unknown;
}

const HELP = `用法：
  node scripts/apply-template-purity-audit.ts --project-root <目录> --audit <JSON> [--audit <JSON> ...] [--apply]

默认只做 dry-run。--apply 会先备份原报告、索引和审计清单，再删除清单中高置信的模板违规卡并重建索引。
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`audit decision has invalid ${key}`);
  }
  return value.trim();
}

function parseAudit(value: unknown): AuditFile {
  if (!isRecord(value) || value.contractVersion !== CONTRACT_VERSION || !Array.isArray(value.decisions)) {
    throw new Error(`audit file must use ${CONTRACT_VERSION}`);
  }
  const identities = new Set<string>();
  const decisions = value.decisions.map((item) => {
    if (!isRecord(item) || item.decision !== "delete" || item.confidence !== "high") {
      throw new Error("every audit decision must explicitly be a high-confidence delete");
    }
    const decision: AuditDecision = {
      decision: "delete",
      bookId: requiredString(item, "bookId"),
      templateId: requiredString(item, "templateId"),
      outputFileName: requiredString(item, "outputFileName"),
      cardId: requiredString(item, "cardId"),
      cardName: requiredString(item, "cardName"),
      reason: requiredString(item, "reason"),
      ruleEvidence: requiredString(item, "ruleEvidence"),
      confidence: "high"
    };
    if (/[/\\]/u.test(decision.bookId) || /[/\\]/u.test(decision.templateId)) {
      throw new Error("bookId and templateId must be safe path segments");
    }
    if (decision.outputFileName !== path.basename(decision.outputFileName)) {
      throw new Error("outputFileName must be a file name, not a path");
    }
    const identity = JSON.stringify([
      decision.bookId,
      decision.templateId,
      decision.outputFileName,
      decision.cardId
    ]);
    if (identities.has(identity)) throw new Error("audit file contains a duplicate card decision");
    identities.add(identity);
    return decision;
  });
  decisions.sort(
    (left, right) =>
      left.bookId.localeCompare(right.bookId) ||
      left.templateId.localeCompare(right.templateId) ||
      left.outputFileName.localeCompare(right.outputFileName) ||
      left.cardId.localeCompare(right.cardId)
  );
  return { contractVersion: CONTRACT_VERSION, decisions };
}

function combineAuditFiles(files: readonly AuditFile[]): AuditFile {
  const byIdentity = new Map<string, AuditDecision>();
  for (const decision of files.flatMap((file) => file.decisions)) {
    const identity = JSON.stringify([
      decision.bookId,
      decision.templateId,
      decision.outputFileName,
      decision.cardId
    ]);
    const existing = byIdentity.get(identity);
    if (existing && existing.cardName !== decision.cardName) {
      throw new Error("audit files disagree about the name of the same card ID");
    }
    if (!existing) byIdentity.set(identity, decision);
  }
  const decisions = [...byIdentity.values()].sort(
    (left, right) =>
      left.bookId.localeCompare(right.bookId) ||
      left.templateId.localeCompare(right.templateId) ||
      left.outputFileName.localeCompare(right.outputFileName) ||
      left.cardId.localeCompare(right.cardId)
  );
  return { contractVersion: CONTRACT_VERSION, decisions };
}

function parseArguments(argv: readonly string[]): {
  projectRoot?: string;
  auditPaths: string[];
  apply: boolean;
  help: boolean;
} {
  const result: { projectRoot?: string; auditPaths: string[]; apply: boolean; help: boolean } = {
    auditPaths: [],
    apply: false,
    help: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") {
      result.apply = true;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      result.help = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${argument} 缺少参数值`);
    if (argument === "--project-root") result.projectRoot = value;
    else if (argument === "--audit") result.auditPaths.push(value);
    else throw new Error(`未知参数：${argument}`);
    index += 1;
  }
  return result;
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
}

function hashReportContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function createReportCardId(input: {
  reportRelativePath: string;
  boundaryProfile: ReportCardBoundaryProfile;
  cardName: string;
  occurrence: number;
}): string {
  const identity = [
    input.reportRelativePath.replace(/\\/gu, "/").normalize("NFC").trim(),
    input.boundaryProfile.cardHeadingLevel,
    input.boundaryProfile.fieldStrategy,
    input.cardName.normalize("NFC").trim(),
    input.occurrence
  ];
  return `card-${hashReportContent(JSON.stringify(identity)).slice(0, 24)}`;
}

function parseReportCards(input: {
  content: string;
  reportRelativePath: string;
  boundaryProfile?: ReportCardBoundaryProfile;
}): { reportHash: string; cards: ParsedReportCard[] } {
  const boundaryProfile = input.boundaryProfile ?? {
    cardHeadingLevel: 3,
    fieldStrategy: "markdown-fields"
  };
  const headings: Array<{ level: number; name: string; start: number }> = [];
  const linePattern = /.*(?:\r\n|\r|\n|$)/gu;
  let insideFence = false;
  for (const match of input.content.matchAll(linePattern)) {
    if (match[0].length === 0) continue;
    const line = match[0].replace(/\r\n|\r|\n$/u, "");
    if (/^\s*(```|~~~)/u.test(line)) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      headings.push({
        level: heading[1]!.length,
        name: heading[2]!.trim(),
        start: match.index ?? 0
      });
    }
  }
  const occurrences = new Map<string, number>();
  const cards = headings.flatMap((heading, index): ParsedReportCard[] => {
    if (heading.level !== 3) return [];
    const next = headings.slice(index + 1).find((candidate) => candidate.level <= 3);
    const end = next?.start ?? input.content.length;
    const normalizedName = heading.name.normalize("NFC").trim();
    const occurrence = occurrences.get(normalizedName) ?? 0;
    occurrences.set(normalizedName, occurrence + 1);
    const cardMarkdown = input.content.slice(heading.start, end);
    return [{
      cardId: createReportCardId({
        reportRelativePath: input.reportRelativePath,
        boundaryProfile,
        cardName: heading.name,
        occurrence
      }),
      ordinal: 0,
      cardName: heading.name,
      cardHash: hashReportContent(cardMarkdown),
      cardMarkdown,
      range: { start: heading.start, end },
      boundaryProfile
    }];
  });
  cards.forEach((card, ordinal) => {
    card.ordinal = ordinal;
  });
  return { reportHash: hashReportContent(input.content), cards };
}

function assertIndex(value: unknown, filePath: string): asserts value is ReportCardIndex {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.bookId !== "string" ||
    typeof value.reportIdentity !== "string" ||
    typeof value.templateId !== "string" ||
    typeof value.outputFileName !== "string" ||
    typeof value.reportHash !== "string" ||
    !Array.isArray(value.cards)
  ) {
    throw new Error(`invalid report-card index: ${path.basename(filePath)}`);
  }
}

function updateProjectRuntimeReports(input: {
  value: unknown;
  reports: readonly {
    bookId: string;
    outputFileName: string;
    content: string;
  }[];
  updatedAt: string;
}): { value: unknown; missingReportNames: string[] } {
  if (!isRecord(input.value) || !Array.isArray(input.value.reports)) {
    throw new Error("project-runtime.json has no reports array");
  }
  const updates = new Map(
    input.reports.map((report) => [JSON.stringify([report.bookId, report.outputFileName]), report] as const)
  );
  const matched = new Set<string>();
  const reports = input.value.reports.map((value) => {
    if (
      !isRecord(value) ||
      typeof value.bookId !== "string" ||
      typeof value.fileName !== "string" ||
      typeof value.byteSize !== "number" ||
      typeof value.updatedAt !== "string"
    ) {
      throw new Error("project-runtime.json contains an invalid report entry");
    }
    const key = JSON.stringify([value.bookId, value.fileName]);
    const update = updates.get(key);
    if (!update) return value;
    if (matched.has(key)) throw new Error(`project-runtime.json contains duplicate report metadata: ${value.fileName}`);
    matched.add(key);
    return {
      ...(value as ProjectRuntimeReport),
      byteSize: Buffer.byteLength(update.content, "utf8"),
      updatedAt: input.updatedAt
    };
  });
  const missingReportNames = [...updates.keys()]
    .filter((key) => !matched.has(key))
    .map((key) => JSON.parse(key)[1] as string)
    .sort();
  return { value: { ...input.value, reports }, missingReportNames };
}

async function findIndex(input: {
  projectRoot: string;
  bookId: string;
  templateId: string;
  outputFileName: string;
}): Promise<{ filePath: string; index: ReportCardIndex }> {
  const root = path.join(input.projectRoot, "metadata", "card-index", input.bookId);
  const files = (await fs.readdir(root)).filter((name) => name.endsWith(".index.json")).sort();
  const matches: Array<{ filePath: string; index: ReportCardIndex }> = [];
  for (const name of files) {
    const filePath = path.join(root, name);
    const value = await readJson(filePath);
    assertIndex(value, filePath);
    if (
      value.bookId === input.bookId &&
      value.templateId === input.templateId &&
      value.outputFileName === input.outputFileName
    ) {
      matches.push({ filePath, index: value });
    }
  }
  if (matches.length !== 1) {
    throw new Error(`expected exactly one index for ${input.bookId}/${input.templateId}/${input.outputFileName}`);
  }
  return matches[0]!;
}

function removeCards(content: string, ranges: readonly { start: number; end: number }[]): string {
  let result = content;
  for (const range of [...ranges].sort((left, right) => right.start - left.start)) {
    result = result.slice(0, range.start) + result.slice(range.end);
  }
  return result;
}

function summariesByHash(index: ReportCardIndex): Map<string, string> {
  const grouped = new Map<string, Set<string>>();
  for (const card of index.cards) {
    const values = grouped.get(card.cardHash) ?? new Set<string>();
    values.add(card.summary);
    grouped.set(card.cardHash, values);
  }
  return new Map(
    [...grouped.entries()]
      .filter(([, summaries]) => summaries.size === 1)
      .map(([cardHash, summaries]) => [cardHash, [...summaries][0]!] as const)
  );
}

async function copyBackup(input: {
  backupRoot: string;
  projectRoot: string;
  sourcePath: string;
}): Promise<void> {
  const relative = path.relative(input.projectRoot, input.sourcePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("refusing to back up a path outside projectRoot");
  }
  const destination = path.join(input.backupRoot, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(input.sourcePath, destination);
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tempPath, content, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!args.projectRoot || args.auditPaths.length === 0) {
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }
  const projectRoot = path.resolve(args.projectRoot);
  const auditPaths = args.auditPaths.map((auditPath) => path.resolve(auditPath));
  const auditFiles = await Promise.all(auditPaths.map(async (auditPath) => parseAudit(await readJson(auditPath))));
  const audit = combineAuditFiles(auditFiles);
  const grouped = new Map<string, AuditDecision[]>();
  for (const decision of audit.decisions) {
    const key = JSON.stringify([decision.bookId, decision.templateId, decision.outputFileName]);
    const values = grouped.get(key) ?? [];
    values.push(decision);
    grouped.set(key, values);
  }

  const prepared: Array<{
    decisions: AuditDecision[];
    reportPath: string;
    indexPath: string;
    reportContent: string;
    newReportContent: string;
    newIndex: ReportCardIndex;
    cardIdRemap: Array<{ oldCardId: string; newCardId: string }>;
  }> = [];
  const updatedAt = new Date().toISOString();
  for (const decisions of grouped.values()) {
    const first = decisions[0]!;
    const reportPath = path.join(
      projectRoot,
      "assets",
      "books",
      first.bookId,
      "reports",
      first.outputFileName
    );
    const { filePath: indexPath, index } = await findIndex({
      projectRoot,
      bookId: first.bookId,
      templateId: first.templateId,
      outputFileName: first.outputFileName
    });
    const reportContent = await fs.readFile(reportPath, "utf8");
    if (index.reportHash !== hashReportContent(reportContent)) {
      throw new Error(`report/index hash mismatch for ${first.outputFileName}`);
    }
    const boundaryProfile = index.cards[0]?.boundaryProfile;
    const parsed = parseReportCards({
      content: reportContent,
      reportRelativePath: `assets/books/${first.bookId}/reports/${first.outputFileName}`,
      boundaryProfile
    });
    const cardsById = new Map(parsed.cards.map((card) => [card.cardId, card] as const));
    const ranges = decisions.map((decision) => {
      const card = cardsById.get(decision.cardId);
      if (!card || card.cardName !== decision.cardName) {
        throw new Error(`audit identity no longer matches ${decision.outputFileName}/${decision.cardId}`);
      }
      return card.range;
    });
    const newReportContent = removeCards(reportContent, ranges);
    const reparsed = parseReportCards({
      content: newReportContent,
      reportRelativePath: `assets/books/${first.bookId}/reports/${first.outputFileName}`,
      boundaryProfile
    });
    const summaries = summariesByHash(index);
    const newIndex: ReportCardIndex = {
      ...index,
      reportHash: reparsed.reportHash,
      updatedAt,
      cards: reparsed.cards.map((card) => {
        const summary = summaries.get(card.cardHash);
        if (summary === undefined) {
          throw new Error(`cannot preserve the index summary for ${card.cardName}`);
        }
        return {
          cardId: card.cardId,
          ordinal: card.ordinal,
          cardName: card.cardName,
          summary,
          cardHash: card.cardHash,
          boundaryProfile: card.boundaryProfile
        };
      })
    };
    const oldCardsByHash = new Map(index.cards.map((card) => [card.cardHash, card] as const));
    const cardIdRemap = newIndex.cards.flatMap((card) => {
      const oldCard = oldCardsByHash.get(card.cardHash);
      return oldCard && oldCard.cardId !== card.cardId
        ? [{ oldCardId: oldCard.cardId, newCardId: card.cardId }]
        : [];
    });
    prepared.push({
      decisions,
      reportPath,
      indexPath,
      reportContent,
      newReportContent,
      newIndex,
      cardIdRemap
    });
  }

  const projectRuntimePath = path.join(projectRoot, "state", "project-runtime.json");
  const projectRuntime = updateProjectRuntimeReports({
    value: await readJson(projectRuntimePath),
    reports: prepared.map((item) => ({
      bookId: item.decisions[0]!.bookId,
      outputFileName: item.decisions[0]!.outputFileName,
      content: item.newReportContent
    })),
    updatedAt
  });
  const summary = {
    ok: true,
    mode: args.apply ? "apply" : "dry-run",
    contractVersion: CONTRACT_VERSION,
    reportCount: prepared.length,
    deletedCardCount: audit.decisions.length,
    projectRuntimeUpdatedReportCount: prepared.length - projectRuntime.missingReportNames.length,
    projectRuntimeMissingReportNames: projectRuntime.missingReportNames,
    reports: prepared.map((item) => ({
      bookId: item.decisions[0]!.bookId,
      templateId: item.decisions[0]!.templateId,
      outputFileName: item.decisions[0]!.outputFileName,
      beforeCardCount: item.newIndex.cards.length + item.decisions.length,
      afterCardCount: item.newIndex.cards.length,
      deletedCardIds: item.decisions.map((decision) => decision.cardId).sort(),
      cardIdRemap: item.cardIdRemap
    }))
  };
  if (!args.apply) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, "");
  const backupParent = path.join(projectRoot, "state", "template-purity-backups");
  const backupRoot = path.join(backupParent, stamp);
  await fs.mkdir(backupParent, { recursive: true });
  await fs.mkdir(backupRoot, { recursive: false });
  for (const [index, auditPath] of auditPaths.entries()) {
    await fs.copyFile(
      auditPath,
      path.join(backupRoot, `audit-decisions-${String(index + 1).padStart(2, "0")}.json`)
    );
  }
  for (const item of prepared) {
    await copyBackup({ backupRoot, projectRoot, sourcePath: item.reportPath });
    await copyBackup({ backupRoot, projectRoot, sourcePath: item.indexPath });
  }
  await copyBackup({ backupRoot, projectRoot, sourcePath: projectRuntimePath });
  await fs.writeFile(
    path.join(backupRoot, "application-summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8"
  );
  const mutatedPaths = [
    ...prepared.flatMap((item) => [item.reportPath, item.indexPath]),
    projectRuntimePath
  ];
  try {
    for (const item of prepared) {
      await writeFileAtomically(item.reportPath, item.newReportContent);
      await writeFileAtomically(item.indexPath, `${JSON.stringify(item.newIndex, null, 2)}\n`);
    }
    await writeFileAtomically(projectRuntimePath, `${JSON.stringify(projectRuntime.value, null, 2)}\n`);
  } catch (error) {
    const restorationFailures: string[] = [];
    for (const targetPath of mutatedPaths) {
      const relative = path.relative(projectRoot, targetPath);
      const backupPath = path.join(backupRoot, relative);
      try {
        await fs.copyFile(backupPath, targetPath);
      } catch {
        restorationFailures.push(relative);
      }
    }
    if (restorationFailures.length > 0) {
      throw new Error(
        `template-purity apply failed and rollback was incomplete for: ${restorationFailures.join(", ")}`,
        { cause: error }
      );
    }
    throw error;
  }
  process.stdout.write(`${JSON.stringify({ ...summary, backupRoot }, null, 2)}\n`);
}

await main();
