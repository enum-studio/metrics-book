import { expect } from "vitest";

// CPU time excludes time another process runs. Taking the best of five drops
// GC interruptions while comparing growth, rather than a machine speed limit.
export function expectLinearCost(
  small: () => unknown,
  large: () => unknown,
  scale: number,
) {
  small();
  large();
  let repetitions = 1;
  const cost = (work: () => unknown) => {
    const started = process.cpuUsage();
    for (let repetition = 0; repetition < repetitions; repetition++) work();
    const used = process.cpuUsage(started);
    return used.user + used.system;
  };
  while (cost(small) < 10_000) repetitions *= 2;
  const smallCosts: number[] = [];
  const largeCosts: number[] = [];
  for (let sample = 0; sample < 5; sample++) {
    smallCosts.push(cost(small));
    largeCosts.push(cost(large));
  }
  expect(
    Math.min(...largeCosts) / Math.max(1, Math.min(...smallCosts)),
  ).toBeLessThan(2 * scale);
}

export async function bestAsyncCpuCost(work: () => Promise<unknown>) {
  await work();
  const costs: number[] = [];
  for (let sample = 0; sample < 5; sample++) {
    const started = process.cpuUsage();
    await work();
    const used = process.cpuUsage(started);
    costs.push(used.user + used.system);
  }
  return Math.min(...costs);
}
