import { readFileSync } from 'node:fs';
import {
  AppointmentStatusSchema,
  CreateAppointmentRequestSchema,
  PrivacyNoticeChannelSchema,
  RecordContactOutcomeRequestSchema
} from '@beauessence/contracts';
import {
  BUSINESS_DELIVERY_POLICY_VERSIONS,
  CALENDAR_RESCHEDULED_PREFIX,
  CONTACT_OUTCOMES,
  formatClinicAppointmentTitle,
  planExpiredPatientArchive,
  planRetentionOperation,
  resolveApprovedBusinessDeliveryPolicy,
  withCalendarStatusPrefix,
  type ContactOutcome
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

// 告知寫的事，和程式對得上（OWNER-ANSWERS-2026-12-28、OWNER-ANSWERS-2026-12-29）。
// 告知換新的一版時，這裡的句子跟著換。
//
// 直接拿程式或設定檔比的，那邊改了這裡會紅：日曆標題的欄位和狀態字、打電話的四種結果、
// 滿兩年封存、法律上要保留的刪不掉、通行碼、匯出檔 7 天、每天和每週的備份、預約一定要的
// 四樣、備註 120 字。第四節寫著會刪、會封存的，比雲端設定檔有沒有自動刪除；還沒做的，比
// 登記簿「正式發布隱私頁之前還要補的」有沒有記著，那份清單少一行就紅。
//
// 只看頁面自己的，那邊改了這裡**不會**紅，要記得回來改告知：操作紀錄 3 年（還沒有做到期
// 清除，沒有設定值）、連線紀錄 30 天（只有雲端日誌那一份，保留天數在 Google 那邊；網站主機
// 另外留幾個月，頁面還沒寫，記在那份清單上）。
//
// 其他句子：scripts/check-web-ui.mjs 釘住每一節的標題，和它清單裡的那幾句，也只看頁面自己。
// 兩邊都沒有寫到的句子，只有 privacy-notice-version.test.ts 拿整份文字和存檔比。
const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8');
const notice = read('../public/privacy.html')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<[^>]+>/g, '')
  .replace(/\s+/g, '');
const says = (sentence: string) => expect(notice).toContain(sentence);
const policy = resolveApprovedBusinessDeliveryPolicy(
  BUSINESS_DELIVERY_POLICY_VERSIONS.at(-1),
  'internal_synthetic'
);

// ADR-0002 (OWNER-BATCH-2026-09-29B): the dedicated appointment calendar title
// carries name, phone, birth month/day, visit type/service and the note.
describe('privacy notice calendar sentence matches the real event title', () => {
  const title = formatClinicAppointmentTitle({
    bookingKind: 'initial',
    itemId: 'service_snoring',
    name: '合成患者甲',
    phoneDigits: '99999999',
    birthMonthDay: '--05-20',
    patientNote: '合成備註'
  });

  it('puts exactly the fields the notice lists into the title', () => {
    expect(title).toBe('止鼾初診/合成患者甲99999999 0520/合成備註');
    for (const wording of [
      '標題有姓名、電話、出生月日、初診或回診、看診項目，和您寫的備註（照原文，所以請不要寫病情）',
      '只有診所授權的人看得到',
      '不寫國籍，也不會有證件號碼'
    ])
      says(wording);
  });

  it('names the words the program puts in front of a title', () => {
    const word = (status: string) =>
      withCalendarStatusPrefix(status, '').replace('｜', '');
    // 多一種狀態、或哪一種換了字，都要回來看告知要不要跟著改。
    expect(
      Object.fromEntries(
        AppointmentStatusSchema.options.map((status) => [status, word(status)])
      )
    ).toEqual({
      confirmed: '',
      // 到診當天、還沒按「完成看診」時；看完就換成「已到診」。
      arrived: '✅到診',
      cancellation_requested: '',
      cancelled: '取消',
      completed: '已到診',
      no_show: '爽約'
    });
    says(
      `看完診或預約有變動時，標題會加上「${word('completed')}」「${CALENDAR_RESCHEDULED_PREFIX}」「${word('cancelled')}」或「${word('no_show')}」`
    );
    says(
      `需要回診但還沒約時，會另外放一格「${word('follow_up_required')}」提醒`
    );
  });

  it('no longer claims the calendar excludes personal data', () => {
    expect(notice).not.toContain('不含您的姓名');
    expect(notice).not.toContain('僅包含診所名稱、掛號別與時間');
  });
});

describe('privacy notice lists what a call leaves behind', () => {
  it('has every result staff can record, and no free text', () => {
    const words: Record<ContactOutcome, string> = {
      reached: '有接到',
      no_answer: '沒接到',
      call_later: '要再打',
      do_not_contact: '不要再聯絡'
    };
    expect(Object.keys(words)).toEqual([...CONTACT_OUTCOMES]);
    says(`打電話給您的結果：${Object.values(words).join('、')}。不記談話內容`);
    const record = (extra: object) =>
      RecordContactOutcomeRequestSchema.safeParse({
        idempotencyKey: 'privacy_notice_test_0002',
        target: { kind: 'appointment', id: 'appointment_synthetic_001' },
        expectedRevision: 0,
        outcome: 'reached',
        ...extra
      }).success;
    expect(record({})).toBe(true);
    expect(record({ note: '合成談話內容' })).toBe(false);
  });
});

