import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "@novel-extractor/config";
import { parseReportCards } from "@novel-extractor/tools";
import type { ReportCardIndex } from "./reportCardIndex";
import {
  buildReportCardRetrievalDocuments,
  ensureReportCardRetrievalManifest
} from "./reportCardRetrievalIndex";

const reportRelativePath = "assets/books/book-1/reports/objects.md";
const reportContent = [
  "### 青鲤舌剑（青鲤剑）",
  "",
  "- 类型：法宝",
  "- 持有者：韩立",
  "",
  "### 乌煞魔杀阵",
  "",
  "- 类型：复合阵法",
  "- 组件：玄水、月珠与金乌城墙",
  "",
  "### 金乌城墙",
  "",
  "- 类型：阵法组件",
  ""
].join("\n");

function makeIndex(): ReportCardIndex {
  const parsed = parseReportCards({ content: reportContent, reportRelativePath });
  return {
    version: 1,
    bookId: "book-1",
    reportIdentity: "report-objects",
    templateId: "template-objects",
    outputFileName: "objects.md",
    reportHash: parsed.reportHash,
    updatedAt: "2026-08-12T00:00:00.000Z",
    cards: parsed.cards.map((card) => ({
      cardId: card.cardId,
      ordinal: card.ordinal,
      cardName: card.cardName,
      summary: `${card.cardName}摘要`,
      cardHash: card.cardHash,
      boundaryProfile: card.boundaryProfile
    }))
  };
}

describe("report-card retrieval index", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-retrieval-index-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("builds deterministic documents without template-specific field assumptions", () => {
    const input = {
      reportIdentity: "report-objects",
      reportRelativePath,
      reportContent,
      index: makeIndex(),
      policyHash: "policy-a"
    };
    const first = buildReportCardRetrievalDocuments(input);
    const second = buildReportCardRetrievalDocuments(input);

    expect(second).toEqual(first);
    expect(first[0]?.normalizedNames).toEqual(
      expect.arrayContaining(["青鲤舌剑", "青鲤舌剑(青鲤剑)", "青鲤剑"])
    );
    expect(first[0]?.lexicalText).toContain("持有者：韩立");
    expect(first[0]?.relationKeys).toEqual([]);
    expect(first.map((document) => document.cardHash)).toEqual(
      makeIndex().cards.map((card) => card.cardHash)
    );
  });

  it("builds deterministic one-hop edges only from configured relationship fields", () => {
    const relationshipPolicy = getDefaultConfig().stagedCardFlowDefaults.cardRetrieval.channels.relationship;
    const documents = buildReportCardRetrievalDocuments({
      reportIdentity: "report-objects",
      reportRelativePath,
      reportContent,
      index: makeIndex(),
      policyHash: "policy-relationship",
      relationshipPolicy
    });
    const formation = documents.find((document) => document.cardName === "乌煞魔杀阵");

    expect(formation?.relationEdges).toEqual([
      {
        neighbor: { value: "金乌城墙", keyType: "report_card" },
        relationType: "component_of",
        direction: "inbound"
      }
    ]);
  });

  it("reuses a valid manifest and rebuilds corrupted or policy-stale cache files", async () => {
    const common = {
      projectRoot: tempRoot,
      manifestRelativePath: "metadata/card-retrieval/book-1/report-objects.manifest.json",
      reportIdentity: "report-objects",
      reportRelativePath,
      reportContent,
      index: makeIndex(),
      policyHash: "policy-a",
      now: () => "2026-08-12T00:00:00.000Z"
    };
    await expect(ensureReportCardRetrievalManifest(common)).resolves.toMatchObject({
      status: "rebuilt",
      rebuildReason: "missing"
    });
    await expect(ensureReportCardRetrievalManifest(common)).resolves.toMatchObject({ status: "reused" });

    const manifestPath = path.join(
      tempRoot,
      "metadata",
      "card-retrieval",
      "book-1",
      "report-objects.manifest.json"
    );
    const persistedManifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
      cards: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    expect(Object.keys(persistedManifest).sort()).toEqual([
      "bookId",
      "cards",
      "policyHash",
      "reportHash",
      "reportIdentity",
      "retrievalDocumentVersion",
      "updatedAt",
      "version"
    ]);
    expect(Object.keys(persistedManifest.cards[0] ?? {}).sort()).toEqual([
      "cardHash",
      "cardId",
      "retrievalTextHash"
    ]);
    await fs.writeFile(manifestPath, "{broken", "utf8");
    await expect(ensureReportCardRetrievalManifest(common)).resolves.toMatchObject({
      status: "rebuilt",
      rebuildReason: "corrupted"
    });
    await expect(
      ensureReportCardRetrievalManifest({ ...common, policyHash: "policy-b" })
    ).resolves.toMatchObject({ status: "rebuilt", rebuildReason: "stale" });
  });

  it("rejects a stale report-card index instead of constructing a mixed cache", () => {
    const stale = makeIndex();
    stale.cards[0]!.cardHash = "stale-card-hash";
    expect(() =>
      buildReportCardRetrievalDocuments({
        reportIdentity: "report-objects",
        reportRelativePath,
        reportContent,
        index: stale,
        policyHash: "policy-a"
      })
    ).toThrowError(expect.objectContaining({ code: "REPORT_CARD_RETRIEVAL_INDEX_STALE" }));
  });
});
