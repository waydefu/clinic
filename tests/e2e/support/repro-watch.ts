// THROWAWAY (W-20261227-slot-style-hang): notice a tab that stops answering and
// write down what its process is doing. Not for main.
import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';

import type { Page } from '@playwright/test';

const OUT = 'test-results-repro/out';
export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
const shell = (command: string) => {
  try {
    return execSync(command, {
      encoding: 'utf8',
      shell: '/bin/bash',
      timeout: 90_000,
      maxBuffer: 1 << 26
    }).slice(0, 60_000);
  } catch (error) {
    return String(error).slice(0, 400);
  }
};
const PROCESSES = `
ps -eo pid,ppid,stat,pcpu,time,wchan:22,comm --sort=-pcpu | head -9
ps -eo pid,wchan:22,comm | awk '$2=="anon_pipe_write" && $3=="WPEWebProcess"{print "DUMPING " $1}'`;

/** The steps the running test has begun, so that a stop says where it was. */
export const steps: [string, number][] = [];

/** Asks the page for a sign of life until told to stop; says so when none comes. */
export function watch(page: Page, name: string, onHang: () => void) {
  const began = Date.now();
  steps.length = 0;
  let over = false;
  let stop = () => {};
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  let last = 'nothing yet';
  page.on('requestfinished', (request) => {
    last = `${new URL(request.url()).pathname} at +${Date.now() - began}ms`;
  });
  const hung = (async () => {
    while (!over) {
      await Promise.race([sleep(2_000), stopped]);
      if (over) return false;
      const answer = await Promise.race([
        page.evaluate(() => document.readyState).catch(() => 'gone'),
        sleep(12_000).then(() => undefined)
      ]);
      if (answer !== undefined || over) continue;
      console.log(
        `=== HANG ${process.env['REPRO_NAME']} ${name} at +${Date.now() - began}ms url=${page.url()} last request ${last} in step ${steps.at(-1)?.[0]} ${new Date().toISOString()}\n${shell(PROCESSES)}\n=== END`
      );
      onHang();
      return true;
    }
    return false;
  })();
  return async (outcome: string) => {
    over = true;
    stop();
    // A hang takes a while to write down; an answer comes at once.
    const stuck = await Promise.race([hung, sleep(100_000).then(() => true)]);
    if (outcome !== 'passed' && outcome !== 'interrupted')
      console.log(
        `=== NOT PASSED ${process.env['REPRO_NAME']} ${outcome} after ${Date.now() - began}ms, steps ${steps.map(([step, at]) => `${step}@${at - began}`).join(' ')}`
      );
    mkdirSync(OUT, { recursive: true });
    appendFileSync(
      `${OUT}/watched.tsv`,
      `${name}\t${stuck ? 'HANG' : outcome}\t${Date.now() - began}\n`
    );
  };
}
