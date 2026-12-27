// WebKit covers the clinic site, synthetic booking (local and mocked internal
// API), staff session handoff / workbench lifecycle, the calendar review page
// and the phone matrix (PHONE-GATE). The browser install matrix and Playwright
// project both use this list. It is NOT live OAuth or physical iOS Safari
// evidence.
export const WEBKIT_SPECS = [
  'clinic-site.spec.ts',
  'patient-booking.spec.ts',
  'internal-test-booking.spec.ts',
  'booking-complete-result.spec.ts',
  'legacy-login-flash.spec.ts',
  'signin.spec.ts',
  'session-resume.spec.ts',
  'week-calendar.spec.ts',
  'workbench-lifecycle.spec.ts',
  'workbench-booking.spec.ts',
  'workbench-followup.spec.ts',
  'calendar-pilot-correction.spec.ts',
  'calendar-steps.spec.ts',
  'phone-matrix.spec.ts',
  'workbench-look-tail.spec.ts',
  'scroll-place.spec.ts',
  'scroll-glide.spec.ts',
  'workbench-phrases.spec.ts',
  'workbench-press.spec.ts',
  'workbench-own-write.spec.ts'
];
