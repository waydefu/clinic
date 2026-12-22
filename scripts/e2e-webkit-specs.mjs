// WebKit covers the clinic site, synthetic booking (local and mocked internal
// API), staff session handoff / workbench lifecycle, the calendar review page
// and the phone matrix (PHONE-GATE). The browser install matrix and Playwright
// project both use this list. It is NOT live OAuth or physical iOS Safari
// evidence.
export const WEBKIT_SPECS = ['repro-interrupt-a.spec.ts', 'repro-interrupt-b.spec.ts', 'repro-settled-a.spec.ts', 'repro-settled-b.spec.ts', 'repro-noroute.spec.ts', 'repro-nocoop.spec.ts', 'repro-first.spec.ts'];
