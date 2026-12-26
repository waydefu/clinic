import { describe, expect, it } from 'vitest';

import { formatClinicAppointmentTitle } from './calendar-projection.js';
import {
  parseHandmadeTitle,
  planTakeoverEligibility,
  planTakeoverProbe,
  planTakeoverWork,
  takeoverClaimId,
  type TakeoverEligibilityInput
} from './calendar-takeover.node.js';
import { isPatientBirthMonthDay } from './patient-identity.js';

const SLOT = '2030-01-02T04:00:00.000Z';
const SLOT_END = '2030-01-02T04:30:00.000Z';

function input(
  overrides: {
    candidate?: Partial<TakeoverEligibilityInput['candidate']>;
    mirror?: Partial<NonNullable<TakeoverEligibilityInput['mirror']>> | null;
    alreadyClaimed?: boolean;
    slotStartsAt?: string;
  } = {}
): TakeoverEligibilityInput {
  return {
    candidate: {
      kind: 'unmatched',
      status: 'unmatched',
      sourceId: 'source_alpha',
      sourceVersion: 3,
      expectedEtag: 'etag_one',
      startsAt: SLOT,
      endsAt: SLOT_END,
      ...overrides.candidate
    },
    activeSource: { sourceId: 'source_alpha', version: 3 },
    mirror:
      overrides.mirror === null
        ? undefined
        : {
            sourceId: 'source_alpha',
            sourceVersion: 3,
            etag: 'etag_one',
            externalEventId: 'event_alpha',
            externalStatus: 'confirmed',
            linkId: undefined,
            ...overrides.mirror
          },
    slotStartsAt: overrides.slotStartsAt ?? SLOT,
    alreadyClaimed: overrides.alreadyClaimed ?? false
  };
}

describe('planTakeoverEligibility', () => {
  it('accepts an open unmatched event that is exactly the slot', () => {
    expect(planTakeoverEligibility(input())).toEqual({
      eligible: true,
      externalEventId: 'event_alpha',
      etagAtLink: 'etag_one'
    });
  });

  it.each([
    ['not unmatched kind', { candidate: { kind: 'update_appointment' } }],
    ['already decided', { candidate: { status: 'accepted' } }],
    ['a pending candidate', { candidate: { status: 'pending' } }]
  ])('refuses %s as candidate_not_open', (_name, overrides) => {
    expect(planTakeoverEligibility(input(overrides))).toEqual({
      eligible: false,
      reason: 'candidate_not_open'
    });
  });

  it('refuses a candidate of an older source generation', () => {
    expect(
      planTakeoverEligibility(input({ candidate: { sourceVersion: 2 } }))
    ).toEqual({ eligible: false, reason: 'source_changed' });
    expect(
      planTakeoverEligibility(input({ candidate: { sourceId: 'source_beta' } }))
    ).toEqual({ eligible: false, reason: 'source_changed' });
  });

  it.each([
    ['no stored event', { mirror: null }],
    ['an edited event (etag moved)', { mirror: { etag: 'etag_two' } }],
    ['another source copy', { mirror: { sourceId: 'source_beta' } }]
  ])('refuses %s as event_changed', (_name, overrides) => {
    expect(planTakeoverEligibility(input(overrides))).toEqual({
      eligible: false,
      reason: 'event_changed'
    });
  });

  it('refuses a deleted event', () => {
    expect(
      planTakeoverEligibility(
        input({ mirror: { externalStatus: 'cancelled' } })
      )
    ).toEqual({ eligible: false, reason: 'event_cancelled' });
  });

  it('refuses an event another record already uses', () => {
    expect(
      planTakeoverEligibility(input({ mirror: { linkId: 'closure_alpha' } }))
    ).toEqual({ eligible: false, reason: 'event_in_use' });
  });

  it('refuses an event without a timed range (all-day)', () => {
    expect(
      planTakeoverEligibility(
        input({ candidate: { startsAt: null, endsAt: null } })
      )
    ).toEqual({ eligible: false, reason: 'no_time' });
  });

  it.each([
    ['another start', { candidate: { startsAt: '2030-01-02T04:30:00.000Z' } }],
    ['a longer event', { candidate: { endsAt: '2030-01-02T05:00:00.000Z' } }],
    ['another slot', { slotStartsAt: '2030-01-02T05:00:00.000Z' }]
  ])('refuses %s as time_differs (O10)', (_name, overrides) => {
    expect(planTakeoverEligibility(input(overrides))).toEqual({
      eligible: false,
      reason: 'time_differs'
    });
  });

  it('refuses an event id that cannot be a document or URL part', () => {
    expect(
      planTakeoverEligibility(input({ mirror: { externalEventId: 'a/b' } }))
    ).toEqual({ eligible: false, reason: 'event_id_unsupported' });
  });

  it('refuses an event somebody already took over', () => {
    expect(planTakeoverEligibility(input({ alreadyClaimed: true }))).toEqual({
      eligible: false,
      reason: 'already_taken_over'
    });
  });
});

