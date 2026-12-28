import { ApiErrorResponseSchema } from '@beauessence/contracts';
import { DomainError, type DomainErrorCode } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { explainScheduleOrphans } from '../../schedule/schedule-orphan-error.js';
import { InMemoryDeniedAccessAuditSink } from '../authorization/denied-access-audit.port.js';
import {
  ConflictError,
  DomainReasonError,
  mapErrorToApiResponse,
  withSlotReason
} from './api-error.js';
import { ApiExceptionFilter } from './api-exception.filter.js';

type ConflictReason = NonNullable<
  ConstructorParameters<typeof ConflictError>[1]
>;

const CORRELATION = 'corr_req_0001';

const map = (error: unknown, staff = true) =>
  mapErrorToApiResponse(error, CORRELATION, { staff });

// 領域錯誤碼, 回應碼, 狀態, reason, 員工看到的訊息, 是否僅限員工
type Row = [DomainErrorCode, string, number, string, string, boolean];
const CASES: Row[] = [
  [
    'SLOT_UNAVAILABLE',
    'CONFLICT',
    409,
    'SLOT_TAKEN',
    '這個時段剛被預約走或已無法預約，請另選時段。',
    false
  ],
  [
    'DUPLICATE_ACTIVE_BOOKING',
    'CONFLICT',
    409,
    'ACTIVE_BOOKING_LIMIT',
    '這位患者已有 2 筆尚未完成的預約，請先完成或取消其中一筆。',
    true
  ],
  [
    'PATIENT_IDENTITY_AMBIGUOUS',
    'CONFLICT',
    409,
    'PATIENT_IDENTITY_AMBIGUOUS',
    '已有相同電話與生日的患者，但姓名不同，請確認姓名是否打錯。',
    true
  ],
  [
    'FOLLOW_UP_ALREADY_SCHEDULED',
    'CONFLICT',
    409,
    'FOLLOW_UP_ALREADY_SCHEDULED',
    '這位患者已有一筆未完成的回診預約。',
    true
  ],
  [
    'BOOKING_KIND_MISMATCH',
    'CONFLICT',
    409,
    'SLOT_KIND_MISMATCH',
    '這個時段與掛號別不符，請改選對應的時段。',
    false
  ],
  [
    'FOLLOW_UP_NOT_ENTITLED',
    'NOT_FOUND',
    404,
    'FOLLOW_UP_NOT_ENTITLED',
    '這位患者目前沒有回診資格（醫師尚未登錄需要回診）。',
    true
  ],
  [
    'SCHEDULE_ORPHANS_APPOINTMENTS',
    'CONFLICT',
    409,
    'SCHEDULE_ORPHANS_APPOINTMENTS',
    '有預約落在要關閉的時段，請先改期或取消。',
    false
  ],
  [
    'SCHEDULE_INTERVALS_OVERLAP',
    'VALIDATION_FAILED',
    400,
    'SCHEDULE_INTERVALS_OVERLAP',
    '營業時間裡有同一天的時段重疊，請調整後再發布。',
    false
  ]
];

