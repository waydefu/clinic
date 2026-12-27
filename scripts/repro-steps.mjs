// THROWAWAY: one line per step, with the time it took.
import { readFileSync } from 'node:fs';
import process from 'node:process';

const steps = new Map();
for (const line of readFileSync(process.argv[2], 'utf8').trim().split('\n')) {
  const [name, ms] = line.split('\t');
  steps.set(name, [...(steps.get(name) ?? []), Number(ms)]);
}
for (const [name, times] of steps) {
  times.sort((a, b) => a - b);
  const at = (share) => times[Math.floor((times.length - 1) * share)];
  console.log(name, 'n', times.length, 'p50', at(0.5), 'p95', at(0.95), 'max', at(1));
}
