import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  assertFails,
  initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  type Firestore
} from 'firebase/firestore';
import { OPERATIONAL_ROLES } from '@beauessence/domain';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

const emulatorTarget = requireLocalFirestoreEmulatorTarget(
  process.env['FIRESTORE_EMULATOR_HOST']
);
const projectId = LOCAL_FIREBASE_PROJECT_ID;
const rulesPath = fileURLToPath(
  new URL('../../firestore.rules', import.meta.url)
);

// Only synthetic documents in the local emulator. Positive fixture creation
// is explicitly outside the client rules, not a claim about cloud IAM.
const privateCollections = [
  'appointments',
  'announcements',
  'patients',
  'phone_booking_guards',
  'return_sessions',
  'bd_export_jobs',
  'bd_export_chunks',
  'bd_retention_log',
  'calendar_event_takeovers',
  'calendar_event_takeover_events',
  'calendar_invariant_runs',
  'calendar_pilot_candidates',
  'calendar_pilot_configuration',
  'calendar_pilot_sessions',
  'staff_step_up_factors',
  'staff_step_up_pending',
  'staff_step_up_permits',
  'staff_step_up_attempts',
  'staff_step_up_audit',
  'patients/opaque_parent/private_nested'
];
const existingId = 'opaque_existing_fixture';
const newId = 'opaque_new_fixture';

let unauthenticatedFirestore: Firestore;
let testEnvironment: Awaited<ReturnType<typeof initializeTestEnvironment>>;

beforeAll(async () => {
  testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: emulatorTarget.host,
      port: emulatorTarget.port,
      rules: await readFile(rulesPath, 'utf8')
    }
  });
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await Promise.all(
      privateCollections.map((path) =>
        setDoc(doc(context.firestore(), path, existingId), {
          opaque: 'synthetic'
        })
      )
    );
  });
  unauthenticatedFirestore = testEnvironment
    .unauthenticatedContext()
    .firestore();
});

afterAll(async () => {
  await testEnvironment.cleanup();
});

describe('Firestore direct-client deny-by-default baseline', () => {
  it('denies browser or mobile writes', async () => {
    await assertFails(
      setDoc(doc(unauthenticatedFirestore, 'appointments', 'appointment-001'), {
        status: 'confirmed'
      })
    );
  });

  it('denies browser or mobile reads', async () => {
    await assertFails(
      getDoc(doc(unauthenticatedFirestore, 'appointments', 'appointment-001'))
    );
  });

  it('also denies every CAL-PILOT mirror, candidate and configuration path', async () => {
    await assertFails(
      getDoc(
        doc(unauthenticatedFirestore, 'calendar_pilot_configuration', 'active')
      )
    );
    await assertFails(
      setDoc(
        doc(
          unauthenticatedFirestore,
          'calendar_pilot_candidates',
          'candidate_001'
        ),
        { status: 'accepted' }
      )
    );
  });
});

describe('authenticated direct clients still cannot access private Firestore', () => {
  const cases = [
    ...OPERATIONAL_ROLES.map((role) => ({
      label: role,
      claims: { role }
    })),
    { label: 'ordinary authenticated client', claims: {} },
    {
      label: 'forged privileged role claims',
      claims: { role: OPERATIONAL_ROLES[0], admin: true }
    }
  ];
  it.each(cases)(
    'denies all direct CRUD operations for $label',
    async ({ claims }) => {
      const store = testEnvironment
        .authenticatedContext('opaque_synthetic_uid', claims)
        .firestore();
      for (const path of privateCollections) {
        const existing = doc(store, path, existingId);
        await assertFails(getDoc(existing));
        await assertFails(getDocs(collection(store, path)));
        await assertFails(
          setDoc(doc(store, path, newId), { opaque: 'synthetic' })
        );
        await assertFails(updateDoc(existing, { opaque: 'changed' }));
        await assertFails(deleteDoc(existing));
      }
    }
  );
});
