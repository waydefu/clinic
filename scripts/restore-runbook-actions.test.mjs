import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  AuditActionSchema,
  BusinessMilestoneIdSchema,
  BusinessTerminationOperationLogRecordSchema
} from '@beauessence/contracts';
import { CALENDAR_INBOUND_AUDIT_ACTIONS } from '@beauessence/domain';

// Everything that can happen after a restore point must have a row in
// docs/runbooks/backup-and-restore.md §4.5.1: how to find it, redo it, check it
// and who decides when it can not be redone, or why nothing needs doing. The
// codes come from the source, so a new one turns this red until it has a row.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUNBOOK = 'docs/runbooks/backup-and-restore.md';
const REGISTRY = 'scripts/population-checks/collection-registry.json';
const read = (path) => readFileSync(`${ROOT}${path}`, 'utf8');

/** Files that write a log entry with a code, and the log they write it to. */
const LOG_WRITERS = {
  'apps/api/src/firestore/business-delivery-retention.repository.ts':
    'bd_retention_log',
  'apps/api/src/firestore/business-delivery-export.repository.ts':
    'bd_export_log',
  'apps/api/src/firestore/business-delivery-termination.repository.ts':
    'bd_termination_log',
  'apps/api/src/firestore/business-delivery.repository.ts':
    'bd_milestone_acknowledgement_log',
  'apps/api/src/auth/step-up/staff-step-up.service.ts': 'staff_step_up_audit',
  'scripts/staff-step-up-admin.mjs': 'staff_step_up_audit',
  'apps/api/src/firestore/clinic-calendar-review.repository.ts':
    'calendar_pilot_audit_events',
  'apps/api/src/firestore/booking/calendar-takeover.ts':
    'calendar_pilot_audit_events',
  'apps/api/src/firestore/calendar-pilot/correct-candidate.ts':
    'calendar_pilot_audit_events',
  'apps/api/src/firestore/calendar-pilot/review-candidate.ts':
    'calendar_pilot_audit_events',
  'apps/api/src/firestore/calendar-pilot/sources.ts':
    'calendar_pilot_audit_events',
  'apps/api/src/firestore/calendar-pilot/synthetic-appointments.ts':
    'calendar_pilot_audit_events',
  'apps/worker/src/calendar-sync/calendar-pilot-runtime.ts':
    'calendar_pilot_audit_events',
  'apps/worker/src/calendar-sync/firestore-calendar-sync.repository.ts':
    'calendar_pilot_audit_events',
  'scripts/activate-cal-pilot.mjs': 'calendar_pilot_audit_events',
  'scripts/c1-calendar-sync-bootstrap.mjs': 'calendar_pilot_audit_events',
  'scripts/c1-supersede-stale-cal-pilot-candidates.mjs':
    'calendar_pilot_audit_events',
  'scripts/disable-cal-pilot.mjs': 'calendar_pilot_audit_events',
  'scripts/extend-cal-pilot.mjs': 'calendar_pilot_audit_events',
  'scripts/migrate-cal-pilot-legacy-candidates.mjs':
    'calendar_pilot_audit_events'
};
/** An `action` that is not a log code, or whose codes are listed elsewhere. */
const NOT_A_CODE = {
  'apps/api/src/firestore/calendar-delivery.repository.ts':
    'a Map in memory, not a document',
  'apps/api/src/firestore/denied-access-audit.repository.ts':
    'the action that was refused; nothing changed'
};
/** Logs whose entries carry no code: the collection itself has the row. */
const LOGS_WITHOUT_CODES = [
  'authorization_denial_events',
  'bd_usage_events',
  'calendar_event_takeover_events'
];
const CALLEES =
  /^(?:create|set|add|writeLog|writeOperationLog|appendLog|audit)$/u;

/** Codes that must turn up; if one does not, the reading below is broken. */
const KNOWN = {
  audit_events: ['appointment_confirmed', 'schedule_published'],
  bd_retention_log: [
    'archive',
    'restore',
    'legal_hold',
    'confirm_identity',
    'permanent_delete',
    'patient_search'
  ],
  bd_export_log: ['created', 'downloaded', 'revoked'],
  bd_termination_log: [
    'created',
    'acknowledged',
    'close_review_requested',
    'cancelled'
  ],
  bd_milestone_acknowledgement_log: [
    'formal_launch',
    'final_payment',
    'launch_date_corrected'
  ],
  staff_step_up_audit: [
    'enrolled',
    'verified',
    'locked',
    'reset',
    'permit_created',
    'sessions_ended'
  ],
  calendar_pilot_audit_events: [
    'calendar_candidate_accept',
    'calendar_candidate_corrected',
    'calendar_source_activated',
    'synthetic_appointment_cancel',
    'calendar_pilot_disabled',
    'c1_calendar_sync_bootstrapped',
    'c1_calendar_sync_renewed',
    'calendar_reconciliation_conflict',
    'calendar_projection_restored'
  ]
};