describe('takeoverClaimId', () => {
  it('is stable per event and differs by source or event', () => {
    const id = takeoverClaimId('source_alpha', 'event_alpha');
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(takeoverClaimId('source_alpha', 'event_alpha')).toBe(id);
    expect(takeoverClaimId('source_beta', 'event_alpha')).not.toBe(id);
    expect(takeoverClaimId('source_alpha', 'event_beta')).not.toBe(id);
  });
});

describe('planTakeoverWork', () => {
  it.each([
    ['pending', 'upsert', 'take_over'],
    ['taken_over', 'upsert', 'update'],
    ['manual_required', 'upsert', 'none'],
    ['released', 'upsert', 'none'],
    ['taken_over', 'remove', 'remove'],
    ['pending', 'remove', 'remove'],
    ['manual_required', 'remove', 'remove'],
    ['released', 'remove', 'none']
  ] as const)('%s + %s -> %s', (state, intent, step) => {
    expect(planTakeoverWork(state, intent)).toBe(step);
  });
});

describe('planTakeoverProbe', () => {
  const found = (over: Record<string, unknown> = {}) =>
    ({
      kind: 'found',
      etag: '"e_now"',
      recurring: false,
      allDay: false,
      ours: false,
      ...over
    }) as const;
  const base = {
    etagAtLink: '"e_link"',
    lastEtag: '"e_last"',
    linkState: 'taken_over' as const
  };

  it('first write is guarded by the etag seen at approval, not the latest', () => {
    expect(
      planTakeoverProbe({ ...base, step: 'take_over', probe: found() })
    ).toEqual({ action: 'patch', ifMatch: '"e_link"' });
  });

  it('first write continues from our own marker with the etag just read', () => {
    expect(
      planTakeoverProbe({
        ...base,
        step: 'take_over',
        probe: found({ ours: true })
      })
    ).toEqual({ action: 'patch', ifMatch: '"e_now"' });
  });

  it('asks for a person on a recurring or all-day event, writing nothing', () => {
    for (const step of ['take_over', 'update'] as const)
      for (const flag of ['recurring', 'allDay']) {
        expect(
          planTakeoverProbe({
            ...base,
            step,
            probe: found({ [flag]: true, ours: step === 'update' })
          })
        ).toEqual({ action: 'manual', reason: 'recurring_or_all_day' });
      }
  });

  it('a missing event is manual on the first write and released later', () => {
    expect(
      planTakeoverProbe({
        ...base,
        step: 'take_over',
        probe: { kind: 'not_found' }
      })
    ).toEqual({ action: 'manual', reason: 'event_gone' });
    for (const step of ['update', 'remove'] as const)
      expect(
        planTakeoverProbe({ ...base, step, probe: { kind: 'not_found' } })
      ).toEqual({ action: 'release' });
  });

  it('updates only an event that still carries our marker', () => {
    expect(
      planTakeoverProbe({
        ...base,
        step: 'update',
        probe: found({ ours: true })
      })
    ).toEqual({ action: 'patch', ifMatch: '"e_now"' });
    expect(
      planTakeoverProbe({ ...base, step: 'update', probe: found() })
    ).toEqual({ action: 'manual', reason: 'not_ours' });
  });

  it('deletes only our event, guarded by the etag just read', () => {
    expect(
      planTakeoverProbe({
        ...base,
        step: 'remove',
        probe: found({ ours: true })
      })
    ).toEqual({ action: 'delete', ifMatch: '"e_now"' });
    expect(
      planTakeoverProbe({ ...base, step: 'remove', probe: found() })
    ).toEqual({ action: 'manual', reason: 'not_ours' });
  });

  it('removes our event even when staff made it all-day: it is still one cell', () => {
    expect(
      planTakeoverProbe({
        ...base,
        step: 'remove',
        probe: found({ ours: true, allDay: true })
      })
    ).toEqual({ action: 'delete', ifMatch: '"e_now"' });
  });

  it('never removes an event staff made recurring', () => {
    const probe = found({ ours: true, recurring: true });
    for (const linkState of ['pending', 'taken_over'] as const)
      expect(
        planTakeoverProbe({ ...base, linkState, step: 'remove', probe })
      ).toEqual({ action: 'manual', reason: 'delete_blocked' });
    // A notice about something else does not ask staff to delete it; the one
    // that does is written once.
    for (const [manualReason, decision] of [
      ['recurring_or_all_day', { action: 'manual', reason: 'delete_blocked' }],
      ['delete_blocked', { action: 'none' }]
    ] as const)
      expect(
        planTakeoverProbe({
          ...base,
          linkState: 'manual_required',
          manualReason,
          step: 'remove',
          probe
        })
      ).toEqual(decision);
  });

  it('removing for a manual_required link deletes our event or writes nothing', () => {
    const flagged = { ...base, linkState: 'manual_required' as const };
    expect(
      planTakeoverProbe({
        ...flagged,
        step: 'remove',
        probe: found({ ours: true })
      })
    ).toEqual({ action: 'delete', ifMatch: '"e_now"' });
    expect(
      planTakeoverProbe({ ...flagged, step: 'remove', probe: found() })
    ).toEqual({ action: 'none' });
    expect(
      planTakeoverProbe({
        ...flagged,
        step: 'remove',
        probe: { kind: 'not_found' }
      })
    ).toEqual({ action: 'release' });
  });

  describe('removing for a link still pending (the write may have landed unrecorded)', () => {
    const pending = {
      ...base,
      lastEtag: undefined,
      linkState: 'pending' as const
    };

    it('deletes our event with the etag just read', () => {
      expect(
        planTakeoverProbe({
          ...pending,
          step: 'remove',
          probe: found({ ours: true })
        })
      ).toEqual({ action: 'delete', ifMatch: '"e_now"' });
    });

    it('leaves an event we never wrote and says so', () => {
      expect(
        planTakeoverProbe({ ...pending, step: 'remove', probe: found() })
      ).toEqual({ action: 'manual', reason: 'never_taken_over' });
    });

    it('gives the link up when the event is gone', () => {
      expect(
        planTakeoverProbe({
          ...pending,
          step: 'remove',
          probe: { kind: 'not_found' }
        })
      ).toEqual({ action: 'release' });
    });
  });
});