// Owner decision 2026-10-30 (BD-POLICY §2 as amended in the decision register):
// bookings are archived two years after the last appointment and never deleted
// automatically.
describe('privacy notice retention sentences match the program', () => {
  it('two years after the last appointment, archived rather than deleted', () => {
    says('從最後一次預約的日期起2年');
    says('就封存：平常看不到，也不再使用。封存的不會自動刪除');
    says('診所核對過才取回');
    const archive = (nowAt: string) =>
      planExpiredPatientArchive({
        scopeId: 'scope_c1',
        resourceId: 'resource_001',
        requestId: 'request_auto_001',
        state: 'active',
        nowAt,
        appointmentStartsAt: ['2027-01-06T06:00:00.000Z'],
        legalHold: false,
        policy: policy.retention
      });
    expect(() => archive('2029-01-06T05:59:59.999Z')).toThrow();
    expect(archive('2029-01-06T06:00:00.000Z').operation).toBe('archive');
  });

  it('deletes what the patient asks for, except what the law keeps', () => {
    says('您要求刪除時，除了法律上要保留的，我們會從系統和診所的預約日曆刪掉');
    const remove = (legalHold: boolean) =>
      planRetentionOperation({
        operation: 'permanent_delete',
        resourceId: 'resource_001',
        requestId: 'request_delete_001',
        state: 'archived',
        nowAt: '2030-01-31T00:00:00.000Z',
        archivedAt: '2030-01-01T00:00:00.000Z',
        recoverableUntil: '2030-01-31T00:00:00.000Z',
        legalHold,
        dependenciesReconciled: true,
        policy: policy.retention,
        proof: {
          scopeId: 'scope_c1',
          requestId: 'request_delete_001',
          authorizationReference: 'auth_001',
          authorized: true,
          reauthenticated: true,
          reauthenticationReference: 'reauth_001'
        }
      });
    expect(remove(false).resultingState).toBe('permanently_deleted');
    expect(() => remove(true)).toThrow('legal hold blocks permanent deletion');
  });

  it('the return lookup pass dies after 15 minutes and goes 24 hours later', () => {
    says('查詢回診用的通行碼：15分鐘失效，再過24小時刪除');
    const directory = read('../../api/src/patients/patient-directory.ts');
    expect(directory).toContain('const RETURN_SESSION_MS = 15 * 60 * 1000;');
    expect(directory).toContain(
      'const RETURN_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;'
    );
  });

  it('an exported list leaves the system after 7 days', () => {
    says('診所匯出的名單檔：7天後從系統刪除；已經下載的由診所保管');
    expect(policy.export.fileRetentionDays).toBe(7);
  });

  it('daily and weekly backups stay as long as the cloud settings say', () => {
    const settings = read('../../../infra/terraform/c5-firestore/main.tf');
    const days = (schedule: string) =>
      Number(
        new RegExp(
          `resource "google_firestore_backup_schedule" "${schedule}" \\{[^}]*?retention += "(\\d+)s"`
        ).exec(settings)?.[1]
      ) / 86_400;
    says(`每天的留${days('daily')}天，每週的留${days('weekly') / 7}週`);
  });

  // 沒有設定值可以比的兩個年限：這裡只守住頁面寫的（見檔頭）。
  it('keeps the periods only the decision register sets', () => {
    says('誰做了什麼的紀錄：3年');
    says('連線紀錄：30天');
  });

  // 第四節寫的，要有東西真的去做：雲端設定檔有那一種資料的自動刪除，或是登記簿「正式發布
  // 隱私頁之前還要補的」記著還沒做。兩邊都沒有的，照那份清單上線就會漏掉。
  it('what it promises has a cloud setting, or is listed as not done yet', () => {
    const notDone = (
      read('../../../docs/product/phase-1-decision-register.md')
        .split('**正式發布隱私頁之前還要補的**')[1]
        ?.split('\n- Status:')[0] ?? ''
    )
      .split('\n- ')
      .slice(1);
    const deletedByCloud = [
      ...read('../../../infra/terraform/c5-firestore/main.tf').matchAll(
        /resource "google_firestore_field" "\w+" \{[^}]*?collection = "(\w+)"[^}]*?ttl_config \{\}/g
      )
    ].map(([, collection]) => collection);
    const listed = (name: string) =>
      notDone.some((line) => line.split('：')[0]?.includes(name));
    // 左邊是頁面上的名字。右邊是資料庫裡的那一種，或是清單上那一行的開頭。
    const doneBy: Record<string, string> = {
      '您的資料和預約紀錄（包括上面看診前後記下的、告知紀錄）':
        '自動封存的排程',
      '建了資料，但沒有任何預約': '沒有任何預約的客人',
      '系統處理用的編號（不含姓名、電話）': '內部紀錄多久清一次',
      查詢回診用的通行碼: 'return_sessions',
      擋掉亂試的次數: 'rate_limit_state',
      診所匯出的名單檔: 'bd_export_chunks'
    };
    const kept = [
      ...read('../public/privacy.html').matchAll(
        /<strong\s*>([^<]+)：<\/strong\s*><span\s*>([^<]+)<\/span/g
      )
    ];
    expect(
      kept.filter(([, , how]) => /刪|封存/.test(how ?? '')).map(([, n]) => n)
    ).toEqual(Object.keys(doneBy));
    for (const [name, by] of Object.entries(doneBy))
      expect(deletedByCloud.includes(by) || listed(by), `${name}：${by}`).toBe(
        true
      );
    // 沒有寫「刪」或「封存」的兩句。每天和每週的備份在上面比設定；每月的和還原以後的還沒做。
    says('每月的留2年');
    says('如果用備份還原，會照刪除紀錄再刪一次');
    // 清單上還沒有設定可以比的。做好了、從清單拿掉的那一天，照每一行上面寫的改這裡。
    const nothingToCompareYet = [
      // 改成比雲端設定檔裡每天跑封存的那一個排程。
      '自動封存的排程',
      // 改成拿 planExpiredPatientArchive 試一位沒有預約、建檔滿 2 年的客人。
      '沒有任何預約的客人',
      // 改成比日曆工作、防重複的編號、登入紀錄三種的自動刪除（deletedByCloud）。
      '內部紀錄多久清一次',
      // 改成比雲端設定檔裡每月那一份的排程，和留 2 年。
      '每月抄一份、留 2 年的備份',
      // 改成比重做刪除的那一支程式。
      '還原後再刪一次',
      // 先由負責人決定多久；改成比那一種的自動刪除。
      '沒處理的日曆卡片',
      // 下面六行是頁面還沒寫的。補寫了，改成 says 那一句，再比設定檔（有的話）。
      '每小時抄一次核心資料的那份備份',
      '另一家雲端（AWS）的備份',
      '連線紀錄，網站主機另外留的那一份',
      '回診用的通行碼、匯出的名單檔',
      '刪掉以後，Google 多久清乾淨',
      '日曆用哪一種 Google 帳號'
    ];
    for (const name of nothingToCompareYet)
      expect(listed(name), name).toBe(true);
    // 清單多了一行，上面也要多一行，不然哪天拿掉它，這裡不會紅。
    const known = [...nothingToCompareYet, 'rate_limit_state'];
    expect(
      notDone.filter(
        (line) => !known.some((name) => line.split('：')[0]?.includes(name))
      )
    ).toEqual([]);
  });

  it('no longer claims data is deleted when the period ends', () => {
    expect(notice).not.toContain('期滿後刪除');
    // The security section used to leave the audit retention open.
    expect(notice).not.toContain('稽核保存期限仍在確認中');
  });
});

