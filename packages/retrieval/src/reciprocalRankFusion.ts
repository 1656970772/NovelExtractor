import type {
  FusedCandidate,
  RecallChannelResult,
  RetainedReason,
  RetainedReasons
} from "./types";
import { compareStable } from "./normalize";

export interface ReciprocalRankFusionOptions {
  rrfK?: number;
  channelWeights?: Readonly<Record<string, number>>;
}

export function reciprocalRankFusion(
  channels: readonly RecallChannelResult[],
  options: ReciprocalRankFusionOptions = {}
): FusedCandidate[] {
  const rrfK = options.rrfK ?? 60;
  if (!Number.isFinite(rrfK) || rrfK < 0) {
    throw new RangeError("rrfK must be a finite non-negative number");
  }
  const fused = new Map<string, FusedCandidate>();
  for (const channel of channels) {
    const weight = options.channelWeights?.[channel.channel] ?? 1;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`channel weight for ${channel.channel} must be non-negative`);
    }
    const seen = new Set<string>();
    channel.candidates.forEach((candidate, zeroBasedRank) => {
      if (seen.has(candidate.cardId)) {
        return;
      }
      seen.add(candidate.cardId);
      const rank = zeroBasedRank + 1;
      const existing = fused.get(candidate.cardId) ?? {
        cardId: candidate.cardId,
        score: 0,
        bestRank: rank,
        channelRanks: {},
        channelScores: {}
      };
      existing.score += weight / (rrfK + rank);
      existing.bestRank = Math.min(existing.bestRank, rank);
      existing.channelRanks[channel.channel] = rank;
      existing.channelScores[channel.channel] = candidate.score;
      fused.set(candidate.cardId, existing);
    });
  }
  return [...fused.values()].sort(
    (left, right) =>
      right.score - left.score ||
      compareStable(left.cardId, right.cardId)
  );
}

export function collectRetainedReasons(
  channels: readonly RecallChannelResult[]
): RetainedReasons {
  const retained = new Set<RetainedReason>(["exact_name", "alias", "mention"]);
  const reasons = new Map<string, RetainedReason[]>();
  for (const channel of channels) {
    if (!retained.has(channel.channel as RetainedReason)) {
      continue;
    }
    const retainedReason = channel.channel as RetainedReason;
    for (const candidate of channel.candidates) {
      const existing = reasons.get(candidate.cardId) ?? [];
      if (!existing.includes(retainedReason)) {
        existing.push(retainedReason);
        existing.sort(compareStable);
      }
      reasons.set(candidate.cardId, existing);
    }
  }
  return reasons;
}