const GENERIC: Record<string, string> = {
  VALIDATION_FAILED: '輸入內容不正確，請檢查後再試。',
  CONFLICT: '資料狀態已變更，請重新整理後再試。',
  NOT_FOUND: '找不到指定的資料。'
};

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('conflict reasons for signed-in staff', () => {
  it.each(CASES)(
    '%s explains itself with a stable reason',
    (code, apiCode, status, reason, message) => {
      const mapped = map(new DomainError(code, 'internal detail 王小明'));
      expect(mapped.status).toBe(status);
      expect(mapped.body.error).toMatchObject({
        code: apiCode,
        reason,
        message
      });
      expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
    }
  );

  it('says a slot that is past or under 2 hours away is too close, not taken', () => {
    const now = '2030-01-01T00:00:00.000Z';
    const refuse = () => {
      throw new DomainError('SLOT_UNAVAILABLE', 'x');
    };
    for (const startsAt of [
      '2030-01-01T01:59:00.000Z',
      '2029-12-31T00:00:00.000Z'
    ]) {
      const failure = caught(() => withSlotReason({ startsAt }, now, refuse));
      expect(failure).toBeInstanceOf(DomainReasonError);
      expect(map(failure, false).body.error).toMatchObject({
        reason: 'SLOT_TOO_SOON',
        message: '這個時段已過或距現在不足 2 小時，請另選時段。'
      });
    }
    const far = caught(() =>
      withSlotReason({ startsAt: '2030-01-01T02:00:00.000Z' }, now, refuse)
    );
    expect(far).toBeInstanceOf(DomainError);
    expect(far).not.toBeInstanceOf(DomainReasonError);
  });

  it('does not call a taken slot too soon for staff, but still flags a past one', () => {
    const now = '2030-01-01T00:00:00.000Z';
    const refuse = () => {
      throw new DomainError('SLOT_UNAVAILABLE', 'x');
    };
    const taken = caught(() =>
      withSlotReason(
        { startsAt: '2030-01-01T01:00:00.000Z' },
        now,
        refuse,
        'front_desk'
      )
    );
    expect(taken).not.toBeInstanceOf(DomainReasonError);
    expect(map(taken, false).body.error).toMatchObject({
      reason: 'SLOT_TAKEN'
    });
    const past = caught(() =>
      withSlotReason(
        { startsAt: '2029-12-31T23:00:00.000Z' },
        now,
        refuse,
        'manager'
      )
    );
    expect(past).toBeInstanceOf(DomainReasonError);
  });

  it('explains the follow-up intake refusal for staff', () => {
    const mapped = map(
      new DomainReasonError(
        'BOOKING_KIND_MISMATCH',
        'x',
        'FOLLOW_UP_NEEDS_PATIENT_LIST'
      )
    );
    expect(mapped.body.error).toMatchObject({
      code: 'CONFLICT',
      reason: 'FOLLOW_UP_NEEDS_PATIENT_LIST',
      message: '回診要從患者清單選取患者，不能直接填寫資料。'
    });
  });
});

describe('patient-revealing reasons stay hidden from everyone but staff', () => {
  const hidden = CASES.filter((row) => row[5]);

  it.each(hidden)(
    '%s keeps the generic response when the caller is not staff',
    (code, apiCode, status) => {
      for (const options of [undefined, {}, { staff: false }]) {
        const mapped = mapErrorToApiResponse(
          new DomainError(code, 'x'),
          CORRELATION,
          options
        );
        expect(mapped.status).toBe(status);
        expect(mapped.body.error.code).toBe(apiCode);
        expect(mapped.body.error.message).toBe(GENERIC[apiCode]);
        expect(mapped.body.error).not.toHaveProperty('reason');
      }
    }
  );

  it('keeps the follow-up-intake refusal generic for non-staff', () => {
    const mapped = mapErrorToApiResponse(
      new DomainReasonError(
        'BOOKING_KIND_MISMATCH',
        'x',
        'FOLLOW_UP_NEEDS_PATIENT_LIST'
      ),
      CORRELATION
    );
    expect(mapped.body.error.message).toBe(GENERIC['CONFLICT']);
    expect(mapped.body.error).not.toHaveProperty('reason');
  });

  it('keeps "no follow-up needed" identical to "no such record" for a patient', () => {
    const notEntitled = mapErrorToApiResponse(
      new DomainError('FOLLOW_UP_NOT_ENTITLED', 'x'),
      CORRELATION
    );
    const missing = mapErrorToApiResponse(
      new DomainError('APPOINTMENT_NOT_FOUND', 'x'),
      CORRELATION
    );
    expect(notEntitled.status).toBe(missing.status);
    expect(notEntitled.body).toEqual(missing.body);
  });

  async function sendThroughFilter(
    error: unknown,
    authentication?: { actorId: string; actorRole: string }
  ) {
    const captured = {
      statusCode: 0,
      body: undefined as unknown,
      header() {
        return captured;
      },
      status(code: number) {
        captured.statusCode = code;
        return captured;
      },
      send(body: unknown) {
        captured.body = body;
      }
    };
    await new ApiExceptionFilter(new InMemoryDeniedAccessAuditSink()).catch(
      error,
      {
        switchToHttp: () => ({
          getResponse: () => captured,
          getRequest: () => ({
            method: 'POST',
            routerPath: '/v1/bookings',
            ...(authentication === undefined ? {} : { authentication })
          })
        })
      } as never
    );
    return captured;
  }

  it.each(hidden)(
    '%s: the HTTP filter only explains it to manager, front desk and maintainer',
    async (code, _apiCode, status, reason, message) => {
      const error = new DomainError(code, 'x');
      for (const role of ['manager', 'front_desk', 'system_admin']) {
        const sent = await sendThroughFilter(error, {
          actorId: 'staff_1',
          actorRole: role
        });
        expect(sent.statusCode).toBe(status);
        expect(sent.body).toMatchObject({ error: { reason, message } });
      }
      for (const authentication of [
        undefined,
        { actorId: 'anonymous', actorRole: 'patient' },
        { actorId: 'patient_1', actorRole: 'patient' },
        { actorId: 'auditor_1', actorRole: 'auditor' }
      ]) {
        const sent = await sendThroughFilter(error, authentication);
        expect(sent.statusCode).toBe(status);
        const text = JSON.stringify(sent.body);
        expect(text).not.toContain('reason');
        expect(text).not.toContain(message);
      }
    }
  );
});

