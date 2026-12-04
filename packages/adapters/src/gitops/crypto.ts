// Credential encryption at rest (AES-256-GCM). The key comes from GITOPS_ENCRYPTION_KEY (32 bytes, base64) and never
// from the database. Without a key, no Git host credential is stored at all (fail closed). Ciphertext format:
// v1.<iv b64url>.<tag b64url>.<ciphertext b64url>; the owner's id is bound as additional data, so a ciphertext copied
// to another user's row does not decrypt.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export class CredentialKeyError extends Error {}

export function credentialKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env.GITOPS_ENCRYPTION_KEY;
  if (!raw) throw new CredentialKeyError("GITOPS_ENCRYPTION_KEY is not set: Git host credentials cannot be stored. Generate one with `openssl rand -base64 32`.");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new CredentialKeyError("GITOPS_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return key;
}

export function encryptCredential(plain: string, key: Buffer, boundTo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(boundTo, "utf8"));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptCredential(blob: string, key: Buffer, boundTo: string): string {
  const [v, iv, tag, ct] = blob.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new CredentialKeyError("unrecognised credential format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(boundTo, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

/** Signed, expiring OAuth state: "<nonce>.<expiry>.<mac>" bound to the user. The nonce is also kept in a cookie. */
export function signOAuthState(key: Buffer, userId: string, nonce: string, expiresAtMs: number): string {
  const mac = createHmac("sha256", key).update(`oauth-state|${userId}|${nonce}|${expiresAtMs}`).digest("base64url");
  return `${nonce}.${expiresAtMs}.${mac}`;
}

export function verifyOAuthState(key: Buffer, userId: string, state: string, cookieNonce: string | null, nowMs = Date.now()): boolean {
  const [nonce, exp, mac] = state.split(".");
  if (!nonce || !exp || !mac || !cookieNonce || nonce !== cookieNonce) return false;
  if (!(Number(exp) > nowMs)) return false;
  const expected = Buffer.from(createHmac("sha256", key).update(`oauth-state|${userId}|${nonce}|${exp}`).digest("base64url"));
  const got = Buffer.from(mac);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export const newNonce = () => randomBytes(18).toString("base64url");
