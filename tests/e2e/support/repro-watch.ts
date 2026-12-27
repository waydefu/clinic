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
ps -eo pid,ppid,stat,pcpu,time,wchan:22,comm --sort=-pcpu | head -14
pids=$(pgrep -f 'W(PE|ebKit)WebProcess' | head -12)
declare -A before
for p in $pids; do before[$p]=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null); done
sleep 2
for p in $pids; do
  after=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null) || continue
  used=$((after - before[$p]))
  echo "## web process $p state=$(awk '{print $3}' /proc/$p/stat) cpuTicksIn2s=$used wchan=$(cat /proc/$p/wchan 2>/dev/null)"
  for turn in 1 2 3; do
    echo "# stack $turn"
    sudo timeout 25 gdb -p $p -batch -ex 'set pagination off' -ex 'bt 60' 2>/dev/null | grep -E '^#' | cut -c1-260
    [ "$used" -lt 20 ] && break
    sleep 0.3
  done
done`;

/** Asks the page for a sign of life until told to stop; says so when none comes. */
export function watch(page: Page, name: string, onHang: () => void) {
  const began = Date.now();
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
        `=== HANG ${name} at +${Date.now() - began}ms url=${page.url()} last request ${last} ${new Date().toISOString()}\n${shell(PROCESSES)}\n=== END`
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
    mkdirSync(OUT, { recursive: true });
    appendFileSync(
      `${OUT}/watched.tsv`,
      `${name}\t${stuck ? 'HANG' : outcome}\t${Date.now() - began}\n`
    );
  };
}
