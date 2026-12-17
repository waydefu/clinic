import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import {
  StepUpKeyUnavailableError,
  stepUpBindingBytes,
  type StepUpKeyBinding,
  type StepUpKeyPort
} from '../../apps/api/src/auth/step-up/step-up-keys.js';

/** Test double with real authenticated encryption, so a wrong binding fails. */
export class FakeStepUpKeys implements StepUpKeyPort {
  private readonly key = randomBytes(32);

  public encrypt(
    plaintext: Uint8Array,
    binding: StepUpKeyBinding
  ): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, {
      authTagLength: 16
    });
    cipher.setAAD(stepUpBindingBytes(binding));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Promise.resolve(
      Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
    );
  }

  public decrypt(
    ciphertext: string,
    binding: StepUpKeyBinding
  ): Promise<Uint8Array> {
    try {
      const raw = Buffer.from(ciphertext, 'base64');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key,
        raw.subarray(0, 12),
        { authTagLength: 16 }
      );
      decipher.setAAD(stepUpBindingBytes(binding));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Promise.resolve(
        new Uint8Array(
          Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()])
        )
      );
    } catch {
      return Promise.reject(new StepUpKeyUnavailableError());
    }
  }
}
