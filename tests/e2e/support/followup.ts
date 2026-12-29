import { type Page } from '@playwright/test';

import { initialState } from '../../../apps/web/public/modules/state-schema.js';
import { login, showPanel } from './workbench';
import { CALENDAR_NOTICE_LISTS } from './calendar-review.js';

// 回診頁測試與截圖共用的假伺服器與資料。

export type Contact = Record<string, any>;
export type Posted = { path: string; body: Record<string, any> };

export const hours = (n: number) =>
  new Date(Date.now() + n * 3_600_000).toISOString();
export const taipeiDay = (offset = 0) =>
  new Date(Date.now() + offset * 86_400_000 + 8 * 3_600_000)
    .toISOString()
    .slice(0, 10);
/** 台北 `day` 那天的 `time`（「14:05」）。 */
export const taipeiAt = (day: string, time: string) =>
  new Date(`${day}T${time}:00+08:00`).toISOString();
/** 今天起的第一個看診日（週三到週六）；週五、週六就是今天。 */
export function clinicDay(): string {
  const open = [0, 1, 2, 3].map(taipeiDay);
  return open.find((day) => new Date(`${day}T00:00Z`).getUTCDay() >= 3)!;
}
/** 畫面上的「12月18日（五）14:00」；不是今年的前面有年份，測試跨年也不會壞。 */
export function said(iso: string): string {
  const at = new Date(Date.parse(iso) + 8 * 3_600_000).toISOString();
  const year = at.slice(0, 4);
  const day = '日一二三四五六'[
    new Date(`${at.slice(0, 10)}T00:00Z`).getUTCDay()
  ];
  return `${year === taipeiDay().slice(0, 4) ? '' : `${year}年`}${Number(at.slice(5, 7))}月${Number(at.slice(8, 10))}日（${day}）${at.slice(11, 16)}`;
}
export const OPENED = '2026-12-17T02:00:00.000Z';

export const ROSTER = [
  {
    consultantId: 'consultant_alpha',
    displayName: '合成諮詢師甲',
    active: true
  },
  { consultantId: 'consultant_beta', displayName: '合成諮詢師乙', active: true }
];

export const contact = (id: string, extra: Contact = {}): Contact => ({
  target: { kind: 'appointment', id },
  appointmentId: id,
  reason: 'cancelled',
  revision: 0,
  status: 'cancelled',
  startsAt: '2026-12-19T03:00:00.000Z',
  previousStartsAt: '2026-12-18T06:00:00.000Z',
  patient: { name: `合成客人${id.slice(-1)}`, phone: '0912000111' },
  openedAt: OPENED,
  ...extra
});

export const visit = (id: string, extra: Contact = {}) => ({
  appointmentId: id,
  status: 'completed',
  startsAt: hours(-30),
  endsAt: hours(-29.5),
  bookingKind: 'initial',
  slotId: `slot_${id}`,
  patientId: `patient_${id}`,
  serviceId: 'service_snoring',
  patient: { name: '合成客人看診', phone: '0912000222' },
  ...extra
});

export type Seed = {
  contacts?: Contact[];
  rows?: Contact[];
  truncated?: boolean;
  /** 改回還沒到診的回應多帶的欄位；要裝成舊版伺服器就寫 undefined。 */
  contactReopened?: boolean | undefined;
  /** 讀清單時的失敗：網路中斷，或這個角色不給看。 */
  contactsFail?: 'network' | 'denied';
  /** 這些列在第一次寫入前，先被「別人」改過一次。 */
  staleOnce?: string[];
  /** 一週前沒處理完的清單：讀不到，或太多沒有列完。 */
  backlog?: Partial<Record<'overdue' | 'undecided', 'unread' | 'more'>>;
  /** 停用諮詢師一定失敗。 */
  rosterFail?: boolean;
  /** 這些轉交一定失敗。 */
  ownerFail?: string[];
  /** 寫入多等一會兒才回（看「處理中」用）。 */
  writeDelay?: number;
  /** 多開幾個回診時段（幾小時後）。 */
  moreFollowUpSlots?: number[];
  /** 再多開一個回診時段，日期與時刻都固定（用 `taipeiAt`）。 */
  followUpSlotAt?: string;
  /** 建立預約依序先回這些失敗，用完才成功。「時段被約走」之後那一格就不再可約。 */
  bookingFails?: {
    status: number;
    error: { code: string; message?: string; reason?: string };
  }[];
};