const walk = (node, visit) =>
  ts.forEachChild(node, (child) => {
    visit(child);
    walk(child, visit);
  });

function createProgram() {
  const sources = new Map(
    [
      ...globSync('{apps/api,apps/worker,packages/*}/src/**/*.ts', {
        cwd: ROOT
      }),
      ...globSync('scripts/*.mjs', { cwd: ROOT })
    ]
      .map((path) => path.replaceAll('\\', '/'))
      .filter((path) => !/\.(?:test|spec)\./u.test(path))
      .map((path) => [`/${path}`, read(path)])
  );
  // Only what keeps `Object.freeze({ … })` readable without the real library.
  sources.set(
    '/lib.d.ts',
    'declare const Object: { freeze<const T>(value: T): T };'
  );
  const program = ts.createProgram({
    rootNames: [...sources.keys()],
    options: {
      noLib: true,
      strict: true,
      types: [],
      allowJs: true,
      checkJs: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: {
        '@beauessence/domain': ['/packages/domain/src/index.ts'],
        '@beauessence/contracts': ['/packages/contracts/src/index.ts']
      }
    },
    host: {
      fileExists: (path) => sources.has(path),
      readFile: (path) => sources.get(path),
      getSourceFile: (path, target) =>
        sources.has(path)
          ? ts.createSourceFile(path, sources.get(path), target, true)
          : undefined,
      getDefaultLibFileName: () => '/lib.d.ts',
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (path) => path,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      writeFile: () => undefined
    }
  });
  return { program, paths: [...sources.keys()].map((path) => path.slice(1)) };
}

const calleeName = ({ expression }) =>
  ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : ts.isIdentifier(expression)
      ? expression.text
      : undefined;

/** Every text this can be; `undefined` when one of them can not be told. */
function textsOf(node, checker, file) {
  if (ts.isTemplateExpression(node)) {
    let texts = [node.head.text];
    for (const span of node.templateSpans) {
      const values = textsOf(span.expression, checker, file);
      if (values === undefined) return undefined;
      texts = texts.flatMap((text) =>
        values.map((value) => text + value + span.literal.text)
      );
    }
    return texts;
  }
  if (ts.isConditionalExpression(node)) {
    const parts = [node.whenTrue, node.whenFalse].map((part) =>
      textsOf(part, checker, file)
    );
    return parts.includes(undefined) ? undefined : parts.flat();
  }
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
  const type =
    symbol !== undefined && ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getTypeOfSymbolAtLocation(symbol, node)
      : checker.getTypeAtLocation(node);
  const parts = type.isUnion() ? type.types : [type];
  if (parts.every((part) => part.isStringLiteral()))
    return parts.map((part) => part.value);
  // A plain `string` parameter: whatever this file passes in.
  const parameter = symbol?.valueDeclaration;
  if (parameter === undefined || !ts.isParameter(parameter)) return undefined;
  const name = parameter.parent.name?.getText();
  const index = parameter.parent.parameters.indexOf(parameter);
  const passed = [];
  walk(file, (call) => {
    if (ts.isCallExpression(call) && calleeName(call) === name)
      passed.push(
        call.arguments[index] === undefined
          ? undefined
          : textsOf(call.arguments[index], checker, file)
      );
  });
  return passed.length === 0 || passed.includes(undefined)
    ? undefined
    : passed.flat();
}

/** Every code written into a log anywhere in the apps, packages and scripts. */
function writtenCodes() {
  const { program, paths } = createProgram();
  const checker = program.getTypeChecker();
  const found = [];
  for (const path of paths) {
    const file = program.getSourceFile(`/${path}`);
    walk(file, (node) => {
      if (!ts.isObjectLiteralExpression(node)) return;
      const { parent } = node;
      const isWrite =
        (ts.isCallExpression(parent) &&
          CALLEES.test(calleeName(parent) ?? '')) ||
        // `{ audit: { action: … } }`, written by whoever gets the plan.
        (ts.isPropertyAssignment(parent) && parent.name.getText() === 'audit');
      if (!isWrite) return;
      for (const property of node.properties) {
        if (!['action', 'event'].includes(property.name?.getText())) continue;
        const value = ts.isPropertyAssignment(property)
          ? property.initializer
          : property.name;
        const { line } = file.getLineAndCharacterOfPosition(property.pos);
        found.push({
          path,
          at: `${path}:${line + 1} ${value.getText()}`,
          codes: textsOf(value, checker, file)
        });
      }
    });
  }
  return found;
}

const written = writtenCodes().filter(
  ({ path }) => !Object.hasOwn(NOT_A_CODE, path)
);

