import type { TemplateBatchConcurrencyDefaults } from "@novel-extractor/config";

type AdaptiveConcurrencyDefaults = Pick<
  TemplateBatchConcurrencyDefaults,
  | "initialConcurrency"
  | "maxConcurrency"
  | "successfulWindowsPerIncrease"
  | "increaseStep"
>;

export interface AdaptiveConcurrencySnapshot {
  currentConcurrency: number;
  maxConcurrency: number;
  successfulWindowsSinceIncrease: number;
  growthFrozen: boolean;
}

export interface AdaptiveConcurrencyRamp {
  snapshot(): AdaptiveConcurrencySnapshot;
  recordSuccess(): boolean;
  freezeGrowth(): boolean;
}

export function createAdaptiveConcurrencyRamp(
  defaults: AdaptiveConcurrencyDefaults
): AdaptiveConcurrencyRamp {
  let currentConcurrency = defaults.initialConcurrency;
  let successfulWindowsSinceIncrease = 0;
  let growthFrozen = false;

  return {
    snapshot(): AdaptiveConcurrencySnapshot {
      return {
        currentConcurrency,
        maxConcurrency: defaults.maxConcurrency,
        successfulWindowsSinceIncrease,
        growthFrozen
      };
    },

    recordSuccess(): boolean {
      if (growthFrozen || currentConcurrency >= defaults.maxConcurrency) {
        return false;
      }

      successfulWindowsSinceIncrease += 1;
      if (successfulWindowsSinceIncrease < defaults.successfulWindowsPerIncrease) {
        return false;
      }

      successfulWindowsSinceIncrease = 0;
      const nextConcurrency = Math.min(
        defaults.maxConcurrency,
        currentConcurrency + defaults.increaseStep
      );
      if (nextConcurrency === currentConcurrency) {
        return false;
      }
      currentConcurrency = nextConcurrency;
      return true;
    },

    freezeGrowth(): boolean {
      if (growthFrozen) {
        return false;
      }
      growthFrozen = true;
      successfulWindowsSinceIncrease = 0;
      return true;
    }
  };
}