describe('schedule publication blocked by existing appointments', () => {
  const request = {
    draft: {
      timeZone: 'Asia/Taipei',
      weeklyAvailability: [],
      dateExceptions: [],
      blockedTimes: { initial: [], follow_up: [] }
    },
    slotGeneration: { startDate: '2030-01-01', dayCount: 21 },
    requestedAt: '2030-01-01T00:00:00.000Z'
  } as never;
  const refusal = new DomainError('SCHEDULE_ORPHANS_APPOINTMENTS', 'x');
  const appointment = (n: number, startsAt?: string) => ({
    id: `appointment_secret_${n}`,
    slotId: `slot_secret_${n}`,
    status: 'confirmed' as const,
    ...(startsAt === undefined ? {} : { startsAt })
  });

  it('says how many and when, without any id', () => {
    const explained = explainScheduleOrphans(
      refusal,
      request,
      [],
      [
        appointment(1, '2030-01-10T04:30:00.000Z'),
        appointment(2, '2030-01-03T02:00:00.000Z'),
        appointment(3, '2030-01-05T10:00:00.000Z')
      ]
    );
    const { body } = map(explained, true);
    expect(body.error.reason).toBe('SCHEDULE_ORPHANS_APPOINTMENTS');
    expect(body.error.message).toBe(
      '有 3 筆預約落在要關閉的時段（01/03 10:00、01/05 18:00、01/10 12:30），請先改期或取消。'
    );
    expect(JSON.stringify(body)).not.toMatch(/secret/);
    expect(ApiErrorResponseSchema.safeParse(body).success).toBe(true);
  });

  it('names the year of an appointment that is not this year', () => {
    const { body } = map(
      explainScheduleOrphans(
        refusal,
        request,
        [],
        [
          appointment(1, '2030-12-31T15:30:00.000Z'),
          // Already New Year's Day in Taipei.
          appointment(2, '2030-12-31T16:00:00.000Z')
        ]
      )
    );
    expect(body.error.message).toContain('（12/31 23:30、2031/01/01 00:00）');
  });

  it('caps the listed times and still fits the 240-character envelope', () => {
    const many = Array.from({ length: 40 }, (_, n) =>
      appointment(
        n,
        `2031-01-${String(10 + (n % 15)).padStart(2, '0')}T02:00:00.000Z`
      )
    );
    const { body } = map(explainScheduleOrphans(refusal, request, [], many));
    expect(body.error.message.startsWith('有 40 筆預約')).toBe(true);
    expect(body.error.message).toContain(' 等）');
    expect(ApiErrorResponseSchema.safeParse(body).success).toBe(true);
  });

  it('counts an appointment with no start time but lists nothing for it', () => {
    const { body } = map(
      explainScheduleOrphans(refusal, request, [], [appointment(1)])
    );
    expect(body.error.message).toBe(
      '有 1 筆預約落在要關閉的時段，請先改期或取消。'
    );
  });

  it('leaves every other error untouched', () => {
    const other = new DomainError('SCHEDULE_VERSION_CONFLICT', 'x');
    expect(explainScheduleOrphans(other, request, [], [])).toBe(other);
  });
});

