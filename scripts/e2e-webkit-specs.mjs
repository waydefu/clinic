// WebKit covers the clinic site, synthetic booking (local and mocked internal
// API), and staff session handoff / workbench lifecycle. The browser install
// matrix and Playwright project both use this list. It is NOT live OAuth or
// physical iOS Safari evidence.
export const WEBKIT_SPECS = [
  'clinic-site.spec.ts',
  'patient-booking.spec.ts',
  'internal-test-booking.spec.ts',
  'legacy-login-flash.spec.ts',
  'workbench-lifecycle.spec.ts'
];
