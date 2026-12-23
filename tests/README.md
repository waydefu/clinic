# Cross-Package Tests

`tests/firestore/security-rules.test.ts` runs only with Firebase Local Emulator
Suite and proves that direct browser/mobile Firestore reads and writes fail.

Run it with `pnpm test:rules`. Test fixtures must use synthetic opaque
identifiers only; never use patient, appointment, payroll, Calendar or NAS data
from clinic operations.

The same command runs server-transaction suites for booking, appointment
transitions and outbox processing. Booking coverage includes same-slot
contention and same-patient/different-slot contention through
`patient_booking_guards`; losing attempts must leave no partial appointment,
slot, guard, audit, outbox or idempotency write.

The transaction suites parse persisted audit documents through
`AuditEventV2Schema`, assert privacy-minimised before/after states, and prove an
existing audit event is not overwritten: its create conflict rolls back every
sibling write.

## Phone matrix (PHONE-GATE) and CI fonts

`tests/e2e/phone-matrix.spec.ts` walks the booking page, the workbench and the
calendar review page through their state list (`docs/design/art-layout-standard.md`
§4.3) at 320×568, 390×664, 390×844, 600×900, 1024×768 and 667×375, in Chromium
and WebKit (CI jobs `e2e-phone-*`), and measures six checks in every cell. A cell
that passes is asserted to pass. A cell that does not yet pass is registered in
`tests/e2e/support/phone-matrix-debt.json` (NOT_YET) with its owning package,
date and the exact findings; the matrix asserts it still fails in exactly that
way. A partial or full fix turns the matrix red until the entry is updated or
removed, and a new kind of finding in a registered cell turns it red too.
States of §4.3 the matrix cannot reach yet are listed as NOT_RUN, with owner, in
the spec header: the booking page "loading" state (E3) and the workbench
business section (W2 or later).

Layout numbers depend on fonts. The GitHub Ubuntu runner resolves `sans-serif`
and `system-ui` to DejaVu Sans, whose digits are wider than the Noto CJK default
on a local PRoot machine, so a row that fits locally can overflow by 7–20px on
CI. `FONTCONFIG_FILE="$PWD/tests/support/ci-fonts.conf"` (absolute path; the
browsers inherit it) switches only Latin letters and digits to DejaVu Sans; CJK
text locally still renders in Noto CJK, so CI remains the reference.
`node scripts/phone-matrix-measure.mjs` runs the matrix with that configuration
by default and prints every cell's measurements (`--project=webkit`,
`--grep=<pattern>`, `--system-fonts`). It launches browsers; on a
memory-constrained machine run one `--project` at a time.