export async function serve(page: Page, seed: Seed = {}) {
  const contacts = structuredClone(seed.contacts ?? []);
  const rows = structuredClone(seed.rows ?? []);
  const stale = new Set(seed.staleOnce ?? []);
  const posted: Posted[] = [];
  const fails = [...(seed.bookingFails ?? [])];
  const reads = { contacts: 0 };
  const roster = structuredClone(ROSTER);
  const taken = new Set<string>();
  const booked = new Set<string>();
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const body =
      method === 'GET'
        ? {}
        : (route.request().postDataJSON() as Record<string, any>);
    const json = (data: unknown, status = 200) =>
      route.fulfill({ status, json: data });
    if (path === '/v1/slots')
      return json({
        slots: [
          {
            slotId: 'slot_followup_open',
            kind: 'follow_up',
            startsAt: hours(72),
            available: !taken.has('slot_followup_open')
          },
          ...(seed.moreFollowUpSlots ?? []).map((ahead) => ({
            slotId: `slot_followup_${ahead}`,
            kind: 'follow_up',
            startsAt: hours(ahead),
            available: !taken.has(`slot_followup_${ahead}`)
          })),
          ...(seed.followUpSlotAt === undefined
            ? []
            : [
                {
                  slotId: 'slot_followup_fixed',
                  kind: 'follow_up',
                  startsAt: seed.followUpSlotAt,
                  available: !taken.has('slot_followup_fixed')
                }
              ]),
          ...[48, 48.5].map((ahead, index) => ({
            slotId: `slot_initial_open_${index ? 'second' : 'first'}`,
            kind: 'initial',
            startsAt: hours(ahead),
            available: true
          }))
        ]
      });
    if (path === '/v1/schedule')
      return json({
        publishedVersion: 1,
        publishedAt: '2030-01-01T00:00:00.000Z',
        schedule: initialState().schedule
      });
    if (path === '/v1/consultants') return json({ consultants: roster });
    const person = /^\/v1\/consultants\/([^/]+)$/.exec(path);
    if (person !== null) {
      posted.push({ path, body });
      if (seed.rosterFail)
        return json({ error: { code: 'SERVICE_UNAVAILABLE' } }, 503);
      const entry = roster.find((item) => item.consultantId === person[1])!;
      entry.active = body.active;
      return json(entry);
    }
    if (path === '/v1/bookings' && method === 'GET') {
      // 和真的伺服器一樣：超過 7 天的只在「還沒標結果」「還沒登錄指示」這兩種裡才有。
      const range = new URL(route.request().url()).searchParams.get('range');
      const kind = range === 'overdue' || range === 'undecided' ? range : null;
      if (kind !== null && seed.backlog?.[kind] === 'unread')
        return json({ error: { code: 'SERVICE_UNAVAILABLE' } }, 503);
      const weekAgo = Date.now() - 7 * 86_400_000;
      return route.fulfill({
        headers:
          kind !== null && seed.backlog?.[kind] === 'more'
            ? { 'x-next-cursor': 'synthetic_cursor' }
            : {},
        json: {
          appointments: rows.filter((row) => {
            const old = Date.parse(row.startsAt) < weekAgo;
            const open = ['confirmed', 'arrived'].includes(row.status);
            if (range === 'overdue') return old && open;
            if (range === 'undecided')
              // 沒登錄指示的，和要回診但還沒約的。
              return (
                old &&
                row.status === 'completed' &&
                (row.followUp === undefined ||
                  (row.followUp.decision === 'required' &&
                    !booked.has(row.patientId)))
              );
            return range === 'upcoming' && !old;
          })
        }
      });
    }
    if (path === '/v1/contacts') {
      reads.contacts += 1;
      if (seed.contactsFail === 'network') return route.abort();
      if (seed.contactsFail === 'denied')
        return json({ error: { code: 'AUTHORIZATION_DENIED' } }, 403);
      return json({ contacts, truncated: seed.truncated === true });
    }
    const write = /^\/v1\/contacts\/(outcome|owner)$/.exec(path);
    if (write !== null) {
      posted.push({ path, body });
      if (seed.writeDelay)
        await new Promise((r) => setTimeout(r, seed.writeDelay));
      const row = contacts.find((item) => item.target.id === body.target.id)!;
      if (stale.delete(row.target.id)) {
        row.revision += 1;
        return json({ error: { code: 'CONFLICT' } }, 409);
      }
      if (
        body.expectedRevision !== row.revision ||
        (write[1] === 'owner' && seed.ownerFail?.includes(row.target.id))
      )
        return json({ error: { code: 'CONFLICT' } }, 409);
      row.revision += 1;
      if (write[1] === 'owner') {
        if (body.consultantId === null) delete row.consultant;
        else row.consultant = { consultantId: body.consultantId };
      } else if (body.outcome === 'reached')
        contacts.splice(contacts.indexOf(row), 1);
      else
        Object.assign(row, {
          lastOutcome: body.outcome,
          lastOutcomeAt: new Date().toISOString(),
          nextCallOn: body.nextCallOn
        });
      return json({ target: row.target, revision: row.revision, open: true });
    }
    const decision = /^\/v1\/bookings\/([^/]+)\/follow-up$/.exec(path);
    if (decision !== null) {
      posted.push({ path, body });
      const row = rows.find((item) => item.appointmentId === decision[1])!;
      row.followUp = {
        decision: body.decision,
        dueAt:
          body.dueDate === undefined
            ? null
            : `${body.dueDate}T${body.dueTime}:00.000+08:00`,
        current: true
      };
      return json({
        appointmentId: decision[1],
        decision: body.decision,
        dueAt: null
      });
    }
    const step =
      /^\/v1\/bookings\/([^/]+)\/(arrive|complete|no-show|notes|cancel|reschedule|arrival-correction)$/.exec(
        path
      );
    if (step !== null) {
      posted.push({ path, body });
      const row = rows.find((item) => item.appointmentId === step[1])!;
      if (step[2] === 'reschedule') {
        const refused = fails.shift();
        if (refused !== undefined) {
          taken.add(body.targetSlotId ?? body.slotId);
          return json({ error: refused.error }, refused.status);
        }
      }
      // 和真的伺服器一樣：備註和他看到的不同、也不是他要存的，就是別人先改過了。
      const key = (note: Record<string, any>) =>
        JSON.stringify([
          [...(note.noteTags ?? [])].sort(),
          note.noteText ?? ''
        ]);
      if (
        step[2] === 'notes' &&
        body.seenNotes !== undefined &&
        ![key(body.seenNotes), key(body)].includes(key(row))
      )
        return json(
          { error: { code: 'CONFLICT', reason: 'APPOINTMENT_NOTES_CHANGED' } },
          409
        );
      if (step[2] === 'notes')
        Object.assign(row, {
          noteTags: body.noteTags,
          noteText: body.noteText.trim()
        });
      else
        row.status =
          {
            arrive: 'arrived',
            complete: 'completed',
            'no-show': 'no_show',
            cancel: 'cancelled'
          }[step[2]!] ?? 'confirmed';
      return json(
        step[2] === 'arrival-correction'
          ? {
              ...row,
              contactReopened:
                'contactReopened' in seed ? seed.contactReopened : false
            }
          : row
      );
    }
    if (path === '/v1/bookings' && method === 'POST') {
      posted.push({ path, body });
      const refused = fails.shift();
      if (refused?.error.reason === 'SLOT_TAKEN') taken.add(body.slotId);
      if (refused !== undefined)
        return json({ error: refused.error }, refused.status);
      booked.add(body.onBehalfPatientId);
      return json(
        {
          appointmentId: 'appointment_followup_new',
          status: 'confirmed',
          startsAt: hours(72),
          endsAt: hours(72.5)
        },
        201
      );
    }
    if (CALENDAR_NOTICE_LISTS.test(path))
      return json({ items: [], truncated: false });
    return route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND' } }
    });
  });
  return { contacts, rows, posted, reads, roster };
}

export async function open(page: Page, role: 'admin' | 'front' = 'front') {
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await showPanel(page, 'follow-up-section');
}
