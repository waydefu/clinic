import {
  FREE_PROJECTED_STATUSES,
  DomainError,
  resolveEffectiveFollowUpState
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import {
  actionForStatus,
  resolveFollowUpReminderProjection as resolveReminder,
  shouldProjectFollowUpReminder
} from './outbox-processor.js';

describe('actionForStatus', () => {
  it('upserts the live projection statuses', () => {
    expect(actionForStatus('confirmed')).toBe('upsert');
    expect(actionForStatus('arrived')).toBe('upsert');
    expect(actionForStatus('completed')).toBe('upsert');
    // Kept on the calendar as free events, never deleted.
    expect(actionForStatus('cancelled')).toBe('upsert');
    expect(actionForStatus('no_show')).toBe('upsert');
    expect(actionForStatus('cancellation_requested')).toBe('upsert');
    expect(actionForStatus('follow_up_required')).toBe('upsert');
  });

  it('cancels only a deleted record and finished reminders', () => {
    expect(actionForStatus('deleted')).toBe('cancel');
    expect(actionForStatus('follow_up_not_required')).toBe('cancel');
    expect(actionForStatus('follow_up_scheduled')).toBe('cancel');
  });

  // The inbound planner leaves every edit of these events alone as the
  // clinic's own projection; both sides must read the same list.
  it('keeps every status the inbound planner treats as a free event', () => {
    expect(FREE_PROJECTED_STATUSES).toEqual(['cancelled', 'no_show']);
    for (const status of FREE_PROJECTED_STATUSES)
      expect(actionForStatus(status)).toBe('upsert');
  });

  it('does not project an unscheduled follow-up entitlement as a Calendar appointment', () => {
    expect(
      shouldProjectFollowUpReminder({
        isFollowUpProjection: true,
        action: 'upsert',
        startsAt: ''
      })
    ).toBe(false);
    expect(
      shouldProjectFollowUpReminder({
        isFollowUpProjection: true,
        action: 'upsert',
        startsAt: '2030-01-02T04:15:00.000Z'
      })
    ).toBe(true);
    expect(
      shouldProjectFollowUpReminder({
        isFollowUpProjection: true,
        action: 'cancel',
        startsAt: ''
      })
    ).toBe(true);
    expect(
      shouldProjectFollowUpReminder({
        isFollowUpProjection: false,
        action: 'upsert',
        startsAt: ''
      })
    ).toBe(true);
  });

  it('refuses unknown status instead of cancelling the calendar event', () => {
    expect(() => actionForStatus('unknown')).toThrow(DomainError);
    expect(() => actionForStatus('not_a_status')).toThrow(
      /unknown appointment status/
    );
  });
});

describe('resolveFollowUpReminderProjection', () => {
  const DUE = '2030-03-05T06:45:00.000Z';
  const resolveFollowUpReminderProjection = (
    stored: Parameters<typeof resolveReminder>[0],
    entitlement = {
      sourceAppointmentId: 'source',
      state: { required: true, sourceAppointmentId: 'source' } as
        Readonly<Record<string, unknown>> | undefined
    }
  ) =>
    resolveReminder(stored, {
      sourceAppointmentId: entitlement.sourceAppointmentId,
      state: resolveEffectiveFollowUpState(
        entitlement.state,
        'patient',
        typeof entitlement.state?.['activeFollowUpAppointmentId'] === 'string'
          ? {
              patientId: 'patient',
              bookingKind: 'follow_up',
              status: 'confirmed'
            }
          : undefined
      )
    });

  it('cancels when the decision document no longer exists', () => {
    const resolved = resolveFollowUpReminderProjection(undefined);
    expect(resolved).toEqual({
      projectionStatus: 'follow_up_not_required',
      startsAt: ''
    });
    expect(actionForStatus(resolved.projectionStatus)).toBe('cancel');
  });

  it('cancels a not_required decision whatever due date it still carries', () => {
    const resolved = resolveFollowUpReminderProjection({
      decision: 'not_required',
      dueAt: DUE
    });
    expect(resolved).toEqual({
      projectionStatus: 'follow_up_not_required',
      startsAt: ''
    });
  });

  it('upserts a required decision at the stored due date', () => {
    const resolved = resolveFollowUpReminderProjection({
      decision: 'required',
      dueAt: DUE
    });
    expect(resolved).toEqual({
      projectionStatus: 'follow_up_required',
      startsAt: DUE
    });
    expect(actionForStatus(resolved.projectionStatus)).toBe('upsert');
  });

  it.each([
    {
      required: true,
      sourceAppointmentId: 'source',
      activeFollowUpAppointmentId: 'active'
    },
    { required: false, sourceAppointmentId: 'source' },
    { required: true, sourceAppointmentId: 'newer' }
  ])('cancels an old required job when current entitlement is %j', (state) => {
    expect(
      resolveFollowUpReminderProjection(
        { decision: 'required', dueAt: DUE },
        { sourceAppointmentId: 'source', state }
      )
    ).toEqual({ projectionStatus: 'follow_up_not_required', startsAt: '' });
  });

  it('reprojects current required entitlement when the scheduled job itself is stale', () => {
    expect(
      resolveFollowUpReminderProjection(
        { decision: 'required', dueAt: DUE },
        {
          sourceAppointmentId: 'source',
          state: { required: true, sourceAppointmentId: 'source' }
        }
      )
    ).toEqual({ projectionStatus: 'follow_up_required', startsAt: DUE });
  });

  it('cancels a historical required decision when the entitlement row is missing', () => {
    expect(
      resolveFollowUpReminderProjection(
        { decision: 'required', dueAt: DUE },
        { sourceAppointmentId: 'source', state: undefined }
      )
    ).toEqual({ projectionStatus: 'follow_up_not_required', startsAt: '' });
  });

  it('does not guess or delete a reminder when current entitlement is unreadable', () => {
    expect(() =>
      resolveFollowUpReminderProjection(
        { decision: 'required', dueAt: DUE },
        {
          sourceAppointmentId: 'source',
          state: { required: 'yes' }
        }
      )
    ).toThrow(/entitlement is unreadable/);
  });

  it('cancels a dated projection when the current required decision has no due date', () => {
    for (const dueAt of [null, undefined]) {
      const resolved = resolveFollowUpReminderProjection({
        decision: 'required',
        dueAt
      });
      expect(resolved).toEqual({
        projectionStatus: 'follow_up_not_required',
        startsAt: ''
      });
      expect(
        shouldProjectFollowUpReminder({
          isFollowUpProjection: true,
          action: actionForStatus(resolved.projectionStatus),
          startsAt: resolved.startsAt
        })
      ).toBe(true);
    }
  });

  it('refuses an unreadable decision or due date instead of guessing', () => {
    expect(() => resolveFollowUpReminderProjection({})).toThrow(DomainError);
    expect(() =>
      resolveFollowUpReminderProjection({ decision: 'maybe', dueAt: DUE })
    ).toThrow(/decision is unreadable/);
    expect(() =>
      resolveFollowUpReminderProjection({ decision: 'required', dueAt: 12345 })
    ).toThrow(/due date is unreadable/);
    expect(() =>
      resolveFollowUpReminderProjection({
        decision: 'required',
        dueAt: '2030-02-31T00:00:00.000Z'
      })
    ).toThrow(DomainError);
  });
});