describe('refusal reasons raised as a plain conflict', () => {
  const ROWS: Array<[ConflictReason, string]> = [
    ['PHONE_ACTIVE_BOOKING_LIMIT', '這支手機已有一筆尚未到診的預約。'],
    [
      'PATIENT_LEGAL_HOLD',
      '這位患者設有法律保全（也可能設在合併過的紀錄上），不能永久刪除，也不能確認身分。請先由診所負責人確認並解除法律保全。'
    ],
    [
      'PATIENT_NOT_ARCHIVED',
      '這位患者還沒有封存，不能復原或永久刪除。要永久刪除請先封存。'
    ],
    [
      'PATIENT_RETENTION_PERIOD_ACTIVE',
      '封存後的保留期還沒過，現在不能永久刪除。期滿後這位患者會出現在「待永久刪除清單」。'
    ],
    ['PATIENT_ALREADY_ARCHIVED', '這位患者已經封存了，不需要再封存一次。'],
    ['PATIENT_ARCHIVED', '這位客人已封存，請主管先復原。'],
    [
      'SYNTHETIC_PATIENT_ALREADY_BOOKED',
      '這位測試患者已經有一筆有效預約，同時只能有一筆。請先取消那一筆，或改選其他測試患者。'
    ],
    [
      'PATIENT_ACTIVE_RECORD_EXISTS',
      '這支電話和生日已經有一筆使用中的資料，不能復原這一筆。請到「待確認的新紀錄」確認身分；沒列出的話，請交給維護者。'
    ],
    [
      'PATIENT_MERGE_BOOKING_LIMIT',
      '兩筆資料合起來，尚未完成的預約會超過 2 筆。請先完成或取消其中一筆預約，再確認身分。回診指示先不要登錄，確認身分後再登錄。'
    ],
    [
      'PATIENT_MERGE_FOLLOW_UPS_CONFLICT',
      '兩筆資料都有回診紀錄，系統不能決定要留哪一筆。請交給維護者處理，不要重複送出。'
    ],
    [
      'PATIENT_MERGE_OTHER_ACTIVE_RECORD',
      '除了這兩筆，同一支電話和生日還有另一筆使用中的資料，現在不能確認身分。請交給維護者處理，不要重複送出。'
    ],
    [
      'PATIENT_RECORD_MERGED',
      '這一筆已經併入同一人的另一筆資料，不能單獨復原。請用「找患者」改選合併後的那一筆。'
    ],
    [
      'PATIENT_RECORD_UNREADABLE',
      '這位患者的資料有讀不懂或前後對不上的地方，系統不能自動處理。請交給維護者，不要重複送出。'
    ],
    [
      'IDENTITY_REVIEW_OLD_RECORD_EXISTS',
      '還有以前封存的資料沒刪除，不能選「舊資料已刪除」。確定是不同的人，請按「不是同一人」；其他情況請找主管處理。'
    ],
    [
      'IDENTITY_REVIEW_RECORD_LIMIT',
      '這位客人要核對的舊資料超過 50 筆，系統記不下，現在不能處理。請交給維護者，不要重複送出。'
    ],
    [
      'FOLLOW_UP_NEWER_VISIT',
      '這位患者的回診已經以較新的一次看診為準，這一次不用再登錄。要登錄或修改，請改用較新的那一次。'
    ]
  ];
  it.each(ROWS)('%s is explained to staff only', (reason, message) => {
    const error = new ConflictError(undefined, reason);
    const staff = map(error, true);
    expect(staff.status).toBe(409);
    expect(staff.body.error).toMatchObject({ reason, message });
    expect(ApiErrorResponseSchema.safeParse(staff.body).success).toBe(true);
    const other = map(error, false);
    expect(other.body.error.reason).toBeUndefined();
    expect(other.body.error.message).toBe(GENERIC['CONFLICT']);
  });
});