describe('parseHandmadeTitle', () => {
  it('reads back what formatClinicAppointmentTitle writes', () => {
    const title = formatClinicAppointmentTitle({
      bookingKind: 'initial',
      itemId: 'service_snoring',
      name: '合成患者甲',
      phoneDigits: '0900000000',
      birthMonthDay: '--05-20'
    });
    expect(title).toBe('止鼾初診/合成患者甲0900000000 0520');
    expect(parseHandmadeTitle(title)).toEqual({
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      name: '合成患者甲',
      phoneDigits: '0900000000',
      birthMonthDay: '--05-20'
    });
  });

  it('reads a follow-up, an aesthetic item, a missing item and a note', () => {
    expect(
      parseHandmadeTitle('醫美回診/合成患者乙0900000001 1231/備註')
    ).toEqual({
      bookingKind: 'follow_up',
      serviceId: 'service_aesthetic',
      name: '合成患者乙',
      phoneDigits: '0900000001',
      birthMonthDay: '--12-31'
    });
    expect(parseHandmadeTitle('初診/合成患者丙0900000002 0101')).toEqual({
      bookingKind: 'initial',
      name: '合成患者丙',
      phoneDigits: '0900000002',
      birthMonthDay: '--01-01'
    });
  });

  it('reads a copied follow-up reminder like the booking it becomes', () => {
    const title = '止鼾回診/合成患者甲0900000000 0520';
    expect(parseHandmadeTitle(`待約｜${title}`)).toEqual(
      parseHandmadeTitle(title)
    );
    expect(parseHandmadeTitle(title)).toBeDefined();
  });

  it.each([
    'meeting with the vendor',
    '',
    '止鼾初診/合成患者甲 0520',
    '止鼾初診/合成患者甲0900000000 1332',
    '止鼾初診/合成患者甲0900000000 0230',
    '取消｜止鼾初診/合成患者甲0900000000 0520',
    '未到｜止鼾初診/合成患者甲0900000000 0520',
    '爽約｜止鼾初診/合成患者甲0900000000 0520',
    '待約｜取消｜止鼾初診/合成患者甲0900000000 0520',
    '止鼾初診/0900000000 0520'
  ])('gives nothing for %j', (title) => {
    expect(parseHandmadeTitle(title)).toBeUndefined();
  });

  // The workbench drops a pre-fill whose birthday fails isPatientBirthMonthDay,
  // and then the button does nothing: both must accept exactly the same dates.
  it('hands out exactly the birthdays the booking form accepts', () => {
    const two = (value: number) => String(value).padStart(2, '0');
    let accepted = 0;
    for (let month = 0; month <= 13; month += 1)
      for (let day = 0; day <= 32; day += 1) {
        const monthDay = `--${two(month)}-${two(day)}`;
        const parsed = parseHandmadeTitle(
          `初診/合成患者甲0900000000 ${two(month)}${two(day)}`
        );
        expect(parsed?.birthMonthDay, monthDay).toBe(
          isPatientBirthMonthDay(monthDay) ? monthDay : undefined
        );
        if (parsed !== undefined) accepted += 1;
      }
    expect(accepted).toBe(366);
  });

  it('gives nothing for a value that is not text', () => {
    expect(parseHandmadeTitle(undefined)).toBeUndefined();
    expect(parseHandmadeTitle(42)).toBeUndefined();
  });
});
