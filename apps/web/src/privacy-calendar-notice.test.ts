import { readFileSync } from 'node:fs';
import { CreateAppointmentRequestSchema } from '@beauessence/contracts';
import {
  BUSINESS_DELIVERY_POLICY_VERSIONS,
  formatClinicAppointmentTitle,
  planExpiredPatientArchive,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

// 告知寫的事，程式真的這樣做（OWNER-ANSWERS-2026-12-28）。告知換新的一版時，
// 這裡的句子跟著換；程式先改的話，這裡會紅，提醒告知也要出新的一版。
const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8');
const notice = read('../public/privacy.html')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<[^>]+>/g, '')
  .replace(/\s+/g, '');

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
      expect(notice).toContain(wording);
  });

  it('no longer claims the calendar excludes personal data', () => {
    expect(notice).not.toContain('不含您的姓名');
    expect(notice).not.toContain('僅包含診所名稱、掛號別與時間');
  });
});

// Owner decision 2026-10-30 (BD-POLICY §2 as amended in the decision register):
// bookings are archived two years after the last appointment and never deleted
// automatically.
describe('privacy notice retention sentences match the program', () => {
  const says = (sentence: string) => expect(notice).toContain(sentence);
  const policy = resolveApprovedBusinessDeliveryPolicy(
    BUSINESS_DELIVERY_POLICY_VERSIONS.at(-1),
    'internal_synthetic'
  );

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

  it('keeps the periods the decision register sets', () => {
    says('誰做了什麼的紀錄：3年');
    says('連線紀錄：30天');
    says('每天的留30天，每週的留14週，每月的留2年');
  });

  it('no longer claims data is deleted when the period ends', () => {
    expect(notice).not.toContain('期滿後刪除');
    // The security section used to leave the audit retention open.
    expect(notice).not.toContain('稽核保存期限仍在確認中');
  });
});

describe('privacy notice says what the booking form really asks for', () => {
  it('a note is optional and at most 120 characters', () => {
    expect(notice).toContain('想先告訴診所的話，選填，最多120字');
    const accepts = (patientNote?: string) =>
      CreateAppointmentRequestSchema.safeParse({
        idempotencyKey: 'privacy_notice_test_0001',
        slotId: 'slot_synthetic_001',
        serviceId: 'service_snoring',
        bookingKind: 'initial',
        intake: {
          name: '合成患者甲',
          phone: '0912345678',
          birthDate: '--05-20',
          nationality: 'domestic'
        },
        ...(patientNote === undefined ? {} : { patientNote })
      }).success;
    expect(accepts()).toBe(true);
    expect(accepts('甲'.repeat(120))).toBe(true);
    expect(accepts('甲'.repeat(121))).toBe(false);
  });
});
