import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** A secret sealed for storage: which key sealed it, and nonce || ciphertext || tag. */
export interface SealedSecret {
  readonly keyId: string;
  readonly ciphertext: Buffer;
}

/** Thrown when a sealed secret cannot be opened. The message never contains key or plaintext material. */
export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

/** `k_` + the first 16 hex characters of SHA-256(key): names the key without revealing it. */
export function keyIdOf(key: Buffer): string {
  return `k_${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * Encrypts secrets that must be recoverable (webhook signing secrets) with AES-256-GCM under
 * APP_ENCRYPTION_KEY. Each sealed value records its key id, so a later key can be added for
 * rotation while old values still open. The context (`aad`) is authenticated but not stored:
 * a value sealed for one tenant or purpose does not open for another.
 */
export class SecretBox {
  private readonly keys: ReadonlyMap<string, Buffer>;
  readonly currentKeyId: string;

  /** @param keysBase64 the current key first, then older keys that may still open values. */
  constructor(keysBase64: readonly [string, ...string[]]) {
    const keys = keysBase64.map((encoded) => {
      const key = Buffer.from(encoded, "base64");
      if (key.length !== KEY_BYTES) throw new SecretBoxError(`An encryption key must be ${KEY_BYTES} bytes.`);
      return key;
    });
    this.keys = new Map(keys.map((key) => [keyIdOf(key), key]));
    this.currentKeyId = keyIdOf(keys[0] as Buffer);
  }

  seal(plaintext: string, aad: string): SealedSecret {
    const key = this.keys.get(this.currentKeyId) as Buffer;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(aad, "utf8"));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return { keyId: this.currentKeyId, ciphertext: Buffer.concat([nonce, body, cipher.getAuthTag()]) };
  }

  open(sealed: SealedSecret, aad: string): string {
    const key = this.keys.get(sealed.keyId);
    if (key === undefined) throw new SecretBoxError(`No encryption key with id ${sealed.keyId} is configured.`);
    if (sealed.ciphertext.length <= NONCE_BYTES + TAG_BYTES) throw new SecretBoxError("The sealed secret is too short.");

    const nonce = sealed.ciphertext.subarray(0, NONCE_BYTES);
    const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - TAG_BYTES);
    const body = sealed.ciphertext.subarray(NONCE_BYTES, sealed.ciphertext.length - TAG_BYTES);
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretBoxError("The sealed secret failed authentication: wrong key, context or data.");
    }
  }
}
