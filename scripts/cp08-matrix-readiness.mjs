import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PLAN_DIRECTORY = 'docs/plans';

const MATRIX_COUNTS = {
  P09: 14,
  BKG: 12,
  SEC: 14,
  OPS: 8,
  MILE: 3,
  USE: 4,
  EXP: 5,
  RET: 6,
  REC: 7,
  TERM: 5,
  DOC: 5,
  GATE: 5
};
const MATRIX_IDS = Object.entries(MATRIX_COUNTS).flatMap(([prefix, count]) =>
  Array.from(
    { length: count },
    (_, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`
  )
);
const MANUAL_IDS = [
  'MANUAL-AUTH-01',
  'MANUAL-COOP-DEPENDENCY',
  'MANUAL-REAUTH-CP03',
  'MANUAL-REAUTH-CP04',
  'MANUAL-REAUTH-CP05',
  'MANUAL-REAUTH-CP07',
  'MANUAL-HUMAN-AT'
];
const NOT_APPLICABLE = ['BKG-06'];
const OUT_OF_SCOPE = ['GATE-03', 'GATE-04', 'GATE-05'];
const DEFERRED = [
  'OPS-05',
  'MILE-03',
  'RET-04',
  'REC-03',
  'REC-04',
  'REC-05',
  'REC-06',
  'REC-07',
  'TERM-05'
];
// Dated allocation from the primary lists in the 2026-11-26 plan. A
// same-count cross-stage swap changes the evidence required for a row, so it
// must not be accepted without a deliberate plan update.
const STAGE_PRIMARY_IDS = [
  'P09-01 BKG-07 BKG-08 BKG-11 SEC-03 SEC-05 SEC-06 SEC-07 SEC-08 SEC-09 SEC-10 SEC-12 SEC-13 OPS-07 MILE-01 USE-01 USE-03 EXP-01 RET-01 RET-06 TERM-01 DOC-02 DOC-03',
  'P09-02 P09-03 P09-04 P09-05 P09-06 SEC-11 SEC-14 OPS-06 REC-01 REC-02',
  'P09-07 P09-08 P09-09 P09-10 P09-11 P09-12 P09-13 BKG-01 BKG-02 BKG-03 BKG-04 BKG-05 BKG-09 BKG-10 BKG-12 SEC-01 SEC-02 SEC-04 OPS-01 OPS-02 OPS-03 OPS-04 MILE-02 USE-02 EXP-02 EXP-03 EXP-04 RET-02 RET-03 RET-05 TERM-02 TERM-03 TERM-04',
  'USE-04 EXP-05 OPS-08 DOC-01 DOC-04 DOC-05 P09-14 GATE-01 GATE-02'
].map((stage) => stage.split(' '));
const ROW_ID = '([A-Z][A-Z0-9]*-[0-9]{2}|MANUAL-[A-Z0-9-]+)';
const limitation =
  'Source plan structure only. No individual test, artifact, release, cloud or human acceptance result is verified or changed.';

export function loadCp08Plan(root = ROOT) {
  const read = (file) => readFileSync(join(root, PLAN_DIRECTORY, file), 'utf8');
  return {
    matrix: read('2026-09-22-current-project-acceptance-matrix.md'),
    worksheet: read('2026-10-01-cp-08-regression-evidence-worksheet.md'),
    freezePlan: read('2026-11-26-freeze-cp08-cp10-readiness.md')
  };
}

function rows(text) {
  const linePrefix = new RegExp(`^\\|\\s*${ROW_ID}\\s*\\|`);
  return (typeof text === 'string' ? text : '')
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = line.match(linePrefix);
      if (!match) return [];
      return [
        {
          id: match[1],
          cells: line
            .slice(1)
            .replace(/\|\s*$/, '')
            .split(/(?<!\\)\|/)
            .map((cell) => cell.trim())
        }
      ];
    });
}

function checkExactly(actual, expected, label, issues) {
  const seen = new Set();
  for (const id of actual) {
    if (seen.has(id)) issues.push(`${label} has duplicate ${id}.`);
    seen.add(id);
    if (!expected.includes(id)) issues.push(`${label} has unexpected ${id}.`);
  }
  for (const id of expected)
    if (!seen.has(id)) issues.push(`${label} is missing ${id}.`);
}

function stages(text, issues) {
  const lines = (typeof text === 'string' ? text : '').split(/\r?\n/);
  const stageIds = [];
  for (let stage = 1; stage <= 4; stage++) {
    const prefix = `#### 階段 ${stage}：`;
    const headings = lines.flatMap((line, index) =>
      line.startsWith(prefix) ? [index] : []
    );
    if (headings.length !== 1) {
      issues.push(`Expected one heading for stage ${stage}.`);
      stageIds.push([]);
      continue;
    }
    const start = headings[0] + 1;
    const stageEnd = lines.findIndex(
      (line, index) => index >= start && /^#{1,4} /.test(line)
    );
    const section = lines.slice(start, stageEnd < 0 ? undefined : stageEnd);
    const listings = section.flatMap((line, index) =>
      line.startsWith('- **涵蓋 ID') ? [index] : []
    );
    if (listings.length !== 1) {
      issues.push(`Expected one primary ID listing for stage ${stage}.`);
      stageIds.push([]);
      continue;
    }
    // Only the primary allocation list counts. Other textual cross-references
    // in execution steps are deliberately not considered ownership.
    const list = [section[listings[0]]];
    for (let i = listings[0] + 1; i < section.length; i++) {
      if (!/^\s{2,}- /.test(section[i])) break;
      list.push(section[i]);
    }
    stageIds.push(
      [...list.join('\n').matchAll(new RegExp('`' + ROW_ID + '`', 'g'))].map(
        (match) => match[1]
      )
    );
  }
  return stageIds;
}

function rowStatus(row, manual, issues) {
  const expectedCells = manual ? 6 : 7;
  if (row.cells.length !== expectedCells) {
    issues.push(`Worksheet row ${row.id} has an unexpected number of columns.`);
    return undefined;
  }
  const raw = row.cells[expectedCells - 2];
  const status = raw.match(
    /^`?(NOT_RUN|PASS|FAIL|NOT_APPLICABLE|OUT_OF_SCOPE)`?(?:\s|（|\(|$)/
  )?.[1];
  if (status === undefined)
    issues.push(`Worksheet row ${row.id} has an unknown result.`);
  if (status === 'PASS' || status === 'FAIL') {
    const reference = row.cells[expectedCells - 1];
    if (
      reference === '' ||
      /^[-—–]+$/.test(reference) ||
      /^(?:NOT_RUN|N\/A|TBD|待填)$/i.test(reference)
    )
      issues.push(
        `Worksheet row ${row.id} has a result without an evidence reference.`
      );
  }
  return status;
}

/** Check the published plan's existing partition, not the result of executing it. */
export function reviewCp08Plan(input) {
  const issues = [];
  const matrixRows = rows(input?.matrix);
  const worksheetRows = rows(input?.worksheet);
  const acceptanceRows = worksheetRows.filter(
    ({ id }) => !id.startsWith('MANUAL-')
  );
  const manualRows = worksheetRows.filter(({ id }) => id.startsWith('MANUAL-'));
  checkExactly(
    matrixRows.map(({ id }) => id),
    MATRIX_IDS,
    'Authority matrix',
    issues
  );
  checkExactly(
    acceptanceRows.map(({ id }) => id),
    MATRIX_IDS,
    'Worksheet',
    issues
  );
  checkExactly(
    manualRows.map(({ id }) => id),
    MANUAL_IDS,
    'Manual worksheet',
    issues
  );

  const assignments = stages(input?.freezePlan, issues);
  const active = MATRIX_IDS.filter(
    (id) => ![...DEFERRED, ...NOT_APPLICABLE, ...OUT_OF_SCOPE].includes(id)
  );
  const assigned = assignments.flat().filter((id) => !id.startsWith('MANUAL-'));
  checkExactly(assigned, active, 'Stage primary allocations', issues);
  checkExactly(
    assignments.flat().filter((id) => id.startsWith('MANUAL-')),
    MANUAL_IDS,
    'Stage manual allocations',
    issues
  );
  for (const [index, ids] of assignments.entries()) {
    checkExactly(
      ids.filter((id) => !id.startsWith('MANUAL-')),
      STAGE_PRIMARY_IDS[index],
      `Stage ${index + 1} primary allocation`,
      issues
    );
    const expectedManual =
      index === 2
        ? MANUAL_IDS.filter((id) => id !== 'MANUAL-HUMAN-AT')
        : index === 3
          ? ['MANUAL-HUMAN-AT']
          : [];
    checkExactly(
      ids.filter((id) => id.startsWith('MANUAL-')),
      expectedManual,
      `Stage ${index + 1} manual allocation`,
      issues
    );
  }

  for (const row of acceptanceRows) {
    const status = rowStatus(row, false, issues);
    if (NOT_APPLICABLE.includes(row.id)) {
      if (status !== 'NOT_APPLICABLE')
        issues.push(`${row.id} must remain NOT_APPLICABLE.`);
    } else if (OUT_OF_SCOPE.includes(row.id)) {
      if (status !== 'OUT_OF_SCOPE')
        issues.push(`${row.id} must remain OUT_OF_SCOPE.`);
    } else if (DEFERRED.includes(row.id)) {
      if (status !== 'NOT_RUN')
        issues.push(`${row.id} must remain NOT_RUN in this RC plan.`);
    } else if (!['NOT_RUN', 'PASS', 'FAIL'].includes(status)) {
      issues.push(`${row.id} must have an applicable result type.`);
    }
  }
  for (const row of manualRows)
    if (!['NOT_RUN', 'PASS', 'FAIL'].includes(rowStatus(row, true, issues)))
      issues.push(`${row.id} must have an applicable manual result type.`);

  return {
    verdict: issues.length > 0 ? 'NOT_READY' : 'MATRIX_STRUCTURE_CONSISTENT',
    issues,
    counts: {
      matrix: acceptanceRows.length,
      manual: manualRows.length,
      stage1: assignments[0].filter((id) => !id.startsWith('MANUAL-')).length,
      stage2: assignments[1].filter((id) => !id.startsWith('MANUAL-')).length,
      stage3: assignments[2].filter((id) => !id.startsWith('MANUAL-')).length,
      stage4: assignments[3].filter((id) => !id.startsWith('MANUAL-')).length,
      deferred: DEFERRED.length,
      notApplicable: NOT_APPLICABLE.length,
      outOfScope: OUT_OF_SCOPE.length
    },
    limitation
  };
}

function main() {
  if (process.argv.length !== 2) {
    console.log('Usage: node scripts/cp08-matrix-readiness.mjs');
    console.log(limitation);
    if (process.argv[2] !== '--help') process.exitCode = 2;
    return;
  }
  try {
    const report = reviewCp08Plan(loadCp08Plan());
    console.log(JSON.stringify(report, null, 2));
    if (report.verdict !== 'MATRIX_STRUCTURE_CONSISTENT') process.exitCode = 1;
  } catch {
    console.error('Cannot read the local CP-08 plan documents.');
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
