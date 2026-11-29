import { describe, expect, it } from 'vitest';
import { loadCp08Plan, reviewCp08Plan } from './cp08-matrix-readiness.mjs';

describe('CP-08 worksheet and RC plan partition', () => {
  const source = () => loadCp08Plan();

  it('reviews the actual 88 IDs, 7 manual supplements, and exact stage ownership', () => {
    expect(reviewCp08Plan(source())).toMatchObject({
      verdict: 'MATRIX_STRUCTURE_CONSISTENT',
      issues: [],
      counts: {
        matrix: 88,
        manual: 7,
        stage1: 23,
        stage2: 10,
        stage3: 33,
        stage4: 9,
        deferred: 9,
        notApplicable: 1,
        outOfScope: 3
      }
    });
  });

  it('detects a missing worksheet row', () => {
    const plan = source();
    plan.worksheet = plan.worksheet.replace(/^\| BKG-01 \|.*$/m, '');
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('detects a duplicate in the authority matrix', () => {
    const plan = source();
    const line = plan.matrix.match(/^\| BKG-01 \|.*$/m)[0];
    plan.matrix += '\n' + line;
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('detects an ID lost or repeated in the plan even with identical counts', () => {
    const plan = source();
    plan.freezePlan = plan.freezePlan.replace(
      '`BKG-07`、`BKG-08`、`BKG-11`',
      '`BKG-07`、`BKG-08`、`BKG-08`'
    );
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('does not let a missing manual check be compensated by a duplicate', () => {
    const plan = source();
    plan.freezePlan = plan.freezePlan.replace(
      '（含 `MANUAL-AUTH-01`、`MANUAL-COOP-DEPENDENCY`）',
      '（含 `MANUAL-AUTH-01`、`MANUAL-AUTH-01`）'
    );
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('rejects a same-count allocation swap between stages', () => {
    const plan = source();
    plan.freezePlan = plan.freezePlan
      .replace('部署／來源基線（1）：`P09-01`', '部署／來源基線（1）：`P09-02`')
      .replace(
        'C1 基礎設施與部署讀回（5）：`P09-02`',
        'C1 基礎設施與部署讀回（5）：`P09-01`'
      );
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('rejects an unknown row rather than quietly ignoring it', () => {
    const plan = source();
    plan.worksheet +=
      '\n| NEW-01 | unknown | unknown | unknown | unknown | NOT_RUN | — |';
    expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
  });

  it('fails closed on missing input', () => {
    expect(reviewCp08Plan(null).verdict).toBe('NOT_READY');
  });

  it.each(['OPS-05', 'BKG-06', 'GATE-03', 'SEC-01'])(
    'does not accept a fabricated or out-of-scope PASS row: %s',
    (id) => {
      const plan = source();
      plan.worksheet = plan.worksheet
        .split('\n')
        .map((line) => {
          if (!line.startsWith(`| ${id} |`)) return line;
          const cells = line.split('|');
          cells[cells.length - 3] = ' `PASS` ';
          cells[cells.length - 2] = ' — ';
          return cells.join('|');
        })
        .join('\n');
      expect(reviewCp08Plan(plan).verdict).toBe('NOT_READY');
    }
  );
});
