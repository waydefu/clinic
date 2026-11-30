import { Timestamp } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS,
  InMemoryPatientDirectory,
  returnSessionPurgeAt
} from './patient-directory.js';

// A05 / NEW-05 (SOL-TTL). `expiresAt` stays the ISO string the service checks;
// it alone decides whether a return session can be used, however late any TTL
// deletion runs. `purgeAt` is the typed field a Firestore TTL policy can act on,
// set to the decided retention (the row stays 24 hours after expiry).

const NOW = '2030-03-01T01:00:00.000Z';
const EXPIRES_AT = '2030-03-01T01:15:00.000Z';
const HOUR_MS = 60 * 60 * 1000;

describe('returnSessionPurgeAt', () => {
  it('is a Firestore Timestamp 24 hours after the session expiry', () => {
    const purgeAt = returnSessionPurgeAt(EXPIRES_AT);
    expect(purgeAt).toBeInstanceOf(Timestamp);
    expect(purgeAt.toMillis()).toBe(Date.parse(EXPIRES_AT) + 24 * HOUR_MS);
    expect(purgeAt.toMillis()).toBeGreaterThan(Date.parse(EXPIRES_AT));
  });

  it.each(['', 'not-a-time', '2030-03-01', '2030-03-01T01:15:00+08:00'])(
    'refuses a missing or malformed expiry (%j) instead of guessing one',
    (expiresAt) => {
      expect(() => returnSessionPurgeAt(expiresAt)).toThrow();
    }
  );
});

describe('return session expiry does not depend on TTL deletion', () => {
  function setup() {
    const directory = new InMemoryPatientDirectory();
    directory.patients.set('patient_ttl_001', { name: '合成患者甲' });
    directory.sessions.set('rs_ttl_001', {
      patientId: 'patient_ttl_001',
      expiresAt: EXPIRES_AT
    });
    return directory;
  }

  it('is usable until the expiry instant and unusable at and after it', async () => {
    const directory = setup();
    await expect(directory.readReturnSession('rs_ttl_001', NOW)).resolves.toBe(
      'patient_ttl_001'
    );
    await expect(
      directory.readReturnSession('rs_ttl_001', '2030-03-01T01:14:59.999Z')
    ).resolves.toBe('patient_ttl_001');
    for (const now of [
      EXPIRES_AT,
      '2030-03-01T01:15:00.001Z',
      // The row would still exist inside the 24-hour retention; it is dead.
      '2030-03-01T09:00:00.000Z'
    ])
      await expect(
        directory.readReturnSession('rs_ttl_001', now)
      ).resolves.toBeUndefined();
  });

  it.each([
    undefined,
    '',
    'not-a-time',
    '2030-03-01T01:15:00+08:00',
    1900000000
  ])(
    'treats a missing or malformed expiresAt (%j) as unusable',
    async (expiresAt) => {
      const directory = setup();
      directory.sessions.set('rs_ttl_bad', {
        patientId: 'patient_ttl_001',
        expiresAt: expiresAt as unknown as string
      });
      await expect(
        directory.readReturnSession('rs_ttl_bad', NOW)
      ).resolves.toBeUndefined();
    }
  );

  it.each([
    '../patients/patient_ttl_001',
    'a/b',
    '',
    'x'.repeat(129),
    'é',
    'a b'
  ])(
    'answers unknown for a non-opaque session id (%j) without using it as a path',
    async (sessionId) => {
      const directory = setup();
      await expect(
        directory.readReturnSession(sessionId, NOW)
      ).resolves.toBeUndefined();
    }
  );
});

describe('FirestorePatientDirectory.readReturnSession', () => {
  it.each(['../patients/patient_ttl_001', 'a/b', '', 'x'.repeat(129), 'é'])(
    'does not build a document path from a non-opaque id (%j)',
    async (sessionId) => {
      const doc = vi.fn(() => {
        throw new Error('a document path was built from untrusted text');
      });
      const directory = new FirestorePatientDirectory({
        collection: () => ({ doc })
      } as unknown as Firestore);

      await expect(
        directory.readReturnSession(sessionId, NOW)
      ).resolves.toBeUndefined();
      expect(doc).not.toHaveBeenCalled();
    }
  );
});

describe('return-session persisted patient identity admission', () => {
  const malformedPatientIds = [
    'a/sub/b',
    '/appointments/opaque',
    '',
    'a b',
    'a\n',
    'é',
    'x'.repeat(129),
    123,
    null
  ];

  it.each(malformedPatientIds)(
    'never constructs a patient path from a malformed stored identity (%j)',
    async (patientId) => {
      const sessionDoc = vi.fn(() => ({
        get: () =>
          Promise.resolve({
            exists: true,
            data: () => ({ patientId, expiresAt: EXPIRES_AT })
          })
      }));
      const patientDoc = vi.fn(() => {
        throw new Error('Patient path must not be built for the corrupt row.');
      });
      const collection = vi.fn((name: string) => ({
        doc:
          name === PATIENT_COLLECTIONS.returnSessions ? sessionDoc : patientDoc
      }));
      const directory = new FirestorePatientDirectory({
        collection
      } as unknown as Firestore);
      await expect(
        directory.readReturnSession('rs_ttl_001', NOW)
      ).resolves.toBeUndefined();
      expect(collection).toHaveBeenCalledExactlyOnceWith(
        PATIENT_COLLECTIONS.returnSessions
      );
      expect(sessionDoc).toHaveBeenCalledExactlyOnceWith('rs_ttl_001');
      expect(patientDoc).not.toHaveBeenCalled();
    }
  );

  it.each(malformedPatientIds)(
    'refuses malformed identities even when a corrupt in-memory patient map has that key (%j)',
    async (patientId) => {
      const directory = new InMemoryPatientDirectory();
      directory.patients.set(patientId as string, { name: '合成患者甲' });
      directory.sessions.set('rs_ttl_001', {
        patientId: patientId as string,
        expiresAt: EXPIRES_AT
      });
      await expect(
        directory.readReturnSession('rs_ttl_001', NOW)
      ).resolves.toBeUndefined();
    }
  );

  it.each([
    {
      exists: true,
      data: { name: '合成患者甲' },
      expected: 'patient_opaque_001'
    },
    { exists: true, data: { archivedAt: NOW }, expected: undefined },
    { exists: false, data: undefined, expected: undefined }
  ])(
    'keeps the live-patient boundary for a valid opaque identity (%j)',
    async ({ exists, data, expected }) => {
      const patientDoc = vi.fn(() => ({
        get: () => Promise.resolve({ exists, data: () => data })
      }));
      const collection = vi.fn((name: string) => ({
        doc:
          name === PATIENT_COLLECTIONS.returnSessions
            ? () => ({
                get: () =>
                  Promise.resolve({
                    exists: true,
                    data: () => ({
                      patientId: 'patient_opaque_001',
                      expiresAt: EXPIRES_AT
                    })
                  })
              })
            : patientDoc
      }));
      const directory = new FirestorePatientDirectory({
        collection
      } as unknown as Firestore);
      await expect(
        directory.readReturnSession('rs_ttl_001', NOW)
      ).resolves.toBe(expected);
      expect(patientDoc).toHaveBeenCalledExactlyOnceWith('patient_opaque_001');
    }
  );
});
