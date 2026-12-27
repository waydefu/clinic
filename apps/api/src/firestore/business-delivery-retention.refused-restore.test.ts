import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { ApiErrorResponseSchema } from '@beauessence/contracts';
import { describe, expect, it } from 'vitest';

import {
  MemoryFirestore,
  type MemoryCollections,
  type MemoryDocument
} from '../../../../tests/helpers/memory-firestore.js';
import {
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../patients/patient-directory.js';
import { mapErrorToApiResponse } from '../platform/errors/api-error.js';
import { COLLECTIONS } from './booking/collections.js';
import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// 復原封存、確認身分被拒時，重新整理也不會好的情況要說出真正原因與下一步
// （OWNER-ANSWERS-2026-12-27）。HTTP 狀態照舊是 409，回應不帶姓名、電話或編號。
const NOW = '2030-10-20T00:00:00.000Z';
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const OLD = 'patient_refused_old';
const NEW = 'patient_refused_new';
const THIRD = 'patient_refused_third';
const NAME = '合成患者甲';
const PHONE = '0900000701';
const BIRTH = '--05-20';
const LOOKUP = opaqueLookupIdentity(PHONE, BIRTH);
const STALE = '資料狀態已變更，請重新整理後再試。';

const contact = { name: NAME, phoneDigits: PHONE, birthMonthDay: BIRTH };
const archived = {
  ...contact,
  archivedAt: '2030-10-01T00:00:00.000Z',
  restorableUntil: '2030-10-31T00:00:00.000Z'
};

/** 封存的舊紀錄，加上待確認的新紀錄；change 改出要測的情況。 */
function store(change: (data: MemoryCollections) => void = () => {}) {
  const collections: MemoryCollections = {
    [PATIENT_COLLECTIONS.patients]: {
      [OLD]: { ...archived },
      [NEW]: {
        ...contact,
        identityReviewRequired: true,
        pendingArchivedPatientIds: [OLD]
      }
    },
    [PATIENT_COLLECTIONS.lookupIndex]: {
      [LOOKUP]: { patientIds: [OLD, NEW] }
    }
  };
  change(collections);
  return new MemoryFirestore(collections);
}
const patient = (data: MemoryCollections, id: string): MemoryDocument =>
  data[PATIENT_COLLECTIONS.patients]?.[id] ?? {};
/** 只剩封存的那一筆：這時可以直接復原。 */
const aloneInStore = (data: MemoryCollections) => {
  delete data[PATIENT_COLLECTIONS.patients]?.[NEW];
};

const base = {
  idempotencyKey: 'refused-restore-key-01',
  patientId: OLD,
  actorRef: 'a'.repeat(64),
  now: NOW,
  scope: 'internal_synthetic' as const,
  policy: POLICY
};
const restore = (db: MemoryFirestore, patientId = OLD) =>
  new FirestoreBusinessRetentionRepository(db.asFirestore()).restore({
    ...base,
    patientId
  });
const confirm = (db: MemoryFirestore) =>
  new FirestoreBusinessRetentionRepository(
    db.asFirestore()
  ).confirmArchivedIdentity({
    ...base,
    provisionalPatientId: NEW,
    reasonCode: 'duplicate_record'
  });

/** 員工收到的回應；同時確認沒有寫入任何東西，也沒有帶出別人的資料。 */
async function refusal(
  db: MemoryFirestore,
  run: (db: MemoryFirestore) => Promise<unknown>
) {
  const before = structuredClone(db.collections);
  const error: unknown = await run(db).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  expect(error).toBeDefined();
  expect(db.collections).toEqual(before);
  const { status, body } = mapErrorToApiResponse(error, 'corr_refused_1', {
    staff: true
  });
  expect(status).toBe(409);
  expect(body.error.code).toBe('CONFLICT');
  expect(ApiErrorResponseSchema.safeParse(body).success).toBe(true);
  for (const secret of [NAME, PHONE, OLD, NEW, THIRD])
    expect(JSON.stringify(body)).not.toContain(secret);
  return { reason: body.error.reason, message: body.error.message };
}

const guard = (...activeAppointmentIds: string[]) => ({
  activeAppointmentIds,
  updatedAt: NOW
});
const follow = (id: string, change: MemoryDocument = {}) => ({
  [id]: {
    appointmentId: id,
    patientId: OLD,
    decision: 'required',
    dueAt: null,
    ...change
  }
});

describe('restore of an archived patient', () => {
  it('works when nothing stands in the way', async () => {
    const db = store(aloneInStore);
    await expect(restore(db)).resolves.toEqual({
      patientId: OLD,
      state: 'active'
    });
    expect(db.read(`patients/${OLD}`)).not.toHaveProperty('archivedAt');
  });

  it('PATIENT_ACTIVE_RECORD_EXISTS: another record of the person is in use', async () => {
    const { reason, message } = await refusal(store(), restore);
    expect(reason).toBe('PATIENT_ACTIVE_RECORD_EXISTS');
    expect(message).toContain('已經有一筆使用中的資料');
    expect(message).toContain('請到「待確認的新紀錄」確認身分');
  });

  it('PATIENT_RECORD_MERGED: the record already went into another one', async () => {
    const db = store((data) => {
      Object.assign(patient(data, OLD), {
        retiredIntoPatientId: THIRD,
        // 有沒有法律保全都一樣：解除保全也不能單獨復原。
        legalHold: true
      });
    });
    const { reason, message } = await refusal(db, restore);
    expect(reason).toBe('PATIENT_RECORD_MERGED');
    expect(message).toContain('改選合併後的那一筆');
  });

  it.each<[string, (data: MemoryCollections) => void]>([
    [
      'a follow-up decision nobody can read',
      (data) => {
        data[COLLECTIONS.followUps] = follow('visit_1', { decision: 'maybe' });
      }
    ],
    [
      'a follow-up that names another appointment',
      (data) => {
        data[COLLECTIONS.followUps] = follow('visit_1', {
          appointmentId: 'visit_2'
        });
      }
    ],
    [
      'a follow-up of an appointment that belongs to someone else',
      (data) => {
        data[COLLECTIONS.followUps] = follow('visit_1');
        data[COLLECTIONS.appointments] = {
          visit_1: { patientId: THIRD, status: 'completed' }
        };
      }
    ],
    [
      'archive dates that contradict each other',
      (data) => {
        patient(data, OLD)['restorableUntil'] = '2030-11-30T00:00:00.000Z';
      }
    ]
  ])('PATIENT_RECORD_UNREADABLE: %s', async (_label, change) => {
    const db = store((data) => {
      aloneInStore(data);
      change(data);
    });
    const { reason, message } = await refusal(db, restore);
    expect(reason).toBe('PATIENT_RECORD_UNREADABLE');
    expect(message).toContain('請交給維護者');
  });
});

describe('confirming that the new record is the archived patient', () => {
  it('works when nothing stands in the way', async () => {
    await expect(confirm(store())).resolves.toEqual({
      patientId: OLD,
      provisionalPatientId: NEW,
      state: 'active'
    });
  });

  it.each([OLD, NEW])('PATIENT_LEGAL_HOLD: %s is on hold', async (id) => {
    const db = store((data) => {
      patient(data, id)['legalHold'] = true;
    });
    const { reason, message } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_LEGAL_HOLD');
    expect(message).toContain('也不能確認身分');
    expect(message).toContain('解除法律保全');
  });

  it('PATIENT_MERGE_BOOKING_LIMIT: together they hold more than 2 bookings', async () => {
    const db = store((data) => {
      data[COLLECTIONS.patientBookingGuards] = {
        [OLD]: guard('visit_1', 'visit_2'),
        [NEW]: guard('visit_3')
      };
    });
    const { reason, message } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_MERGE_BOOKING_LIMIT');
    expect(message).toContain('會超過 2 筆');
    expect(message).toContain('請先完成或取消其中一筆預約');
    // 封存那筆已有回診紀錄時，先登錄就會變成兩筆都有，只能交給維護者。
    expect(message).toMatch(/回診指示先不要登錄，確認身分後再登錄。$/);
  });

  it('PATIENT_MERGE_FOLLOW_UPS_CONFLICT: both have follow-up records', async () => {
    const db = store((data) => {
      const state = { required: true, updatedAt: NOW };
      data[COLLECTIONS.followUpState] = { [OLD]: state, [NEW]: { ...state } };
      // 預約也超過時先說這個：處理完預約還是得交給維護者。
      data[COLLECTIONS.patientBookingGuards] = {
        [OLD]: guard('visit_1', 'visit_2'),
        [NEW]: guard('visit_3')
      };
    });
    const { reason, message } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_MERGE_FOLLOW_UPS_CONFLICT');
    expect(message).toContain('兩筆資料都有回診紀錄');
    expect(message).toContain('請交給維護者');
  });

  it('PATIENT_MERGE_OTHER_ACTIVE_RECORD: a third record is in use', async () => {
    const db = store((data) => {
      (data[PATIENT_COLLECTIONS.patients] ??= {})[THIRD] = { ...contact };
      data[PATIENT_COLLECTIONS.lookupIndex] = {
        [LOOKUP]: { patientIds: [OLD, NEW, THIRD] }
      };
    });
    const { reason, message } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_MERGE_OTHER_ACTIVE_RECORD');
    expect(message).toContain('還有另一筆使用中的資料');
    expect(message).toContain('請交給維護者');
  });

  it.each<[string, (data: MemoryCollections) => void]>([
    [
      'the phone numbers of the two records differ',
      (data) => {
        patient(data, OLD)['phoneDigits'] = '0900000702';
      }
    ],
    [
      'the index does not hold both records',
      (data) => {
        data[PATIENT_COLLECTIONS.lookupIndex] = {
          [LOOKUP]: { patientIds: [NEW] }
        };
      }
    ],
    [
      'a list of unfinished bookings nobody can read',
      (data) => {
        data[COLLECTIONS.patientBookingGuards] = {
          [OLD]: { ...guard(), activeAppointmentIds: 'visit_1' }
        };
      }
    ]
  ])('PATIENT_RECORD_UNREADABLE: %s', async (_label, change) => {
    const { reason } = await refusal(store(change), confirm);
    expect(reason).toBe('PATIENT_RECORD_UNREADABLE');
  });

  // 員工解不開的先說：不讓人白白解除保全或取消預約，再送一次才知道要交給維護者。
  const bothFollowUps = (data: MemoryCollections) => {
    const state = { required: true, updatedAt: NOW };
    data[COLLECTIONS.followUpState] = { [OLD]: state, [NEW]: { ...state } };
  };
  const thirdInUse = (data: MemoryCollections) => {
    (data[PATIENT_COLLECTIONS.patients] ??= {})[THIRD] = { ...contact };
    data[PATIENT_COLLECTIONS.lookupIndex] = {
      [LOOKUP]: { patientIds: [OLD, NEW, THIRD] }
    };
  };
  const brokenDates = (data: MemoryCollections) => {
    patient(data, OLD)['restorableUntil'] = '2030-11-30T00:00:00.000Z';
  };
  const brokenIndex = (data: MemoryCollections) => {
    data[PATIENT_COLLECTIONS.lookupIndex] = { [LOOKUP]: { patientIds: [NEW] } };
  };
  const brokenGuard = (data: MemoryCollections) => {
    data[COLLECTIONS.patientBookingGuards] = {
      [OLD]: { ...guard(), activeAppointmentIds: 'visit_1' }
    };
  };
  const brokenFollowUp = (data: MemoryCollections) => {
    data[COLLECTIONS.followUps] = follow('visit_1', {
      appointmentId: 'visit_2'
    });
  };
  const tooManyBookings = (data: MemoryCollections) => {
    data[COLLECTIONS.patientBookingGuards] = {
      [OLD]: guard('visit_1', 'visit_2'),
      [NEW]: guard('visit_3')
    };
  };
  const onHold = (id: string) => (data: MemoryCollections) => {
    patient(data, id)['legalHold'] = true;
  };
  it.each<[string, string, ((data: MemoryCollections) => void)[]]>([
    [
      'PATIENT_MERGE_FOLLOW_UPS_CONFLICT',
      'both have follow-up records',
      [bothFollowUps]
    ],
    [
      'PATIENT_MERGE_OTHER_ACTIVE_RECORD',
      'a third record is in use',
      [thirdInUse]
    ],
    [
      'PATIENT_RECORD_UNREADABLE',
      'the archive dates contradict',
      [brokenDates]
    ],
    ['PATIENT_RECORD_UNREADABLE', 'the index lacks a record', [brokenIndex]],
    ['PATIENT_RECORD_UNREADABLE', 'the bookings are unreadable', [brokenGuard]],
    [
      'PATIENT_RECORD_UNREADABLE',
      'a follow-up is unreadable, with too many bookings',
      [brokenFollowUp, tooManyBookings]
    ]
  ])('%s comes before a hold: %s', async (expected, _label, changes) => {
    for (const held of [OLD, NEW]) {
      const db = store((data) => {
        for (const change of [...changes, onHold(held)]) change(data);
      });
      expect((await refusal(db, confirm)).reason).toBe(expected);
    }
  });

  it('an unreadable follow-up comes before too many bookings', async () => {
    const db = store((data) => {
      brokenFollowUp(data);
      tooManyBookings(data);
    });
    const { reason } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_RECORD_UNREADABLE');
  });

  it('a hold still comes before too many bookings', async () => {
    const db = store((data) => {
      onHold(OLD)(data);
      tooManyBookings(data);
    });
    const { reason } = await refusal(db, confirm);
    expect(reason).toBe('PATIENT_LEGAL_HOLD');
  });

  it.each<[string, (data: MemoryCollections) => void]>([
    [
      'the archived record was restored meanwhile, also when it is on hold',
      (data) => {
        const record = patient(data, OLD);
        delete record['archivedAt'];
        delete record['restorableUntil'];
        record['legalHold'] = true;
      }
    ],
    [
      'the archived record was restored meanwhile',
      (data) => {
        const record = patient(data, OLD);
        delete record['archivedAt'];
        delete record['restorableUntil'];
      }
    ],
    [
      'the archived record was deleted meanwhile',
      (data) => {
        delete data[PATIENT_COLLECTIONS.patients]?.[OLD];
      }
    ],
    [
      'the archived record was joined with another one meanwhile',
      (data) => {
        patient(data, OLD)['retiredIntoPatientId'] = THIRD;
      }
    ],
    [
      'the counter already settled the new record',
      (data) => {
        delete patient(data, NEW)['identityReviewRequired'];
      }
    ],
    [
      'the new record was archived meanwhile, also when it is on hold',
      (data) => {
        Object.assign(patient(data, NEW), archived, { legalHold: true });
      }
    ],
    [
      'the counter said the archived record is someone else',
      (data) => {
        patient(data, NEW)['pendingArchivedPatientIds'] = [THIRD];
      }
    ]
  ])('keeps the refresh message: %s', async (_label, change) => {
    await expect(refusal(store(change), confirm)).resolves.toEqual({
      reason: undefined,
      message: STALE
    });
  });
});

it('archiving a record nobody can read still gives the plain conflict', async () => {
  const db = store((data) => {
    aloneInStore(data);
    data[PATIENT_COLLECTIONS.patients] = { [OLD]: { ...contact } };
    data[COLLECTIONS.followUps] = follow('visit_1', {
      appointmentId: 'visit_2'
    });
  });
  await expect(
    refusal(db, (target) =>
      new FirestoreBusinessRetentionRepository(target.asFirestore()).archive({
        ...base,
        check: PASSED_CHECK
      })
    )
  ).resolves.toEqual({ reason: undefined, message: STALE });
});
