import { describe, expect, it } from 'vitest';

import {
  MemoryFirestore,
  type MemoryDocument
} from '../../../../tests/helpers/memory-firestore.js';
import {
  FirestoreBusinessRetentionRepository,
  MAX_IDENTITY_REVIEW_CHECKS
} from './business-delivery-retention.repository.js';

// 工作台找患者：用姓名前綴或電話前綴查 patients，回傳最近一次預約，
// 並且每次都寫一筆稽核紀錄（只記操作者、時間與筆數，不記搜尋字串、長度或雜湊）。
// 最多列 20 筆，最新建立的在前（OWNER-ANSWERS-2026-12-27）。
const NOW = '2030-10-20T00:00:00.000Z';
const FIRST_ID = 'a8d64d067543ebf6251617049065c51d';

const PATIENTS: Record<string, MemoryDocument> = {
  [FIRST_ID]: {
    name: '王小明',
    phoneDigits: '0912345678',
    birthMonthDay: '--03-08',
    createdAt: '2030-08-02T00:00:00.000Z'
  },
  b1d64d067543ebf6251617049065c51e: {
    name: '王美玲',
    phoneDigits: '0987654321',
    birthMonthDay: '--11-02',
    createdAt: '2030-08-01T00:00:00.000Z',
    archivedAt: '2030-09-10T00:00:00.000Z'
  },
  c2d64d067543ebf6251617049065c51f: {
    name: '陳美玲',
    phoneDigits: '0911222333',
    birthMonthDay: '--01-20',
    createdAt: '2030-08-03T00:00:00.000Z'
  }
};

/** 每一位待確認的客人都有一筆還沒核對的預約；`without` 裡的沒有。 */
function setup(
  patients: Record<string, MemoryDocument> = PATIENTS,
  without: (patientId: string) => boolean = () => false
) {
  const db = new MemoryFirestore({
    patients: structuredClone(patients),
    appointments: {
      visit_1: {
        patientId: FIRST_ID,
        startsAt: '2030-10-01T01:00:00.000Z',
        status: 'completed'
      },
      visit_2: {
        patientId: FIRST_ID,
        startsAt: '2030-10-25T01:00:00.000Z',
        status: 'confirmed'
      },
      ...Object.fromEntries(
        Object.entries(patients)
          .filter(
            ([id, data]) =>
              data['identityReviewRequired'] === true && !without(id)
          )
          .map(([id]) => [
            `review_${id}`,
            {
              patientId: id,
              startsAt: '2030-10-02T01:00:00.000Z',
              status: 'cancelled',
              identityReviewRequired: true
            }
          ])
      )
    }
  });
  const repository = new FirestoreBusinessRetentionRepository(db.asFirestore());
  return {
    repository,
    search: (query: string) =>
      repository.searchPatients({ query, actorRef: 'actor_ref', now: NOW }),
    logs: () => Object.values(db.collections['bd_retention_log'] ?? {})
  };
}

/** `count` 筆同姓紀錄。編號越大越新，但姓名、電話與文件編號的順序都相反。 */
function many(
  count: number,
  extra: (index: number) => MemoryDocument = () => ({})
): Record<string, MemoryDocument> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => {
      const back = String(500 - index);
      return [
        `patient_fixture_${back}`,
        {
          name: `王測試${back}`,
          phoneDigits: `0900000${back}`,
          birthMonthDay: '--01-01',
          createdAt: new Date(Date.UTC(2030, 0, 1, 0, index)).toISOString(),
          ...extra(index)
        }
      ];
    })
  );
}
const idOf = (index: number) => `patient_fixture_${String(500 - index)}`;
/** 最新的 20 筆，新的在前。 */
const newest = (count: number, rows = 20) =>
  Array.from({ length: rows }, (_, n) => idOf(count - 1 - n));