describe('privacy notice says what a booking really asks for', () => {
  const INTAKE = {
    name: '合成患者甲',
    phone: '0912345678',
    birthDate: '--05-20',
    nationality: 'domestic'
  };
  const accepts = (request: object) =>
    CreateAppointmentRequestSchema.safeParse({
      idempotencyKey: 'privacy_notice_test_0001',
      slotId: 'slot_synthetic_001',
      serviceId: 'service_snoring',
      bookingKind: 'initial',
      intake: INTAKE,
      ...request
    }).success;

  it('a note is optional and at most 120 characters', () => {
    says('想先告訴診所的話，選填，最多120字');
    expect(accepts({})).toBe(true);
    expect(accepts({ patientNote: '甲'.repeat(120) })).toBe(true);
    expect(accepts({ patientNote: '甲'.repeat(121) })).toBe(false);
  });

  // 客人自己在網路上約的沒有 noticeChannel；其他的是診所人員代填時選的管道。
  it('name, phone, birthday and nationality are needed however it is booked', () => {
    says('姓名、電話、出生月日和國籍是預約一定要的，網路、電話、到櫃台都一樣');
    says('不方便在網路上填，可以打電話或到櫃台，由診所人員代填');
    for (const channel of [undefined, ...PrivacyNoticeChannelSchema.options]) {
      const how = channel === undefined ? {} : { noticeChannel: channel };
      expect(accepts(how)).toBe(true);
      for (const field of Object.keys(INTAKE)) {
        const { [field as keyof typeof INTAKE]: _left, ...intake } = INTAKE;
        expect(accepts({ ...how, intake }), `${channel} 少了 ${field}`).toBe(
          false
        );
      }
    }
  });
});
