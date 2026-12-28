import { z } from 'zod';

/**
 * UTC ISO-8601 的形狀：YYYY-MM-DDTHH:MM:SS[.fraction]Z。
 *
 * 先前這裡是 `value.endsWith('Z') && !Number.isNaN(Date.parse(value))`，而那個
 * 判斷會放行非 ISO 的字串：`Date.parse` 對它不認得的格式採用 legacy 的寬鬆解析，
 * 所以 `"Jul 25 2026 Z"` 也會通過。legacy 解析是 implementation-defined——V8
 * 解得出來的字串，Safari／Firefox 不保證解出同一個時間。一個這樣的值存進資料庫，
 * 換一個 runtime 讀出來就是另一個時間。
 *
 * 三道檢查缺一不可：格式限定 UTC 形狀與 00–23 時、00–59 分秒，避免
 * `Date.parse` 將 `24:00` 靜默跨日。`Date` 檢查可解析性，日期合法性由
 * `isValidLocalDate` 拒絕 `2026-02-31` 等溢位；與 `LocalDateSchema` 同一套
 * 規則，含閏年。
 */
const UTC_ISO_8601 =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/;

export function isUtcIsoTimestamp(value: string): boolean {
  return (
    UTC_ISO_8601.test(value) &&
    isValidLocalDate(value.slice(0, 10)) &&
    !Number.isNaN(Date.parse(value))
  );
}

export const UtcIsoTimestampSchema = z
  .string()
  .refine(isUtcIsoTimestamp, 'Must be a valid UTC ISO-8601 timestamp.');

export function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31
  ];

  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1]!
  );
}

export const LocalDateSchema = z
  .string()
  .refine(isValidLocalDate, 'Must be a real YYYY-MM-DD calendar date.');

export const LocalTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const OpaqueIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const IdempotencyKeySchema = z
  .string()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const PolicyVersionSchema = z.string().regex(/^privacy-v[1-9][0-9]*$/);

/**
 * IP-001 internal-test identifier. This is not D-003 publication approval
 * and is not a client-supplied acceptance payload.
 */
export const INTERNAL_TEST_PRIVACY_POLICY_VERSION =
  PolicyVersionSchema.parse('privacy-v4');

/**
 * Maps each privacy notice version id to the text people saw. `sha256` is the
 * hash of the frozen file `docs/legal/privacy-notices/<id>.html`; the region of
 * `apps/web/public/privacy.html` between the privacy-notice markers must equal
 * that file (enforced by apps/web/src/privacy-notice-version.test.ts). Changing
 * the notice text means adding a new entry and a new frozen file, never
 * editing an existing one.
 */
export const PRIVACY_NOTICE_VERSIONS = {
  'privacy-v1': {
    displayVersion: '2026-07-28-draft',
    sha256: '9f6135d8ff28017789adf77f0a91b49ee41215da49652be5146c87dfc93b82c3'
  },
  // 拿掉勾選框之後，第六節不再提「另須勾選」（OWNER-ANSWERS-2026-12-17）。
  'privacy-v2': {
    displayVersion: '2026-12-17-draft',
    sha256: 'b83bfda337aa4310efbab50788c5d47d86e8583e414e4f4efbe582db8ad7b9ee'
  },
  // 線上預約不收需求標籤，告知不再提（OWNER-ANSWERS-2026-12-27）。
  'privacy-v3': {
    displayVersion: '2026-12-27-draft',
    sha256: '47becba2c51c31ecf84af5895246ad542d665f7fce26c9282c74cd3bcf98e3cc'
  },
  // 照系統真的存的資料、存多久與誰看得到，用白話重寫（OWNER-ANSWERS-2026-12-28）。
  'privacy-v4': {
    displayVersion: '第 4 版（草稿）2026年12月28日',
    sha256: '7b1b8d874c1a936772b94d9a0e6f73913e2e9818b51b041d9385a31b6d8c669d'
  }
} as const;

export type PrivacyNoticeVersionId = keyof typeof PRIVACY_NOTICE_VERSIONS;

export const CURRENT_PRIVACY_NOTICE_VERSION =
  INTERNAL_TEST_PRIVACY_POLICY_VERSION as PrivacyNoticeVersionId;