/** Which log has which codes: from the types where there is one. */
function codesByLog() {
  const logs = new Map([
    ['audit_events', new Set(AuditActionSchema.options)],
    [
      'bd_milestone_acknowledgement_log',
      new Set(BusinessMilestoneIdSchema.options)
    ],
    [
      'bd_termination_log',
      new Set(BusinessTerminationOperationLogRecordSchema.shape.action.options)
    ],
    [
      'calendar_pilot_audit_events',
      new Set(Object.values(CALENDAR_INBOUND_AUDIT_ACTIONS))
    ]
  ]);
  for (const { path, codes } of written) {
    const log = LOG_WRITERS[path];
    if (log === undefined) continue;
    if (!logs.has(log)) logs.set(log, new Set());
    for (const code of codes ?? []) logs.get(log).add(code);
  }
  return logs;
}
const logs = codesByLog();

const section = read(RUNBOOK).split('\n#### 4.5.1 ')[1].split('\n### 4.6 ')[0];
/** The tables of §4.5.1 as rows of cells, with the headings of their table. */
const rows = (() => {
  const found = [];
  let head;
  for (const line of section.split('\n').map((text) => text.trim())) {
    if (!line.startsWith('|')) {
      head = undefined;
      continue;
    }
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (head === undefined) head = cells;
    else if (!cells.every((cell) => /^:?-+:?$/u.test(cell)))
      found.push({ head, cells, text: line });
  }
  return found;
})();
const REDO = [
  '動作',
  '怎麼找',
  '怎麼補',
  '補完怎麼驗',
  '補不回，由誰決定'
].join();
const NOTHING_TO_DO = ['紀錄', '為什麼不用做'].join();
const answers = rows.filter(({ head }) =>
  [REDO, NOTHING_TO_DO].includes(head.join())
);
const names = (text) =>
  [...text.matchAll(/`([^`]+)`/gu)].map(([, name]) => name);

describe('§4.5.1 of the restore runbook', () => {
  it('knows every log and every code the source writes', () => {
    const unreadable = written.filter(({ codes }) => codes === undefined);
    expect(
      unreadable
        // The type of the port is `string`; the codes are the domain's own list.
        .filter(
          ({ path }) =>
            path !==
            'apps/api/src/firestore/clinic-calendar-review.repository.ts'
        )
        .map(({ at }) => at),
      '看不出會寫哪些代碼；請把型別寫成那幾個字串。'
    ).toEqual([]);

    const strangers = written.filter(
      ({ path, codes }) =>
        LOG_WRITERS[path] === undefined &&
        !(codes ?? []).every((code) => logs.get('audit_events').has(code))
    );
    expect(
      strangers.map(({ at }) => at),
      '新的寫入位置：請在 LOG_WRITERS 寫明它寫進哪個紀錄。'
    ).toEqual([]);
    expect(
      Object.keys(LOG_WRITERS).filter(
        (path) => !written.some((write) => write.path === path)
      ),
      '這些檔案抓不到任何代碼；檔案搬家了，或抓法壞了。'
    ).toEqual([]);

    for (const [log, codes] of Object.entries(KNOWN))
      expect([...(logs.get(log) ?? [])], log).toEqual(
        expect.arrayContaining(codes)
      );
    const looksLikeLog = Object.keys(JSON.parse(read(REGISTRY))).filter(
      (name) => /(?:_log|_audit|_events)$/u.test(name)
    );
    expect(
      looksLikeLog.filter(
        (name) => !logs.has(name) && !LOGS_WITHOUT_CODES.includes(name)
      ),
      '新的紀錄集合：請寫明它有哪些代碼。'
    ).toEqual([]);
  });

  it('answers for every code: how to redo it, or why not', () => {
    const missing = [...logs].flatMap(([log, codes]) =>
      [...codes]
        .filter(
          (code) =>
            !answers.some(({ text }) => {
              const inRow = names(text);
              return inRow.includes(log) && inRow.includes(code);
            })
        )
        .map((code) => `${log} ${code}`)
    );
    expect(
      missing,
      `${RUNBOOK} §4.5.1 沒有這幾種動作；請寫怎麼找、怎麼補、補完怎麼驗、補不回由誰決定，或為什麼不用做。`
    ).toEqual([]);
  });

  it('answers for every collection of the database', () => {
    const named = new Set(answers.flatMap(({ text }) => names(text)));
    expect(
      Object.keys(JSON.parse(read(REGISTRY))).filter(
        (name) => !named.has(name)
      ),
      `${RUNBOOK} §4.5.1 沒有這幾個集合；還原後會不會倒回去、要不要做，請寫一列。`
    ).toEqual([]);
  });

  it('leaves no cell empty', () => {
    expect(answers.map(({ head }) => head.join())).toEqual(
      expect.arrayContaining([REDO, NOTHING_TO_DO])
    );
    expect(
      answers
        .filter(
          ({ head, cells }) =>
            cells.length !== head.length || cells.some((cell) => cell === '')
        )
        .map(({ text }) => text)
    ).toEqual([]);
  });
});
