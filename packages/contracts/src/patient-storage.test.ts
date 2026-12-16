import { describe, expect, it } from 'vitest';

import {
  PatientLookupRecordSchema,
  PatientRecordSchema,
  ReturnSessionRecordSchema
} from './patient-storage.js';

const NOW = '2030-01-02T00:00:00.000Z';
const patient = {
  patientId: 'pt_synthetic',
  name: 'Synthetic Person',
  phoneDigits: '0900000000',
  birthMonthDay: '--01-02',
  createdAt: NOW,
  updatedAt: NOW
};
const lookup = { patientIds: ['pt_synthetic'], createdAt: NOW, updatedAt: NOW };
const session = {
  patientId: 'pt_synthetic',
  createdAt: NOW,
  expiresAt: NOW,
  purgeAt: { toMillis: () => 1 }
};

describe.each([
  ['patient', PatientRecordSchema, patient, undefined, { name: 7 }],
  [
    'lookup',
    PatientLookupRecordSchema,
    lookup,
    'patientIds',
    { patientIds: 'pt_synthetic' }
  ],
  [
    'return session',
    ReturnSessionRecordSchema,
    session,
    'expiresAt',
    { expiresAt: 'tomorrow' }
  ]
] as const)('%s record', (_label, schema, current, required, wrongType) => {
  it('reads a current document and keeps unknown fields', () => {
    const parsed = schema.parse({ ...current, extra: 1 });
    expect(parsed).toMatchObject({ ...current, extra: 1 });
  });

  it('reads a legacy document without schemaVersion', () => {
    expect(schema.safeParse(current).success).toBe(true);
  });

  it('rejects a missing required field', () => {
    if (required === undefined) {
      expect(schema.safeParse({}).success).toBe(true);
      return;
    }
    const { [required]: _omitted, ...rest } = current as Record<
      string,
      unknown
    >;
    expect(schema.safeParse(rest).success).toBe(false);
  });

  it('rejects a wrong type', () => {
    expect(schema.safeParse({ ...current, ...wrongType }).success).toBe(false);
  });

  it('accepts schemaVersion 1 and rejects an unknown one', () => {
    expect(schema.safeParse({ ...current, schemaVersion: 1 }).success).toBe(
      true
    );
    expect(schema.safeParse({ ...current, schemaVersion: 99 }).success).toBe(
      false
    );
  });
});

describe('optional shapes', () => {
  it('reads a session written before purgeAt existed', () => {
    const { purgeAt: _purgeAt, ...legacy } = session;
    expect(ReturnSessionRecordSchema.safeParse(legacy).success).toBe(true);
  });

  it('rejects a purgeAt that is not a Timestamp', () => {
    expect(
      ReturnSessionRecordSchema.safeParse({ ...session, purgeAt: '2030' })
        .success
    ).toBe(false);
  });

  it('reads an archived patient and rejects a non-id candidate', () => {
    expect(
      PatientRecordSchema.safeParse({ ...patient, archivedAt: NOW }).success
    ).toBe(true);
    expect(
      PatientLookupRecordSchema.safeParse({ patientIds: ['a/b'] }).success
    ).toBe(false);
  });
});
