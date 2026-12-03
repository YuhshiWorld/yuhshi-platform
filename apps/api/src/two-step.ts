/**
 * The two-step check, 2FA (Sign-Up and Sign-In Framework; owner, 2026-12-03): an authenticator app (TOTP, RFC 6238)
 * or a security key, never a text message. Once set up, a sign-in on a device that has not passed the check asks for
 * it, except a passkey (already two factors), approval from a signed-in device or QR, and a recovery (which has its
 * own proofs and waits). A device that passes is trusted for 30 days; a shared phone never is.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { newId } from '@yuhshi/contracts';
import type { Db } from '@yuhshi/db';
import { waysIn } from '@yuhshi/registers';
import { hashToken, randomToken, type SignInMethod } from './auth';

type TwoStepRules = { totp: { digits: number; periodSeconds: number; window: number }; trustDays: number; ticketMinutes: number; ticketTries: number; skipFor: string[] };
export const TWO_STEP = (waysIn as unknown as { security: { twoStep: TwoStepRules } }).security.twoStep;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function fromBase32(text: string): Uint8Array {
  const clean = text.toUpperCase().replace(/[^A-Z2-7]/g, '');
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of clean) {
    value = (value << 5) | ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** A new authenticator secret: 20 random bytes, as authenticator apps expect. */
export function newTotpSecret(): string {
  return base32(randomBytes(20));
}

/** The code an authenticator app shows for a time step (RFC 4226 and 6238: HMAC-SHA1, dynamic truncation). */
export function totpAt(secret: string, step: number, digits = TWO_STEP.totp.digits): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', Buffer.from(fromBase32(secret))).update(counter).digest();
  const o = mac[mac.length - 1]! & 15;
  const n = ((mac[o]! & 127) << 24) | (mac[o + 1]! << 16) | (mac[o + 2]! << 8) | mac[o + 3]!;
  return String(n % 10 ** digits).padStart(digits, '0');
}

export const stepOf = (now: Date) => Math.floor(now.getTime() / 1000 / TWO_STEP.totp.periodSeconds);

/**
 * The time step a code belongs to, within one step either side for clock drift, or null. A step already used is
 * refused, so a code seen over someone's shoulder cannot be used again.
 */
export function totpStep(secret: string, code: string, now: Date, lastStep: number | null): number | null {
  const clean = code.replace(/\D/g, '');
  if (clean.length !== TWO_STEP.totp.digits) return null;
  const at = stepOf(now);
  for (let d = -TWO_STEP.totp.window; d <= TWO_STEP.totp.window; d++) {
    const s = at + d;
    if (lastStep !== null && s <= lastStep) continue;
    if (totpAt(secret, s) === clean) return s;
  }
  return null;
}

/** The address an authenticator app reads from the QR code. */
export function otpauthUri(secret: string, account: string): string {
  const label = encodeURIComponent(`Yuhshi:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=Yuhshi&algorithm=SHA1&digits=${TWO_STEP.totp.digits}&period=${TWO_STEP.totp.periodSeconds}`;
}

export interface TwoStepWays {
  app: boolean;
  keys: number;
}

export async function twoStepWays(db: Db, userId: string): Promise<TwoStepWays> {
  const u = (await db.query<{ totp_on_at: string | null }>('SELECT totp_on_at FROM users WHERE id = $1', [userId]))[0];
  const keys = Number((await db.query<{ n: string | number }>("SELECT count(*) AS n FROM passkeys WHERE user_id = $1 AND kind = 'security-key'", [userId]))[0]?.n ?? 0);
  return { app: Boolean(u?.totp_on_at), keys };
}

/** Whether this sign-in must pass the two-step check first. */
export async function twoStepNeeded(db: Db, now: Date, input: { userId: string; method: SignInMethod; trust?: unknown; trustHash?: string | null }): Promise<TwoStepWays | null> {
  if (TWO_STEP.skipFor.includes(input.method)) return null;
  const ways = await twoStepWays(db, input.userId);
  if (!ways.app && !ways.keys) return null;
  const hash = typeof input.trust === 'string' && input.trust ? hashToken(input.trust) : (input.trustHash ?? null);
  if (hash) {
    const t = (await db.query('SELECT 1 FROM trusted_devices WHERE token_hash = $1 AND user_id = $2 AND expires_at > $3', [hash, input.userId, now.toISOString()]))[0];
    if (t) return null;
  }
  return ways;
}

/** A sign-in waiting for the check: the ticket is all the device holds until it passes. */
export async function openTicket(
  db: Db,
  now: Date,
  input: { userId: string; method: SignInMethod; isNew?: boolean; next?: string | null; shared?: boolean; deviceName?: string | null },
): Promise<string> {
  const token = randomToken();
  await db.query(
    'INSERT INTO two_step_tickets (id, token_hash, user_id, method, is_new, next_path, shared, device_name, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [
      newId('twoStep', now.getTime()),
      hashToken(token),
      input.userId,
      input.method,
      input.isNew === true,
      input.next ?? null,
      input.shared === true,
      input.deviceName ?? null,
      now.toISOString(),
      new Date(now.getTime() + TWO_STEP.ticketMinutes * 60_000).toISOString(),
    ],
  );
  return token;
}

/** Trusts this device for the account for 30 days; never on a shared phone. Returns the token the device keeps. */
export async function trustDevice(db: Db, now: Date, userId: string): Promise<string> {
  const token = randomToken();
  await db.query('INSERT INTO trusted_devices (id, user_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)', [
    newId('trustedDevice', now.getTime()),
    userId,
    hashToken(token),
    now.toISOString(),
    new Date(now.getTime() + TWO_STEP.trustDays * 86_400_000).toISOString(),
  ]);
  return token;
}

/** Forgets every trusted device of an account (2FA removed, a recovery, "someone else got in"). */
export async function forgetDevices(db: Db, userId: string): Promise<void> {
  await db.query('DELETE FROM trusted_devices WHERE user_id = $1', [userId]);
}