describe('an export that cannot be signed for', () => {
  const ROWS: Array<[ConflictReason, string]> = [
    [
      'TERMINATION_EXPORT_NOT_FOUND',
      '找不到這份匯出的紀錄，不能登記簽收。請重新選一份；清單裡沒有的話，請重新匯出一份，下載並交給對方後再登記。'
    ],
    [
      'TERMINATION_EXPORT_NOT_DOWNLOADED',
      '這份匯出還沒有下載過，不能登記簽收。請先下載並交給對方，再回來登記；已經不能下載的話，請重新匯出一份。'
    ],
    [
      'TERMINATION_EXPORT_REVOKED',
      '這份匯出已經撤銷，不能登記簽收。請重新匯出一份，下載並交給對方後再登記。'
    ],
    [
      'TERMINATION_EXPORT_PURGED',
      '這份匯出的檔案已經過了清除時間，不能登記簽收。請重新匯出一份，下載並交給對方後再登記。'
    ],
    [
      'TERMINATION_EXPORT_MISMATCH',
      '這份匯出和之前登記簽收的內容對不上，系統不能自動處理。請交給維護者，不要重複送出。'
    ],
    [
      'TERMINATION_EXPORT_ALREADY_SIGNED',
      '這份匯出已經登記簽收過了，不能再登記一次。如果是登記在另一案，這一案請重新匯出一份，下載並交給對方後再登記。'
    ]
  ];
  it.each(ROWS)('%s says what to do next, on a 409', (reason, message) => {
    const mapped = map(new ConflictError(undefined, reason));
    expect(mapped.status).toBe(409);
    expect(mapped.body.error).toMatchObject({
      code: 'CONFLICT',
      reason,
      message
    });
    expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
  });
});

describe('a termination case that takes no acknowledgement', () => {
  const ROWS: Array<[ConflictReason, string]> = [
    [
      'TERMINATION_CASE_CLOSED',
      '這一案已經送交結案審查或取消，不再收登記。請按「重新整理清單」，再打開這一案看目前的狀態。'
    ],
    [
      'TERMINATION_EXPORT_UNREADABLE',
      '這份匯出的紀錄讀不懂，不能登記簽收。請找維護者，不要重複送出。'
    ],
    [
      'TERMINATION_NOTICE_NOT_DUE',
      '通知期還沒滿，現在不能登記。請看畫面上的「通知期限」，期滿後再登記。'
    ],
    [
      'TERMINATION_RETURN_REQUIRED',
      '要先登記「資料返還」，才能登記這一項。請在「確認項目」改選「資料返還」，登記好再回來登記這一項。'
    ],
    [
      'TERMINATION_RECEIPT_EXISTS',
      '這一項已經登記過了，不能再登記，也不能更正。內容要改的話，請找維護者。'
    ]
  ];
  it.each(ROWS)('%s says what to do next, on a 409', (reason, message) => {
    const mapped = map(new ConflictError(undefined, reason));
    expect(mapped.status).toBe(409);
    expect(mapped.body.error).toMatchObject({
      code: 'CONFLICT',
      reason,
      message
    });
    expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
  });

  it('shows the sentence with the date when the caller made one', () => {
    const detail = '通知期還沒滿，2030年11月19日 12:00 起才能登記。';
    const mapped = map(
      new ConflictError(undefined, 'TERMINATION_NOTICE_NOT_DUE', detail)
    );
    expect(mapped.body.error).toMatchObject({
      reason: 'TERMINATION_NOTICE_NOT_DUE',
      message: detail
    });
  });
});

describe('a counter note changed by someone else', () => {
  it('is a 409 conflict that says the save was refused', () => {
    const mapped = map(
      new ConflictError(undefined, 'APPOINTMENT_NOTES_CHANGED')
    );
    expect(mapped.status).toBe(409);
    expect(mapped.body.error).toMatchObject({
      code: 'CONFLICT',
      reason: 'APPOINTMENT_NOTES_CHANGED',
      message: '備註剛被別人改過，這次的沒有存。請先看最新的備註再決定。'
    });
    expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
  });
});
