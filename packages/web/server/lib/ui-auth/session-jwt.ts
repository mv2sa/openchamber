import { randomUUID } from 'node:crypto';
import { sessionClaimsOf, type SessionAccount } from './account-session.js';

export function signSessionToken(
  SignJWT: typeof import('jose').SignJWT,
  secret: Uint8Array,
  account: SessionAccount | null,
  ttlMs: number,
) {
  return new SignJWT(account ? sessionClaimsOf(account) : { type: 'ui-session' })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(ttlMs / 1000 + 's')
    .sign(secret);
}
