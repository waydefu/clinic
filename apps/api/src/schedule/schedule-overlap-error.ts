import {
  DomainError,
  overlappingExtraOpenDates,
  taipeiCalendarDate,
  type SchedulePublicationRequest
} from '@beauessence/domain';

import { DomainReasonError } from '../platform/errors/api-error.js';

const LISTED_LIMIT = 5;
const WEEKDAYS = '日一二三四五六';

// Extra openings may be set for next year: another year is spelled out.
function dayLabel(date: string, today: string): string {
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  const [year, month, day] = date.split('-');
  return `${date.slice(0, 4) === today.slice(0, 4) ? '' : `${year}/`}${month}/${day}（${weekday}）`;
}

/**
 * Turns the domain's bare "extra hours overlap the weekly hours" refusal into
 * one that names the dates. Dates only: nothing about a patient is read here.
 * An overlap inside the weekly hours has no date and keeps the fixed message.
 */
export function explainScheduleOverlap(
  error: unknown,
  request: Pick<SchedulePublicationRequest, 'draft' | 'requestedAt'>
): unknown {
  if (
    !(error instanceof DomainError) ||
    error.code !== 'SCHEDULE_INTERVALS_OVERLAP'
  )
    return error;
  const today = taipeiCalendarDate(request.requestedAt);
  const dates = overlappingExtraOpenDates(request.draft, today);
  if (dates.length === 0) return error;
  const listed = dates
    .slice(0, LISTED_LIMIT)
    .map((date) => dayLabel(date, today))
    .join('、');
  return new DomainReasonError(
    error.code,
    error.message,
    'SCHEDULE_INTERVALS_OVERLAP',
    `${listed}${dates.length > LISTED_LIMIT ? `等 ${dates.length} 天` : ''}的加開時段和平常的營業時間重疊，請調整後再發布。`
  );
}

/** The calendar page's wording: where to fix it before adopting. */
export function explainCalendarOverlap(error: unknown): unknown {
  if (
    !(error instanceof DomainReasonError) ||
    error.reason !== 'SCHEDULE_INTERVALS_OVERLAP' ||
    error.detail === undefined
  )
    return error;
  return new DomainReasonError(
    error.code,
    error.message,
    error.reason,
    error.detail.replace(
      '請調整後再發布',
      '先到「營業時間」調整並發布，再回來採用'
    )
  );
}
