import { describe, expect, it, vi } from 'vitest';

import {
  readStepUpMode,
  stepUpEnrollmentOpen,
  stepUpKmsKeyName
} from './step-up-config.js';
import { FakeStepUpKeys } from '../../../../../tests/helpers/step-up-fake-keys.js';
import {
  KmsStepUpKeys,
  StepUpKeyUnavailableError,
  stepUpBindingBytes,
  type StepUpKeyBinding
} from './step-up-keys.js';

const BINDING: StepUpKeyBinding = {
  project: 'project_alpha',
  purpose: 'staff_step_up_totp',
  actorId: 'actor_alpha',
  factorVersion: 1
};
const PLAIN = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

describe('step-up configuration', () => {
  it('treats an unset mode as firebase and refuses anything unknown', () => {
    expect(readStepUpMode({})).toBe('firebase');
    expect(readStepUpMode({ STAFF_STEP_UP_MODE: 'firebase' })).toBe('firebase');
    expect(readStepUpMode({ STAFF_STEP_UP_MODE: 'server' })).toBe('server');
    for (const bad of ['', 'Server', 'on', 'firebase ', 'both'])
      expect(() => readStepUpMode({ STAFF_STEP_UP_MODE: bad })).toThrow(
        /STAFF_STEP_UP_MODE/
      );
  });

  it('keeps enrollment closed and the key unset unless configured', () => {
    expect(stepUpEnrollmentOpen({})).toBe(false);
    expect(stepUpEnrollmentOpen({ STAFF_STEP_UP_ENROLLMENT: 'yes' })).toBe(
      false
    );
    expect(stepUpEnrollmentOpen({ STAFF_STEP_UP_ENROLLMENT: 'true' })).toBe(
      true
    );
    expect(stepUpKmsKeyName({})).toBeUndefined();
    expect(stepUpKmsKeyName({ STAFF_STEP_UP_KMS_KEY: '  ' })).toBeUndefined();
  });
});

describe('FakeStepUpKeys binding', () => {
  it('round trips under the same binding', async () => {
    const keys = new FakeStepUpKeys();
    const sealed = await keys.encrypt(PLAIN, BINDING);
    await expect(keys.decrypt(sealed, BINDING)).resolves.toEqual(PLAIN);
  });

  it.each([
    ['project', { project: 'project_beta' }],
    ['purpose', { purpose: 'other_purpose' }],
    ['account', { actorId: 'actor_beta' }],
    ['factor version', { factorVersion: 2 }]
  ])('cannot open a secret under another %s', async (_name, change) => {
    const keys = new FakeStepUpKeys();
    const sealed = await keys.encrypt(PLAIN, BINDING);
    await expect(
      keys.decrypt(sealed, { ...BINDING, ...change } as StepUpKeyBinding)
    ).rejects.toBeInstanceOf(StepUpKeyUnavailableError);
  });
});

describe('KmsStepUpKeys', () => {
  const KEY =
    'projects/project-alpha-demo/locations/global/keyRings/ring_alpha/cryptoKeys/key_alpha';

  const respond = (body: unknown, ok = true) =>
    vi.fn(() =>
      Promise.resolve({ ok, json: () => Promise.resolve(body) } as Response)
    );

  it('sends the binding as additional authenticated data and the bearer token', async () => {
    const fetchImpl = respond({ ciphertext: 'sealed_text' });
    const keys = new KmsStepUpKeys({
      keyName: KEY,
      accessToken: () => Promise.resolve('token_alpha'),
      fetchImpl
    });
    await expect(keys.encrypt(PLAIN, BINDING)).resolves.toBe('sealed_text');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit
    ];
    expect(url).toBe(`https://cloudkms.googleapis.com/v1/${KEY}:encrypt`);
    expect((init.headers as Record<string, string>)['authorization']).toBe(
      'Bearer token_alpha'
    );
    expect(JSON.parse(init.body as string)).toEqual({
      plaintext: Buffer.from(PLAIN).toString('base64'),
      additionalAuthenticatedData:
        stepUpBindingBytes(BINDING).toString('base64')
    });
  });

  it('decrypts with the same binding and returns the bytes', async () => {
    const fetchImpl = respond({
      plaintext: Buffer.from(PLAIN).toString('base64')
    });
    const keys = new KmsStepUpKeys({
      keyName: KEY,
      accessToken: () => Promise.resolve('token_alpha'),
      fetchImpl
    });
    await expect(keys.decrypt('sealed_text', BINDING)).resolves.toEqual(PLAIN);
    const init = fetchImpl.mock.calls[0]?.[1] as unknown as RequestInit;
    expect(JSON.parse(init.body as string)).toMatchObject({
      additionalAuthenticatedData:
        stepUpBindingBytes(BINDING).toString('base64')
    });
  });

  it.each([
    ['a refusal', () => respond({}, false)],
    [
      'a network error',
      () => vi.fn(() => Promise.reject(new Error('offline')))
    ],
    ['an answer without the field', () => respond({})]
  ])('is one unavailable error for %s', async (_name, make) => {
    const keys = new KmsStepUpKeys({
      keyName: KEY,
      accessToken: () => Promise.resolve('token_alpha'),
      fetchImpl: make()
    });
    await expect(keys.encrypt(PLAIN, BINDING)).rejects.toBeInstanceOf(
      StepUpKeyUnavailableError
    );
    await expect(keys.decrypt('sealed_text', BINDING)).rejects.toBeInstanceOf(
      StepUpKeyUnavailableError
    );
  });

  it('refuses a key name that is not a cryptoKeys resource', () => {
    expect(
      () =>
        new KmsStepUpKeys({
          keyName: 'key_alpha',
          accessToken: () => Promise.resolve('')
        })
    ).toThrow(/STAFF_STEP_UP_KMS_KEY/);
  });
});
