import { DomainError } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { DomainReasonError } from '../platform/errors/api-error.js';
import { explainCalendarOrphans } from './schedule-orphan-error.js';

describe('explainCalendarOrphans', () => {
  it('rewords the refusal for the calendar page and keeps the times', () => {
    const original = new DomainReasonError(
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      'x',
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      '有 2 筆預約落在要關閉的時段（01/05 10:00、01/05 10:30），請先改期或取消。'
    );
    const reworded = explainCalendarOrphans(original);
    expect(reworded).toBeInstanceOf(DomainReasonError);
    expect(reworded).toMatchObject({
      code: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      detail: '這段已有客人（01/05 10:00、01/05 10:30），先改期再採用。'
    });
  });

  it('passes any other error through', () => {
    const other = new DomainError('INVALID_VALUE', 'nope');
    expect(explainCalendarOrphans(other)).toBe(other);
  });
});
