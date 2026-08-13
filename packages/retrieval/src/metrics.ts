export interface RetrievalEvaluationSample {
  sampleId: string;
  expectedCardIds: readonly string[];
  retrievedCardIds: readonly string[];
  group?: string;
}

export interface RetrievalMetrics {
  sampleCount: number;
  zeroTargetSampleCount: number;
  targetBearingSampleCount: number;
  targetCount: number;
  retrievedTargetCount: number;
  targetRecall: number;
  allTargetCoverageCount: number;
  allTargetCoverage: number;
  averageCandidateCount: number;
  p50CandidateCount: number;
  p95CandidateCount: number;
  maxCandidateCount: number;
}

export interface GroupedRetrievalMetrics {
  overall: RetrievalMetrics;
  byGroup: Record<string, RetrievalMetrics>;
}

function compareStable(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function percentile(sorted: readonly number[], percentileValue: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const rank = Math.ceil(percentileValue * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(rank, sorted.length - 1))] ?? 0;
}

export function computeRetrievalMetrics(
  samples: readonly RetrievalEvaluationSample[]
): RetrievalMetrics {
  let targetCount = 0;
  let retrievedTargetCount = 0;
  let allTargetCoverageCount = 0;
  let targetBearingSampleCount = 0;
  const candidateCounts: number[] = [];

  for (const sample of samples) {
    const expected = new Set(sample.expectedCardIds);
    const retrieved = new Set(sample.retrievedCardIds);
    candidateCounts.push(retrieved.size);
    targetCount += expected.size;
    if (expected.size === 0) {
      continue;
    }
    targetBearingSampleCount += 1;
    let retrievedForSample = 0;
    for (const cardId of expected) {
      if (retrieved.has(cardId)) {
        retrievedForSample += 1;
      }
    }
    retrievedTargetCount += retrievedForSample;
    if (retrievedForSample === expected.size) {
      allTargetCoverageCount += 1;
    }
  }
  candidateCounts.sort((left, right) => left - right);
  return {
    sampleCount: samples.length,
    zeroTargetSampleCount: samples.length - targetBearingSampleCount,
    targetBearingSampleCount,
    targetCount,
    retrievedTargetCount,
    targetRecall: targetCount === 0 ? 1 : retrievedTargetCount / targetCount,
    allTargetCoverageCount,
    allTargetCoverage:
      targetBearingSampleCount === 0 ? 1 : allTargetCoverageCount / targetBearingSampleCount,
    averageCandidateCount:
      candidateCounts.length === 0
        ? 0
        : candidateCounts.reduce((total, count) => total + count, 0) /
          candidateCounts.length,
    p50CandidateCount: percentile(candidateCounts, 0.5),
    p95CandidateCount: percentile(candidateCounts, 0.95),
    maxCandidateCount: candidateCounts.at(-1) ?? 0
  };
}

export function computeGroupedRetrievalMetrics(
  samples: readonly RetrievalEvaluationSample[]
): GroupedRetrievalMetrics {
  const groups = new Map<string, RetrievalEvaluationSample[]>();
  for (const sample of samples) {
    const group = sample.group ?? "ungrouped";
    const groupSamples = groups.get(group) ?? [];
    groupSamples.push(sample);
    groups.set(group, groupSamples);
  }
  return {
    overall: computeRetrievalMetrics(samples),
    byGroup: Object.fromEntries(
      [...groups.entries()]
        .sort(([left], [right]) => compareStable(left, right))
        .map(([group, groupSamples]) => [group, computeRetrievalMetrics(groupSamples)])
    )
  };
}
