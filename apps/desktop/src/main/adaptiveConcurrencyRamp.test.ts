import { describe, expect, it } from "vitest";
import { createAdaptiveConcurrencyRamp } from "./adaptiveConcurrencyRamp";

describe("adaptive concurrency ramp", () => {
  it("starts at the configured concurrency and grows after enough successful windows", () => {
    const ramp = createAdaptiveConcurrencyRamp({
      initialConcurrency: 5,
      maxConcurrency: 20,
      successfulWindowsPerIncrease: 20,
      increaseStep: 1
    });

    for (let index = 0; index < 19; index += 1) {
      expect(ramp.recordSuccess()).toBe(false);
    }
    expect(ramp.snapshot().currentConcurrency).toBe(5);

    expect(ramp.recordSuccess()).toBe(true);
    expect(ramp.snapshot()).toMatchObject({
      currentConcurrency: 6,
      successfulWindowsSinceIncrease: 0,
      growthFrozen: false
    });
  });

  it("freezes future growth at the concurrency reached when a rate limit occurs", () => {
    const ramp = createAdaptiveConcurrencyRamp({
      initialConcurrency: 5,
      maxConcurrency: 20,
      successfulWindowsPerIncrease: 1,
      increaseStep: 1
    });

    expect(ramp.recordSuccess()).toBe(true);
    expect(ramp.snapshot().currentConcurrency).toBe(6);
    expect(ramp.freezeGrowth()).toBe(true);
    expect(ramp.freezeGrowth()).toBe(false);

    for (let index = 0; index < 100; index += 1) {
      expect(ramp.recordSuccess()).toBe(false);
    }
    expect(ramp.snapshot()).toMatchObject({
      currentConcurrency: 6,
      successfulWindowsSinceIncrease: 0,
      growthFrozen: true
    });
  });
});