describe('FirestoreBusinessRetentionRepository.searchPatients', () => {
  it('finds by name prefix and returns display fields and the latest appointment', async () => {
    const result = await setup().search('王');
    expect(result.patients.map((p) => p.label.split('　')[0])).toEqual([
      '王小明',
      '王美玲'
    ]);
    expect(result.patients[0]).toEqual({
      patientId: FIRST_ID,
      label: '王小明　電話末 3 碼 678　生日 03-08',
      detail: '最近預約：2030-10-25 09:00 已約'
    });
    expect(result.patients[1]?.detail).toBe('最近預約：無（已封存）');
    expect(result.hasMore).toBe(false);
  });

  // OWNER-ANSWERS-2026-12-28：電話 09 和帶國碼是同一支，英文大小寫、中文姓名中間的空格都找得到。
  describe('in every way it may have been stored', () => {
    const people = (rows: [string, string][]) =>
      Object.fromEntries(
        rows.map(([name, phoneDigits], index) => [
          `patient_form_${index}`,
          {
            name,
            phoneDigits,
            birthMonthDay: '--01-01',
            createdAt: new Date(Date.UTC(2030, 0, 1, 0, index)).toISOString()
          }
        ])
      );
    const found = async (
      patients: Record<string, MemoryDocument>,
      query: string
    ) =>
      (await setup(patients).search(query)).patients.map(
        (p) => p.label.split('　')[0]
      );
    const PHONES = people([
      ['甲', '0912000111'],
      ['乙', '886912000222'],
      ['丙', '0987000333'],
      ['丁', '8860912000444'],
      ['戊', '88620000000']
    ]);

    it.each([
      ['0912', ['乙', '甲']],
      ['8869', ['丙', '乙', '甲']],
      ['+886 912', ['乙', '甲']],
      ['0912000222', ['乙']],
      ['+886-912-000-111', ['甲']],
      ['0912000444', ['丁']],
      ['886', ['戊', '丁', '乙']]
    ])('phone %s', async (query, names) => {
      expect(await found(PHONES, query)).toEqual(names);
    });

    it.each([
      ['john', ['JOHN SMITH', 'john smith', 'John Smith']],
      ['JOHN S', ['JOHN SMITH', 'john smith', 'John Smith']],
      ['jOhN sMith', ['JOHN SMITH', 'john smith', 'John Smith']],
      ['王 小明', ['王小明', '王 小明']],
      ['王小明', ['王小明']]
    ])('name %s', async (query, names) => {
      const patients = people([
        ['John Smith', '1'],
        ['john smith', '2'],
        ['JOHN SMITH', '3'],
        ['王 小明', '4'],
        ['王小明', '5']
      ]);
      expect(await found(patients, query)).toEqual(names);
    });

    it('lists the newest 20 over both ways, and says there are more', async () => {
      const mixed = (count: number) =>
        people(
          Array.from({ length: count }, (_, index) => [
            `客${String(index).padStart(2, '0')}`,
            `${index % 2 === 0 ? '0' : '886'}9120000${String(index).padStart(2, '0')}`
          ])
        );
      const over = await setup(mixed(25)).search('0912');
      expect(over.patients.map((p) => p.label.slice(1, 3))).toEqual(
        Array.from({ length: 20 }, (_, n) => String(24 - n).padStart(2, '0'))
      );
      expect(over.hasMore).toBe(true);
      const exact = await setup(mixed(20)).search('0912');
      expect(exact.patients).toHaveLength(20);
      expect(exact.hasMore).toBe(false);
    });
  });

  it('says that a record was joined to another one of the same person', async () => {
    const [id] = Object.keys(PATIENTS) as [string];
    const patients = structuredClone(PATIENTS);
    Object.assign(patients[id]!, {
      archivedAt: NOW,
      retiredIntoPatientId: 'patient_survivor'
    });
    const result = await setup(patients).search('王小明');
    expect(result.patients.map((p) => p.detail)).toEqual([
      '已併入同一人的另一筆資料'
    ]);
  });

  it('treats digits as a phone prefix', async () => {
    const result = await setup().search('0911-222');
    expect(result.patients.map((p) => p.label.split('　')[0])).toEqual([
      '陳美玲'
    ]);
  });

  it('writes an audit record without the query text or fingerprint', async () => {
    const { search, logs } = setup();
    await search('王小明');
    expect(logs()).toEqual([
      {
        schemaVersion: 1,
        patientId: '',
        action: 'patient_search',
        actorRef: 'actor_ref',
        at: NOW,
        result: { count: 1 }
      }
    ]);
  });

  it.each([
    ['name', '王'],
    ['phone', '0900000']
  ])(
    'lists the newest 20 of 25 by %s and says there are more',
    async (_by, query) => {
      const { search, logs } = setup(many(25));
      const result = await search(query);
      expect(result.patients.map((p) => p.patientId)).toEqual(newest(25));
      expect(result.hasMore).toBe(true);
      expect(logs()[0]?.['result']).toEqual({ count: 20 });
    }
  );

  it('does not say there are more when exactly 20 match', async () => {
    const result = await setup(many(20)).search('王');
    expect(result.patients.map((p) => p.patientId)).toEqual(newest(20));
    expect(result.hasMore).toBe(false);
  });

  // Firestore 的排序查詢會漏掉沒有該欄位的文件：舊客人不可以因此找不到。
  it.each([
    ['name', '王'],
    ['phone', '0900000']
  ])(
    'still finds a record with no creation time by %s, after the dated ones',
    async (_by, query) => {
      const patients = many(3);
      delete patients[idOf(2)]?.['createdAt'];
      const result = await setup(patients).search(query);
      expect(result.patients.map((p) => p.patientId)).toEqual([
        idOf(1),
        idOf(0),
        idOf(2)
      ]);
      expect(result.hasMore).toBe(false);
    }
  );

  it('counts records with no creation time when it says there are more', async () => {
    const patients = many(21);
    // 沒有建立時間的這一筆，姓名排在最前面和最後面都要算到。
    for (const index of [0, 20]) {
      const records = structuredClone(patients);
      delete records[idOf(index)]?.['createdAt'];
      const result = await setup(records).search('王');
      expect(result.patients).toHaveLength(20);
      expect(result.patients.map((p) => p.patientId)).not.toContain(
        idOf(index)
      );
      expect(result.hasMore).toBe(true);
    }
  });
});

