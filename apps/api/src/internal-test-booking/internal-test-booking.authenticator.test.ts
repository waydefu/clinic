import { describe, expect, it, vi } from 'vitest';
import type { Auth } from 'firebase-admin/auth';

import { InternalTestBookingAuthenticator } from './internal-test-booking.authenticator.js';
import type { CalendarPilotSessionService } from '../auth/calendar-pilot-session.js';
import type { AuthenticatableRequest } from '../appointments/appointment.controller.js';
import type { PatientDirectoryPort } from '../patients/patient-directory.js';
import {
  AuthenticationRequiredError,
  DisabledAccountError
} from '../platform/errors/api-error.js';

function request(
  overrides: Partial<AuthenticatableRequest> = {}
): AuthenticatableRequest {
  return {
    method: 'POST',
    headers: {},
    ...overrides
  };
}

describe('InternalTestBookingAuthenticator', () => {
  it('lets accountless public booking through as an anonymous patient', async () => {
    const authenticator = new InternalTestBookingAuthenticator(
      {} as CalendarPilotSessionService,
      {} as Auth
    );
    for (const method of ['GET', 'POST'])
      await expect(
        authenticator.authenticate(request({ method }))
      ).resolves.toEqual({ actorId: 'anonymous', actorRole: 'patient' });
  });

  it('requires CSRF on staff reads and writes alike', async () => {
    const sessions = {
      authenticate: vi.fn(() =>
        Promise.resolve({
          actorId: 'staff_001',
          actorRole: 'front_desk' as const,
          sessionId: 'session_001'
        })
      ),
      assertCsrf: vi.fn(() => Promise.resolve())
    };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      {} as Auth
    );
    const cookie = { cookie: '__session=staff_cookie' };

    for (const method of ['GET', 'POST']) {
      sessions.assertCsrf.mockClear();
      await expect(
        authenticator.authenticate(request({ method, headers: cookie }))
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(sessions.assertCsrf).not.toHaveBeenCalled();

      const headers = { ...cookie, 'x-csrf-token': 'csrf_test' };
      await expect(
        authenticator.authenticate(request({ method, headers }))
      ).resolves.toEqual({ actorId: 'staff_001', actorRole: 'front_desk' });
      expect(sessions.assertCsrf).toHaveBeenCalledWith(
        'session_001',
        'csrf_test'
      );

      sessions.assertCsrf.mockRejectedValueOnce(
        new AuthenticationRequiredError()
      );
      await expect(
        authenticator.authenticate(request({ method, headers }))
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    }
  });

  it('carries the stored staff session usage class and nothing else from the session (MAINTAINER-USAGE-2026-12-15)', async () => {
    const sessions = {
      authenticate: vi.fn(() =>
        Promise.resolve({
          actorId: 'staff_001',
          actorRole: 'manager' as const,
          sessionId: 'session_001',
          usageClass: 'maintenance' as const
        })
      ),
      assertCsrf: vi.fn(() => Promise.resolve())
    };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      {} as Auth
    );

    await expect(
      authenticator.authenticate(
        request({
          headers: {
            cookie: '__session=staff_cookie',
            'x-csrf-token': 'csrf_test'
          }
        })
      )
    ).resolves.toEqual({
      actorId: 'staff_001',
      actorRole: 'manager',
      usageClass: 'maintenance'
    });
  });

  it('accepts a single valid return-patient session without trying other authentication', async () => {
    const readReturnSession = vi.fn(() =>
      Promise.resolve('patient_opaque_001')
    );
    const patients: Pick<PatientDirectoryPort, 'readReturnSession'> = {
      readReturnSession
    };
    const sessions = { authenticate: vi.fn() };
    const auth = { verifyIdToken: vi.fn(), getUser: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth,
      patients as PatientDirectoryPort,
      () => '2026-10-05T00:00:00.000Z'
    );

    await expect(
      authenticator.authenticate(
        request({ headers: { 'x-return-session': 'return_opaque_001' } })
      )
    ).resolves.toEqual({
      actorId: 'patient_opaque_001',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_001'
    });
    expect(readReturnSession).toHaveBeenCalledWith(
      'return_opaque_001',
      '2026-10-05T00:00:00.000Z'
    );
    expect(sessions.authenticate).not.toHaveBeenCalled();
    expect(auth.verifyIdToken).not.toHaveBeenCalled();
  });

  it('rejects a return session mixed with the staff session cookie', async () => {
    const readReturnSession = vi.fn(() =>
      Promise.resolve('patient_opaque_001')
    );
    const patients: Pick<PatientDirectoryPort, 'readReturnSession'> = {
      readReturnSession
    };
    const sessions = { authenticate: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      {} as Auth,
      patients as PatientDirectoryPort
    );

    await expect(
      authenticator.authenticate(
        request({
          headers: {
            'x-return-session': 'return_opaque_001',
            cookie: '__session=staff_cookie'
          }
        })
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(readReturnSession).not.toHaveBeenCalled();
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });

  it.each(['Bearer', 'bearer', 'BEARER', 'bEaReR'])(
    'rejects a return session mixed with a %s identity',
    async (scheme) => {
      const readReturnSession = vi.fn(() =>
        Promise.resolve('patient_opaque_001')
      );
      const patients: Pick<PatientDirectoryPort, 'readReturnSession'> = {
        readReturnSession
      };
      const sessions = { authenticate: vi.fn() };
      const auth = { verifyIdToken: vi.fn(), getUser: vi.fn() };
      const authenticator = new InternalTestBookingAuthenticator(
        sessions as unknown as CalendarPilotSessionService,
        auth as unknown as Auth,
        patients as PatientDirectoryPort
      );

      await expect(
        authenticator.authenticate(
          request({
            headers: {
              'x-return-session': 'return_opaque_001',
              authorization: `${scheme} patient_id_token`
            }
          })
        )
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(readReturnSession).not.toHaveBeenCalled();
      expect(auth.verifyIdToken).not.toHaveBeenCalled();
      expect(sessions.authenticate).not.toHaveBeenCalled();
    }
  );

  it.each(['Bearer', 'bearer', 'BEARER', 'bEaReR'])(
    'preserves the patient %s flow without a return session',
    async (scheme) => {
      const auth = {
        verifyIdToken: vi.fn(() =>
          Promise.resolve({ uid: 'patient_opaque_001', email_verified: true })
        ),
        getUser: vi.fn(() => Promise.resolve({ disabled: false }))
      };
      const authenticator = new InternalTestBookingAuthenticator(
        {} as CalendarPilotSessionService,
        auth as unknown as Auth,
        {
          readVerifiedPatientId: async (uid: string) =>
            Promise.resolve(uid === 'patient_opaque_001' ? uid : undefined)
        } as PatientDirectoryPort
      );

      await expect(
        authenticator.authenticate(
          request({
            headers: { authorization: `${scheme}  Synthetic_ID.Token_XyZ  ` }
          })
        )
      ).resolves.toEqual({
        actorId: 'patient_opaque_001',
        actorRole: 'patient',
        verifiedPatientId: 'patient_opaque_001'
      });
      expect(auth.verifyIdToken).toHaveBeenCalledWith(
        'Synthetic_ID.Token_XyZ',
        true
      );
      expect(auth.getUser).toHaveBeenCalledWith('patient_opaque_001');
    }
  );

  it('fails closed for an invalid return session without falling back to anonymous auth', async () => {
    const readReturnSession = vi.fn(() => Promise.resolve(undefined));
    const patients: Pick<PatientDirectoryPort, 'readReturnSession'> = {
      readReturnSession
    };
    const sessions = { authenticate: vi.fn() };
    const auth = { verifyIdToken: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth,
      patients as PatientDirectoryPort
    );

    await expect(
      authenticator.authenticate(
        request({ headers: { 'x-return-session': 'return_opaque_invalid' } })
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(readReturnSession).toHaveBeenCalledOnce();
    expect(sessions.authenticate).not.toHaveBeenCalled();
    expect(auth.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    'a/sub/b',
    '/appointments/opaque',
    '',
    'a b',
    'a\n',
    'é',
    'x'.repeat(129),
    123,
    null
  ])(
    'refuses a malformed patient identity from the return-session adapter (%j)',
    async (patientId) => {
      const readReturnSession = vi.fn(() =>
        Promise.resolve(patientId as string)
      );
      const sessions = { authenticate: vi.fn() };
      const auth = { verifyIdToken: vi.fn(), getUser: vi.fn() };
      const authenticator = new InternalTestBookingAuthenticator(
        sessions as unknown as CalendarPilotSessionService,
        auth as unknown as Auth,
        { readReturnSession } as PatientDirectoryPort
      );
      await expect(
        authenticator.authenticate(
          request({ headers: { 'x-return-session': 'return_opaque_001' } })
        )
      ).rejects.toMatchObject({
        name: 'AuthenticationRequiredError',
        message: 'Authentication is required.'
      });
      expect(readReturnSession).toHaveBeenCalledOnce();
      expect(sessions.authenticate).not.toHaveBeenCalled();
      expect(auth.verifyIdToken).not.toHaveBeenCalled();
      expect(auth.getUser).not.toHaveBeenCalled();
    }
  );

  // NEW-05 (SOL-TTL): the header is bounded to an opaque ID before any lookup,
  // so text that is not one never reaches the directory or a document path.
  it.each([
    '../patients/patient_opaque_001',
    'a/b',
    'x'.repeat(129),
    'é',
    'a b',
    'rs_1;DROP'
  ])(
    'rejects the non-opaque return session %j before the directory is read',
    async (returnSession) => {
      const readReturnSession = vi.fn(() => Promise.resolve('patient_other'));
      const patients: Pick<PatientDirectoryPort, 'readReturnSession'> = {
        readReturnSession
      };
      const authenticator = new InternalTestBookingAuthenticator(
        { authenticate: vi.fn() } as unknown as CalendarPilotSessionService,
        { verifyIdToken: vi.fn() } as unknown as Auth,
        patients as PatientDirectoryPort
      );

      await expect(
        authenticator.authenticate(
          request({ headers: { 'x-return-session': returnSession } })
        )
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(readReturnSession).not.toHaveBeenCalled();
    }
  );

  it('rejects a repeated return-session header instead of picking one', async () => {
    const readReturnSession = vi.fn(() => Promise.resolve('patient_other'));
    const authenticator = new InternalTestBookingAuthenticator(
      { authenticate: vi.fn() } as unknown as CalendarPilotSessionService,
      { verifyIdToken: vi.fn() } as unknown as Auth,
      { readReturnSession } as unknown as PatientDirectoryPort
    );

    await expect(
      authenticator.authenticate(
        request({
          headers: { 'x-return-session': ['return_a', 'return_b'] }
        })
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(readReturnSession).not.toHaveBeenCalled();
  });

  it('fails closed when a return session is supplied without a patient directory', async () => {
    const sessions = { authenticate: vi.fn() };
    const auth = { verifyIdToken: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth
    );

    await expect(
      authenticator.authenticate(
        request({ headers: { 'x-return-session': 'return_opaque_001' } })
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(sessions.authenticate).not.toHaveBeenCalled();
    expect(auth.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    'auth/user-disabled',
    'auth/id-token-revoked',
    'auth/argument-error'
  ])('denies patient SDK proof %s without fallback', async (code) => {
    const sessions = { authenticate: vi.fn() };
    const auth = {
      verifyIdToken: vi.fn().mockRejectedValue({
        code,
        message: 'opaque_private_message'
      }),
      getUser: vi.fn()
    };
    const patients = { readVerifiedPatientId: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth,
      patients as unknown as PatientDirectoryPort
    );
    const denial = await authenticator
      .authenticate(
        request({ headers: { authorization: 'Bearer opaque_token' } })
      )
      .catch((error: unknown) => error);

    expect(denial).toBeInstanceOf(AuthenticationRequiredError);
    expect(denial).toHaveProperty('message', 'Authentication is required.');
    expect(auth.verifyIdToken).toHaveBeenCalledWith('opaque_token', true);
    expect(auth.getUser).not.toHaveBeenCalled();
    expect(patients.readVerifiedPatientId).not.toHaveBeenCalled();
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });

  it('denies disabled patient before identity mapping', async () => {
    const sessions = { authenticate: vi.fn() };
    const auth = {
      verifyIdToken: vi.fn().mockResolvedValue({
        uid: 'patient_opaque_001',
        email_verified: true
      }),
      getUser: vi.fn().mockResolvedValue({ disabled: true })
    };
    const patients = { readVerifiedPatientId: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth,
      patients as unknown as PatientDirectoryPort
    );
    const denial = await authenticator
      .authenticate(
        request({ headers: { authorization: 'Bearer opaque_token' } })
      )
      .catch((error: unknown) => error);

    expect(denial).toBeInstanceOf(DisabledAccountError);
    expect(denial).toHaveProperty('message', 'Authentication is required.');
    expect(auth.verifyIdToken).toHaveBeenCalledWith('opaque_token', true);
    expect(auth.getUser).toHaveBeenCalledWith('patient_opaque_001');
    expect(patients.readVerifiedPatientId).not.toHaveBeenCalled();
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });

  it('denies SDK lookup failure before identity mapping', async () => {
    const sessions = { authenticate: vi.fn() };
    const auth = {
      verifyIdToken: vi.fn().mockResolvedValue({
        uid: 'patient_opaque_001',
        email_verified: true
      }),
      getUser: vi.fn().mockRejectedValue({
        code: 'auth/internal-error',
        message: 'opaque_private_message'
      })
    };
    const patients = { readVerifiedPatientId: vi.fn() };
    const authenticator = new InternalTestBookingAuthenticator(
      sessions as unknown as CalendarPilotSessionService,
      auth as unknown as Auth,
      patients as unknown as PatientDirectoryPort
    );
    const denial = await authenticator
      .authenticate(
        request({ headers: { authorization: 'Bearer opaque_token' } })
      )
      .catch((error: unknown) => error);

    expect(denial).toBeInstanceOf(AuthenticationRequiredError);
    expect(denial).toHaveProperty('message', 'Authentication is required.');
    expect(auth.getUser).toHaveBeenCalledWith('patient_opaque_001');
    expect(patients.readVerifiedPatientId).not.toHaveBeenCalled();
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });

  it('propagates disabled-account enforcement from the staff session', async () => {
    const authenticator = new InternalTestBookingAuthenticator(
      {
        authenticate: vi.fn(() => Promise.reject(new DisabledAccountError()))
      } as unknown as CalendarPilotSessionService,
      {} as Auth
    );
    await expect(
      authenticator.authenticate(
        request({ headers: { cookie: '__session=staff_cookie' } })
      )
    ).rejects.toBeInstanceOf(DisabledAccountError);
  });
});
