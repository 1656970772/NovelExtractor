import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { CoverageIndexCorruptionStrategy } from "./reportCoverageIndex";
import { loadReportCoverageIndex } from "./reportCoverageIndex";

export interface DeleteBookGeneratedReportArtifactsInput {
  projectRoot: string;
  bookId: string;
  reportsDirectoryName: string;
  cardIndexRelativeDirectory: string;
  cardRetrievalRelativeDirectory: string;
  globalCoverageRelativePath: string;
  batchCoverageRelativeDirectory: string;
  coverageCorruptionStrategy: CoverageIndexCorruptionStrategy;
}

export interface DeleteBookGeneratedReportArtifactsResult {
  deletedFileCount: number;
  deletedCoverageRecordCount: number;
}

function assertSafePathSegment(value: string, label: string): string {
  if (
    !value ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error(`unsafe ${label} path segment`);
  }
  return value;
}

function resolveProjectPath(projectRoot: string, relativePath: string): string {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, relativePath);
  if (target === root || !target.startsWith(`${root}${path.sep}`)) {
    throw new Error("unsafe project-relative path");
  }
  return target;
}

async function countFiles(root: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      count += await countFiles(path.join(root, entry.name));
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

async function findCoverageIndexPaths(root: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const paths: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      paths.push(...(await findCoverageIndexPaths(entryPath)));
    } else if (entry.isFile() && entry.name === "coverage-index.json") {
      paths.push(entryPath);
    }
  }
  return paths;
}

async function deleteCoverageRecordsForBook(
  input: DeleteBookGeneratedReportArtifactsInput
): Promise<number> {
  const projectRoot = path.resolve(input.projectRoot);
  const globalCoveragePath = resolveProjectPath(projectRoot, input.globalCoverageRelativePath);
  const batchCoverageRoot = resolveProjectPath(projectRoot, input.batchCoverageRelativeDirectory);
  const coveragePaths = new Set([
    globalCoveragePath,
    ...(await findCoverageIndexPaths(batchCoverageRoot))
  ]);
  let deletedCount = 0;

  for (const coveragePath of coveragePaths) {
    const relativePath = path.relative(projectRoot, coveragePath);
    const store = await loadReportCoverageIndex({
      projectRoot,
      relativePath,
      corruptionStrategy: input.coverageCorruptionStrategy
    });
    const currentDeletedCount = store.deleteRecordsForBook(input.bookId);
    if (currentDeletedCount > 0) {
      await store.save();
      deletedCount += currentDeletedCount;
    }
  }
  return deletedCount;
}

export async function deleteBookGeneratedReportArtifacts(
  input: DeleteBookGeneratedReportArtifactsInput
): Promise<DeleteBookGeneratedReportArtifactsResult> {
  const bookId = assertSafePathSegment(input.bookId, "book id");
  const reportsDirectoryName = assertSafePathSegment(
    input.reportsDirectoryName,
    "reports directory"
  );
  const projectRoot = path.resolve(input.projectRoot);
  const reportsRoot = resolveProjectPath(
    projectRoot,
    path.join("assets", "books", bookId, reportsDirectoryName)
  );
  const cardIndexRoot = resolveProjectPath(
    projectRoot,
    path.join(input.cardIndexRelativeDirectory, bookId)
  );
  const cardRetrievalRoot = resolveProjectPath(
    projectRoot,
    path.join(input.cardRetrievalRelativeDirectory, bookId)
  );
  const deletedFileCount = await countFiles(reportsRoot);
  const deletedCoverageRecordCount = await deleteCoverageRecordsForBook(input);

  await Promise.all([
    fs.rm(reportsRoot, { force: true, recursive: true }),
    fs.rm(cardIndexRoot, { force: true, recursive: true }),
    fs.rm(cardRetrievalRoot, { force: true, recursive: true })
  ]);
  await fs.mkdir(reportsRoot, { recursive: true });

  return { deletedFileCount, deletedCoverageRecordCount };
}
