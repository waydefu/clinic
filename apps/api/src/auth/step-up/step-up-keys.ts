import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * What a stored authenticator secret is bound to. The server rebuilds this
 * from its own state on every use; it is never read back from a document, so a
 * copied ciphertext cannot be moved to another project, purpose, account or
 * factor version.
 */
export interface StepUpKeyBinding {
  readonly project: string;
  readonly purpose: 'staff_step_up_totp';
  readonly actorId: string;
  readonly factorVersion: number;
}

export interface StepUpKeyPort {
  encrypt(plaintext: Uint8Array, binding: StepUpKeyBinding): Promise<string>;
  decrypt(ciphertext: string, binding: StepUpKeyBinding): Promise<Uint8Array>;
}

/** The key service is missing, slow, refusing, or the binding did not match. */
export class StepUpKeyUnavailableError extends Error {
  public constructor() {
    super('The step-up key service is unavailable.');
    this.name = 'StepUpKeyUnavailableError';
  }
}

export function stepUpBindingBytes(binding: StepUpKeyBinding): Buffer {
  return Buffer.from(
    JSON.stringify([
      binding.project,
      binding.purpose,
      binding.actorId,
      binding.factorVersion
    ]),
    'utf8'
  );
}

/** Test double with real authenticated encryption, so a wrong binding fails. */
export class FakeStepUpKeys implements StepUpKeyPort {
  private readonly key = randomBytes(32);

  public encrypt(
    plaintext: Uint8Array,
    binding: StepUpKeyBinding
  ): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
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
        raw.subarray(0, 12)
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

const KMS_KEY_NAME =
  /^projects\/[a-z][a-z0-9-]{4,60}\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}$/;

export interface KmsStepUpKeysOptions {
  /** projects/…/locations/…/keyRings/…/cryptoKeys/… (no version). */
  readonly keyName: string;
  readonly accessToken: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Cloud KMS over REST (symmetric encrypt/decrypt with additional authenticated
 * data), so no new dependency is needed. The secret is about 20 bytes, well
 * under the direct-encryption limit, so there is no envelope step. Every
 * failure, including a refused binding, is the same unavailable error.
 */
export class KmsStepUpKeys implements StepUpKeyPort {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  public constructor(private readonly options: KmsStepUpKeysOptions) {
    if (!KMS_KEY_NAME.test(options.keyName))
      throw new Error(
        'STAFF_STEP_UP_KMS_KEY is not a cryptoKeys resource name.'
      );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  private async call(
    method: 'encrypt' | 'decrypt',
    body: Record<string, string>
  ): Promise<Record<string, unknown>> {
    try {
      const response = await this.fetchImpl(
        `https://cloudkms.googleapis.com/v1/${this.options.keyName}:${method}`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await this.options.accessToken()}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs)
        }
      );
      if (!response.ok) throw new StepUpKeyUnavailableError();
      const parsed: unknown = await response.json();
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new StepUpKeyUnavailableError();
      return parsed as Record<string, unknown>;
    } catch {
      throw new StepUpKeyUnavailableError();
    }
  }

  public async encrypt(
    plaintext: Uint8Array,
    binding: StepUpKeyBinding
  ): Promise<string> {
    const result = await this.call('encrypt', {
      plaintext: Buffer.from(plaintext).toString('base64'),
      additionalAuthenticatedData:
        stepUpBindingBytes(binding).toString('base64')
    });
    if (typeof result['ciphertext'] !== 'string')
      throw new StepUpKeyUnavailableError();
    return result['ciphertext'];
  }

  public async decrypt(
    ciphertext: string,
    binding: StepUpKeyBinding
  ): Promise<Uint8Array> {
    const result = await this.call('decrypt', {
      ciphertext,
      additionalAuthenticatedData:
        stepUpBindingBytes(binding).toString('base64')
    });
    if (typeof result['plaintext'] !== 'string')
      throw new StepUpKeyUnavailableError();
    return new Uint8Array(Buffer.from(result['plaintext'], 'base64'));
  }
}