describe('FirestoreBusinessRetentionRepository.identityReviews', () => {
  const flagged = () => ({ identityReviewRequired: true });

  it('lists the newest 20 of more than 100 waiting records', async () => {
    const result = await setup(many(130, flagged)).repository.identityReviews();
    expect(result.patients.map((p) => p.patientId)).toEqual(newest(130));
    expect(result.patients[0]).toEqual({
      patientId: idOf(129),
      label: '王測試371　電話末 3 碼 371　生日 01-01',
      detail: '建立時間：2030-01-01 10:09'
    });
    expect(result.hasMore).toBe(true);
  });

  it('reads past archived records, however many are newer', async () => {
    const result = await setup(
      many(130, (index) => ({
        ...flagged(),
        ...(index < 5 ? {} : { archivedAt: NOW })
      }))
    ).repository.identityReviews();
    expect(result.patients.map((p) => p.patientId)).toEqual(newest(5, 5));
    expect(result.hasMore).toBe(false);
  });

  // OWNER-ANSWERS-2026-12-28：只列名下還有待核對預約的，沒有的跳過、繼續往下讀。
  it('finds the 21st when the 20 newest have no booking', async () => {
    const result = await setup(
      many(21, flagged),
      (id) => id !== idOf(0)
    ).repository.identityReviews();
    expect(result.patients.map((p) => p.patientId)).toEqual([idOf(0)]);
    expect(result.hasMore).toBe(false);
  });

  it('says nothing is waiting only after reading them all', async () => {
    await expect(
      setup(many(150, flagged), () => true).repository.identityReviews()
    ).resolves.toEqual({ patients: [], hasMore: false });
  });

  it('stops at the most it may look up, and says there may be more', async () => {
    const all = (count: number, booked?: number) =>
      setup(
        many(count, flagged),
        (id) => booked === undefined || id !== idOf(booked)
      ).repository.identityReviews();
    // Exactly the limit is still a complete answer.
    await expect(all(MAX_IDENTITY_REVIEW_CHECKS)).resolves.toEqual({
      patients: [],
      hasMore: false
    });
    await expect(all(MAX_IDENTITY_REVIEW_CHECKS + 1, 0)).resolves.toEqual({
      patients: [],
      hasMore: true
    });
  });

  it('leaves out records nobody flagged', async () => {
    const result = await setup(
      many(3, (index) => (index === 1 ? flagged() : {}))
    ).repository.identityReviews();
    expect(result.patients.map((p) => p.patientId)).toEqual([idOf(1)]);
  });

  it('still lists a record with no creation time, after the dated ones', async () => {
    const patients = many(22, flagged);
    delete patients[idOf(21)]?.['createdAt'];
    const full = await setup(patients).repository.identityReviews();
    expect(full.patients.map((p) => p.patientId)).toEqual(newest(21));
    expect(full.hasMore).toBe(true);

    const few = many(2, flagged);
    delete few[idOf(1)]?.['createdAt'];
    const result = await setup(few).repository.identityReviews();
    expect(result.patients.map((p) => p.patientId)).toEqual([idOf(0), idOf(1)]);
    expect(result.hasMore).toBe(false);
  });
});
