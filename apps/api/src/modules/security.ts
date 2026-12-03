import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { newId, normaliseUsername } from '@yuhshi/contracts';
import { appendToStream, type Db } from '@yuhshi/db';
import { appOrigin, cleanDeviceName, createSession, hashToken, randomToken, requireSession, sessionCookie, type SignInMethod } from '../auth';
import { fail, type AppContext } from '../server';
import { openTicket, twoStepNeeded, twoStepWays } from '../two-step';
import { seal, unseal } from '../seal';
import { safeNext } from './identity';
import {
  SECURITY,
  cleanCode,
  cleanEmail,
  cleanPhone,
  codeHash,
  contactsMissing,
  hashPassword,
  lastTwo,
  maskEmail,
  newRecoveryCodes,
  passwordProblem,
  PASSWORD_WORDS,
  phoneHash,
  requireConfirmed,
  requireNotRestricted,
  rightTry,
  safeReminder,
  sameHash,
  sixDigits,
  targetHash,
  verifyPassword,
  waitLeft,
  waitWords,
  wrongTry,
} from '../sign-in';

type Channel = 'email' | 'phone';
type Purpose = 'sign-in' | 'add-contact' | 'confirm' | 'recover';

interface UserRow {
  id: string;
  country: string | null;
  email: string | null;
  email_confirmed_at: string | null;
  phone_hash: string | null;
  phone_sealed: string | null;
  phone_last2: string | null;
  phone_confirmed_at: string | null;
  password_hash: string | null;
  password_set_at: string | null;
  signup_completed_at: string | null;
  safe_later_at: string | null;
  safe_snoozed_until: string | null;
  safe_card_dismissed_at: string | null;
  safe_notified_at: string | null;
  restricted_until: string | null;
  frozen_at: string | null;
  created_at: string;
}

export async function userRow(db: Db, id: string): Promise<UserRow | undefined> {
  return (await db.query<UserRow>('SELECT * FROM users WHERE id = $1', [id]))[0];
}

const event = async (db: Db, userId: string, type: string, payload: Record<string, unknown>, now: Date, actor: 'user' | 'server' = 'server') =>
  appendToStream(db, userId, {
    id: newId('event', now.getTime()),
    type,
    occurredAt: now.toISOString(),
    actor: actor === 'user' ? { kind: 'user', id: userId } : { kind: 'server', id: 'identity' },
    subject: userId,
    payload,
  } as never);

/** No text-message partner could send a code (none switched on for the country, or every one refused). */
export class TextUnavailable extends Error {
  readonly statusCode = 503;
  constructor(readonly cause: unknown) {
    super('No text-message partner could send the code.');
  }
}

/**
 * Sends a 6-digit code (Sign-Up and Sign-In Framework, decision B and C). Email codes come in the same email as the
 * sign-in link; text codes are at most 3 a day per number. Only hashes of the code and of where it went are kept.
 * Returns the code's id, or a reason it was not sent.
 */
export async function issueCode(
  ctx: AppContext,
  input: { purpose: Purpose; channel: Channel; target: string; userId: string | null; next?: string | null; shared?: boolean; linkToken?: string | null },
): Promise<{ id: string } | { limit: number }> {
  const now = ctx.now();
  const tHash = await targetHash(ctx.vault, input.channel, input.target);
  const since = new Date(now.getTime() - (input.channel === 'phone' ? 24 * 60 : 60) * 60_000).toISOString();
  const sent = Number((await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM sign_in_codes WHERE target_hash = $1 AND created_at > $2', [tHash, since]))[0]?.n ?? 0);
  const limit = input.channel === 'phone' ? SECURITY.codes.phonePerDay : SECURITY.codes.emailPerHour;
  if (sent >= limit) return { limit: input.channel === 'phone' ? 24 * 3600 : 600 };
  const code = sixDigits();
  const id = newId('code', now.getTime());
  const minutes = SECURITY.codes.minutes;
  // Where the code went is kept sealed until the code is used, so the account can be found or the contact saved.
  const kept = await seal(ctx.vault, input.target);
  await ctx.db.query(
    'INSERT INTO sign_in_codes (id, purpose, channel, target_hash, target, code_hash, user_id, next_path, shared, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [id, input.purpose, input.channel, tHash, kept, codeHash(code), input.userId, input.next ?? null, input.shared === true, now.toISOString(), new Date(now.getTime() + minutes * 60_000).toISOString()],
  );
  const why: Record<Purpose, string> = {
    'sign-in': 'to sign in to Yuhshi',
    'add-contact': 'to confirm this for your Yuhshi account',
    confirm: "to confirm it's you on Yuhshi",
    recover: 'to get back into your Yuhshi account',
  };
  if (input.channel === 'phone') {
    try {
      await ctx.providers.textMessages.send({ to: input.target, purpose: 'sign-in-code', text: `${code} is your Yuhshi code ${why[input.purpose]}. It works for ${minutes} minutes. Never share it: Yuhshi never asks for it.` });
    } catch (err) {
      // No partner could send it: the code is removed, so nothing waits for a message that never came.
      await ctx.db.query('DELETE FROM sign_in_codes WHERE id = $1', [id]);
      throw new TextUnavailable(err);
    }
  } else {
    const link = input.linkToken ? `\n\nOr open this link within ${minutes} minutes:\n${appOrigin(ctx.siteOrigin)}/signin#token=${input.linkToken}` : '';
    await ctx.providers.email.send({
      from: 'no-reply',
      to: input.target,
      subject: input.purpose === 'sign-in' ? 'Your Yuhshi sign-in code' : 'Your Yuhshi code',
      text: `Your code ${why[input.purpose]} is ${code}. It works for ${minutes} minutes.${link}\n\nNever share this code. Yuhshi never asks for it. If you didn't ask for it, you can ignore this email.`,
    });
  }
  return { id };
}

/** Checks a code: 5 tries per code, then a fresh one is needed. Returns the code's row when right. */
export async function takeCode(ctx: AppContext, id: string, code: string, purposes: Purpose[]) {
  const now = ctx.now();
  const row = (await ctx.db.query<{ id: string; purpose: Purpose; channel: Channel; target_hash: string; target: string | null; code_hash: string; user_id: string | null; tries: number; next_path: string | null; shared: boolean }>(
    'SELECT * FROM sign_in_codes WHERE id = $1 AND used_at IS NULL AND expires_at > $2',
    [id, now.toISOString()],
  ))[0];
  if (!row || !purposes.includes(row.purpose) || row.tries >= SECURITY.codes.triesPerCode) return { ok: false as const, reason: 'expired' as const };
  if (!sameHash(row.code_hash, codeHash(code))) {
    await ctx.db.query('UPDATE sign_in_codes SET tries = tries + 1 WHERE id = $1', [id]);
    return { ok: false as const, reason: row.tries + 1 >= SECURITY.codes.triesPerCode ? ('expired' as const) : ('wrong' as const) };
  }
  const used = await ctx.db.query<{ id: string }>('UPDATE sign_in_codes SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id', [id, now.toISOString()]);
  if (!used[0]) return { ok: false as const, reason: 'expired' as const };
  return { ok: true as const, row };
}

const codeWords = { wrong: "That code isn't right. Check it and try again.", expired: 'That code has expired or was used. Ask for a new one.' };

/** Starts a session and answers the way every sign-in does. */
export async function signedIn(
  ctx: AppContext,
  req: FastifyRequest<{ Body: { deviceName?: unknown; cookie?: unknown; shared?: unknown; trust?: unknown } }>,
  reply: FastifyReply,
  input: { userId: string; method: SignInMethod; isNew?: boolean; next?: string | null; shared?: boolean; passedTwoStep?: boolean; deviceName?: string | null; extra?: Record<string, unknown> },
) {
  const now = ctx.now();
  const shared = input.shared === true || req.body?.shared === true;
  // The two-step check (2FA) comes before any session, on a device that has not passed it in the last 30 days.
  if (!input.passedTwoStep) {
    const ways = await twoStepNeeded(ctx.db, now, { userId: input.userId, method: input.method, trust: req.body?.trust });
    if (ways) {
      const ticket = await openTicket(ctx.db, now, { userId: input.userId, method: input.method, isNew: input.isNew === true, next: input.next ?? null, shared, deviceName: cleanDeviceName(req.body?.deviceName) });
      return reply.send({ ok: true, twoStep: { ticket, app: ways.app, keys: ways.keys > 0 } });
    }
  }
  const deviceName = input.deviceName !== undefined ? input.deviceName : cleanDeviceName(req.body?.deviceName);
  const created = await createSession(ctx.db, { userId: input.userId, method: input.method, deviceName, now, shared });
  if (req.body?.cookie === true) reply.header('set-cookie', sessionCookie(created.token, shared));
  const u = await userRow(ctx.db, input.userId);
  const missing = await contactsMissing(ctx.db, input.userId);
  return reply.send({
    ok: true,
    userId: input.userId,
    sessionToken: created.token,
    sessionId: created.sessionId,
    isNew: input.isNew === true,
    signupComplete: Boolean(u?.signup_completed_at),
    next: input.next ?? null,
    shared,
    // After a sign-in on a new device, a missing second contact is offered again (reminders table).
    askSecondContact: Boolean(u?.signup_completed_at) && missing.length === 1,
    ...input.extra,
  });
}

/** Which account a typed email, phone number or username belongs to, if any. */
export async function findAccount(ctx: AppContext, identifier: unknown): Promise<{ user: UserRow; via: 'email' | 'phone' | 'username' } | null> {
  if (typeof identifier !== 'string') return null;
  const text = identifier.trim();
  const email = cleanEmail(text);
  if (email) {
    const u = (await ctx.db.query<UserRow>('SELECT * FROM users WHERE email = $1 AND email_confirmed_at IS NOT NULL', [email]))[0];
    return u ? { user: u, via: 'email' } : null;
  }
  const phone = /^\+?[\d\s()-]{6,}$/.test(text) ? cleanPhone(text) : null;
  if (phone) {
    const u = (await ctx.db.query<UserRow>('SELECT * FROM users WHERE phone_hash = $1 AND phone_confirmed_at IS NOT NULL', [await phoneHash(ctx.vault, phone)]))[0];
    return u ? { user: u, via: 'phone' } : null;
  }
  const name = normaliseUsername(text.replace(/^@/, ''));
  if (!name) return null;
  const u = (await ctx.db.query<UserRow>("SELECT u.* FROM usernames n JOIN users u ON u.id = n.owner_id WHERE n.name = $1 AND n.status = 'current'", [name]))[0];
  return u ? { user: u, via: 'username' } : null;
}

/** The phone number of an account, unsealed only to send it a code. */
export async function accountPhone(ctx: AppContext, u: UserRow): Promise<string | null> {
  return u.phone_sealed && u.phone_confirmed_at ? unseal(ctx.vault, u.phone_sealed) : null;
}

/**
 * Sign-Up and Sign-In Framework (owner, 2026-12-03): email or phone with 6-digit codes, passwords, recovery and
 * backup codes, "Keep your account safe" with Do later and reminders, Confirm it's you, the security checkup and the
 * rule that money needs both contacts.
 */
export function securityModule(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    // ---------- Codes: start and finish (sign up or sign in with email or phone) ----------

    app.post<{ Body: { channel?: unknown; to?: unknown; country?: unknown; next?: unknown; shared?: unknown } }>('/v1/auth/code/start', async (req, reply) => {
      const channel = req.body?.channel === 'phone' ? 'phone' : req.body?.channel === 'email' ? 'email' : null;
      if (!channel) return fail(reply, 'invalid', 'Choose email or phone number.', { field: 'channel' });
      const target = channel === 'email' ? cleanEmail(req.body?.to) : cleanPhone(req.body?.to, typeof req.body?.country === 'string' ? req.body.country : null);
      if (!target) return fail(reply, 'invalid', channel === 'email' ? 'Enter an email address like name@example.com.' : 'Enter your phone number with its country code, like +234 801 234 5678.', { field: 'to' });
      // An email also carries a one-time link, so either works (decision C).
      let linkToken: string | null = null;
      if (channel === 'email') {
        linkToken = randomToken();
        await ctx.db.query('INSERT INTO email_links (token_hash, email, expires_at, next_path, shared) VALUES ($1, $2, $3, $4, $5)', [
          hashToken(linkToken),
          target,
          new Date(ctx.now().getTime() + SECURITY.codes.minutes * 60_000).toISOString(),
          safeNext(req.body?.next),
          req.body?.shared === true,
        ]);
      }
      const sent = await issueCode(ctx, { purpose: 'sign-in', channel, target, userId: null, next: safeNext(req.body?.next), shared: req.body?.shared === true, linkToken });
      if ('limit' in sent)
        return fail(reply, 'rateLimited', channel === 'phone' ? 'This number has had 3 codes today. Use your email instead, or try again tomorrow.' : 'Too many codes. Wait a few minutes, then try again.', { retryAfter: sent.limit });
      // The same answer whether or not an account exists (nobody learns who uses Yuhshi).
      return reply.status(202).send({ ok: true, codeId: sent.id, channel, last2: channel === 'phone' ? lastTwo(target) : null });
    });

    app.post<{ Body: { codeId?: unknown; code?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown } }>('/v1/auth/code/finish', async (req, reply) => {
      const id = String(req.body?.codeId ?? '');
      const now = ctx.now();
      const key = `code:${id}`;
      const wait = await waitLeft(ctx.db, key, now);
      if (wait) return fail(reply, 'rateLimited', waitWords(wait), { retryAfter: wait });
      const taken = await takeCode(ctx, id, cleanCode(req.body?.code), ['sign-in']);
      if (!taken.ok) {
        if (taken.reason === 'wrong') await wrongTry(ctx.db, key, now);
        return fail(reply, 'invalid', codeWords[taken.reason], { field: 'code' });
      }
      const row = taken.row;
      const target = row.target ? await unseal(ctx.vault, row.target) : null;
      await ctx.db.query('UPDATE sign_in_codes SET target = NULL WHERE id = $1', [row.id]);
      if (!target) return fail(reply, 'invalid', codeWords.expired, { field: 'code' });
      let user =
        row.channel === 'phone'
          ? (await ctx.db.query<UserRow>('SELECT * FROM users WHERE phone_hash = $1 AND phone_confirmed_at IS NOT NULL', [row.target_hash]))[0]
          : (await ctx.db.query<UserRow>('SELECT * FROM users WHERE email = $1', [target]))[0];
      if (user?.frozen_at) return fail(reply, 'forbidden', "This account is paused because you said someone else got in. Use \"Can't sign in?\" to get back in.");
      let isNew = false;
      if (!user) {
        // A new account: the email or phone is confirmed by this code. Sign-up continues on the next screens.
        const userId = newId('user', now.getTime());
        const created = await ctx.db.transaction(async (tx) => {
          if (row.channel === 'email') {
            await tx.query('INSERT INTO users (id, email, email_confirmed_at, signup_completed_at) VALUES ($1, $2, $3, NULL)', [userId, target, now.toISOString()]);
          } else {
            const taken2 = (await tx.query<{ id: string }>('SELECT id FROM users WHERE phone_hash = $1', [row.target_hash]))[0];
            if (taken2) return false;
            await tx.query('INSERT INTO users (id, email, phone_hash, phone_sealed, phone_last2, phone_confirmed_at, signup_completed_at) VALUES ($1, NULL, $2, $3, $4, $5, NULL)', [
              userId,
              row.target_hash,
              await seal(ctx.vault, target),
              lastTwo(target),
              now.toISOString(),
            ]);
          }
          await event(tx, userId, 'user.registered', { method: row.channel === 'phone' ? 'phone-code' : 'email-code' }, now);
          return true;
        });
        if (!created) return fail(reply, 'conflict', 'That number is already on a Yuhshi account that is still being set up. Sign in with the email on it.');
        user = await userRow(ctx.db, userId);
        isNew = true;
      } else if (row.channel === 'email' && !user.email_confirmed_at) {
        await ctx.db.query('UPDATE users SET email_confirmed_at = $2 WHERE id = $1', [user.id, now.toISOString()]);
      }
      await rightTry(ctx.db, key);
      return signedIn(ctx, req, reply, { userId: user!.id, method: row.channel === 'phone' ? 'phone-code' : 'email-code', isNew, next: row.next_path, shared: row.shared });
    });

    // ---------- Passwords (decision A) ----------

    app.post<{ Body: { identifier?: unknown; password?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown } }>('/v1/auth/password', async (req, reply) => {
      const now = ctx.now();
      const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!identifier || !password) return fail(reply, 'invalid', 'Enter your email, phone number or username, and your password.');
      const key = `password:${hashToken(identifier)}`;
      const wait = await waitLeft(ctx.db, key, now);
      if (wait) return fail(reply, 'rateLimited', waitWords(wait), { retryAfter: wait });
      const found = await findAccount(ctx, identifier);
      const ok = found?.user.password_hash ? await verifyPassword(password, found.user.password_hash) : false;
      // One answer for a wrong password and for an account that does not exist.
      if (!found || !ok) {
        const waitNow = await wrongTry(ctx.db, key, now);
        return waitNow ? fail(reply, 'rateLimited', waitWords(waitNow), { retryAfter: waitNow }) : fail(reply, 'unauthenticated', "That didn't match. Check them and try again, or use \"Can't sign in?\".");
      }
      if (found.user.frozen_at) return fail(reply, 'forbidden', "This account is paused because you said someone else got in. Use \"Can't sign in?\" to get back in.");
      await rightTry(ctx.db, key);
      return signedIn(ctx, req, reply, { userId: found.user.id, method: 'password' });
    });

    app.put<{ Body: { password?: unknown } }>('/v1/me/password', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const u = (await userRow(ctx.db, session.userId))!;
      // Choosing the first password during sign-up needs no extra step; changing one does.
      if (u.signup_completed_at && u.password_hash) {
        if (!(await requireNotRestricted(ctx.db, now, u.id, reply))) return reply;
        if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      }
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const username = (await ctx.db.query<{ name: string }>("SELECT name FROM usernames WHERE owner_id = $1 AND status = 'current'", [u.id]))[0]?.name ?? null;
      const problem = passwordProblem(password, { email: u.email, username });
      if (problem) return fail(reply, 'invalid', PASSWORD_WORDS[problem], { field: 'password' });
      await ctx.db.query('UPDATE users SET password_hash = $2, password_set_at = $3 WHERE id = $1', [u.id, await hashPassword(password), now.toISOString()]);
      await event(ctx.db, u.id, 'security.changed', { kind: u.password_hash ? 'password-changed' : 'password-added' }, now);
      return reply.send({ ok: true });
    });

    app.delete('/v1/me/password', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await hasOtherStrongWay(ctx.db, session.userId, 'password'))) return fail(reply, 'conflict', 'Add a passkey first. Every account keeps a passkey, a password, or Google, Microsoft or Apple.');
      await ctx.db.query('UPDATE users SET password_hash = NULL, password_set_at = NULL WHERE id = $1', [session.userId]);
      await event(ctx.db, session.userId, 'security.changed', { kind: 'password-removed' }, now);
      return reply.send({ ok: true });
    });

    // ---------- The second contact: add, confirm, Do later ----------

    app.post<{ Body: { channel?: unknown; to?: unknown; country?: unknown } }>('/v1/me/contacts/start', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const u = (await userRow(ctx.db, session.userId))!;
      const channel = req.body?.channel === 'phone' ? 'phone' : req.body?.channel === 'email' ? 'email' : null;
      if (!channel) return fail(reply, 'invalid', 'Choose email or phone number.', { field: 'channel' });
      const already = channel === 'email' ? u.email_confirmed_at : u.phone_confirmed_at;
      // Replacing a confirmed contact is a sensitive change; adding a missing one is not.
      if (already) {
        if (!(await requireNotRestricted(ctx.db, now, u.id, reply))) return reply;
        if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      }
      const target = channel === 'email' ? cleanEmail(req.body?.to) : cleanPhone(req.body?.to, typeof req.body?.country === 'string' ? req.body.country : null);
      if (!target) return fail(reply, 'invalid', channel === 'email' ? 'Enter an email address like name@example.com.' : 'Enter your phone number with its country code, like +234 801 234 5678.', { field: 'to' });
      const sent = await issueCode(ctx, { purpose: 'add-contact', channel, target, userId: u.id });
      if ('limit' in sent) return fail(reply, 'rateLimited', channel === 'phone' ? 'This number has had 3 codes today. Try again tomorrow.' : 'Too many codes. Wait a few minutes, then try again.', { retryAfter: sent.limit });
      return reply.status(202).send({ ok: true, codeId: sent.id, channel, last2: channel === 'phone' ? lastTwo(target) : null });
    });

    app.post<{ Body: { codeId?: unknown; code?: unknown } }>('/v1/me/contacts/finish', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const taken = await takeCode(ctx, String(req.body?.codeId ?? ''), cleanCode(req.body?.code), ['add-contact']);
      if (!taken.ok) return fail(reply, 'invalid', codeWords[taken.reason], { field: 'code' });
      const row = taken.row;
      if (row.user_id !== session.userId || !row.target) return fail(reply, 'invalid', codeWords.expired, { field: 'code' });
      const target = await unseal(ctx.vault, row.target);
      await ctx.db.query('UPDATE sign_in_codes SET target = NULL WHERE id = $1', [row.id]);
      if (!target) return fail(reply, 'invalid', codeWords.expired, { field: 'code' });
      const ok = await ctx.db.transaction(async (tx) => {
        if (row.channel === 'email') {
          const other = (await tx.query<{ id: string }>('SELECT id FROM users WHERE email = $1 AND id <> $2', [target, session.userId]))[0];
          if (other) return false;
          await tx.query('UPDATE users SET email = $2, email_confirmed_at = $3 WHERE id = $1', [session.userId, target, now.toISOString()]);
        } else {
          const other = (await tx.query<{ id: string }>('SELECT id FROM users WHERE phone_hash = $1 AND id <> $2', [row.target_hash, session.userId]))[0];
          if (other) return false;
          await tx.query('UPDATE users SET phone_hash = $2, phone_sealed = $3, phone_last2 = $4, phone_confirmed_at = $5 WHERE id = $1', [
            session.userId,
            row.target_hash,
            await seal(ctx.vault, target),
            lastTwo(target),
            now.toISOString(),
          ]);
        }
        await event(tx, session.userId, 'security.changed', { kind: row.channel === 'email' ? 'email-confirmed' : 'phone-confirmed' }, now);
        return true;
      });
      if (!ok) return fail(reply, 'conflict', row.channel === 'email' ? 'That email is already on another Yuhshi account.' : 'That number is already on another Yuhshi account.');
      return reply.send({ ok: true, channel: row.channel });
    });

    app.post('/v1/me/contacts/later', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      await ctx.db.query('UPDATE users SET safe_later_at = COALESCE(safe_later_at, $2) WHERE id = $1', [session.userId, ctx.now().toISOString()]);
      return reply.send({ ok: true });
    });

    app.post<{ Body: { what?: unknown } }>('/v1/me/security/reminder', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now().toISOString();
      const what = req.body?.what;
      if (what === 'snooze') {
        await ctx.db.query('UPDATE users SET safe_snoozed_until = $2, safe_card_dismissed_at = NULL, safe_notified_at = NULL WHERE id = $1', [
          session.userId,
          new Date(ctx.now().getTime() + SECURITY.reminders.snoozeDays * 86_400_000).toISOString(),
        ]);
      } else if (what === 'card-dismissed') await ctx.db.query('UPDATE users SET safe_card_dismissed_at = $2 WHERE id = $1', [session.userId, now]);
      else if (what === 'notified') await ctx.db.query('UPDATE users SET safe_notified_at = $2 WHERE id = $1', [session.userId, now]);
      else return fail(reply, 'invalid', 'Choose what to do with the reminder.');
      return reply.send({ ok: true });
    });

    // ---------- Recovery code and backup codes ----------

    app.post('/v1/me/recovery-codes', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const u = (await userRow(ctx.db, session.userId))!;
      const had = Number((await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1', [u.id]))[0]?.n ?? 0) > 0;
      if (had && u.signup_completed_at) {
        if (!(await requireNotRestricted(ctx.db, now, u.id, reply))) return reply;
        if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      }
      const codes = newRecoveryCodes();
      await ctx.db.transaction(async (tx) => {
        await tx.query('DELETE FROM recovery_codes WHERE user_id = $1', [u.id]);
        await tx.query('INSERT INTO recovery_codes (user_id, kind, code_hash, created_at) VALUES ($1, $2, $3, $4)', [u.id, 'recovery', codeHash(codes.recoveryCode), now.toISOString()]);
        for (const c of codes.backupCodes) await tx.query('INSERT INTO recovery_codes (user_id, kind, code_hash, created_at) VALUES ($1, $2, $3, $4)', [u.id, 'backup', codeHash(c), now.toISOString()]);
        await event(tx, u.id, 'security.changed', { kind: had ? 'recovery-codes-replaced' : 'recovery-codes-made' }, now);
      });
      // Shown this once only: Yuhshi keeps only their hashes.
      return reply.send({ ok: true, ...codes, shownOnce: true });
    });

    // ---------- Sign-up steps that are not elsewhere ----------

    // Birth date (step 5): checked and never stored. Under 18, the unfinished account is removed with nothing kept.
    app.post<{ Body: { date?: unknown } }>('/v1/me/signup/birth-date', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const u = (await userRow(ctx.db, session.userId))!;
      if (u.signup_completed_at) return fail(reply, 'conflict', 'Your account is already set up.');
      const m = typeof req.body?.date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(req.body.date) : null;
      const born = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
      const now = ctx.now();
      if (!born || Number.isNaN(born.getTime()) || born > now || born.getUTCFullYear() < now.getUTCFullYear() - 120) return fail(reply, 'invalid', 'Enter your birth date.', { field: 'date' });
      const eighteenth = new Date(Date.UTC(born.getUTCFullYear() + 18, born.getUTCMonth(), born.getUTCDate()));
      if (eighteenth > now) {
        await removeUnfinished(ctx.db, u.id);
        return reply.status(403).send({ ok: false, code: 'forbidden', adult: false, message: 'Yuhshi is for adults (18 and over). Nothing you entered has been kept.' });
      }
      return reply.send({ ok: true, adult: true });
    });

    app.post<{ Body: { agreed?: unknown } }>('/v1/me/signup/finish', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const u = (await ctx.db.query<UserRow & { real_name: string | null; display_name: string | null }>('SELECT * FROM users WHERE id = $1', [session.userId]))[0]!;
      if (u.signup_completed_at) return reply.send({ ok: true, alreadyDone: true });
      if (req.body?.agreed !== true) return fail(reply, 'invalid', 'Agree to the Community Guidelines and Terms to create your account.', { field: 'agreed' });
      const username = (await ctx.db.query<{ name: string }>("SELECT name FROM usernames WHERE owner_id = $1 AND status = 'current'", [u.id]))[0];
      const missing: string[] = [];
      if (!u.real_name || !u.display_name) missing.push('names');
      if (!username) missing.push('username');
      if (!(await hasOtherStrongWay(ctx.db, u.id, null))) missing.push('passkey-or-password');
      const codes = Number((await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1', [u.id]))[0]?.n ?? 0);
      if (!codes) missing.push('recovery-codes');
      if (missing.length) return fail(reply, 'invalid', 'A few steps are still to do.', { field: missing.join(',') });
      await ctx.db.query('UPDATE users SET signup_completed_at = $2 WHERE id = $1', [u.id, now.toISOString()]);
      return reply.send({ ok: true });
    });

    // ---------- Confirm it's you ----------

    const confirmed = async (sessionId: string, reply: FastifyReply) => {
      const until = new Date(ctx.now().getTime() + SECURITY.confirmItsYou.minutes * 60_000);
      await ctx.db.query('UPDATE sessions SET confirmed_until = $2 WHERE id = $1', [sessionId, until.toISOString()]);
      return reply.send({ ok: true, confirmedUntil: until.toISOString() });
    };

    app.post<{ Body: { password?: unknown } }>('/v1/auth/confirm/password', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const key = `confirm:${session.userId}`;
      const wait = await waitLeft(ctx.db, key, now);
      if (wait) return fail(reply, 'rateLimited', waitWords(wait), { retryAfter: wait });
      const u = (await userRow(ctx.db, session.userId))!;
      if (!u.password_hash || !(await verifyPassword(typeof req.body?.password === 'string' ? req.body.password : '', u.password_hash))) {
        const w = await wrongTry(ctx.db, key, now);
        return w ? fail(reply, 'rateLimited', waitWords(w), { retryAfter: w }) : fail(reply, 'unauthenticated', "That password isn't right.", { field: 'password' });
      }
      await rightTry(ctx.db, key);
      return confirmed(session.sessionId, reply);
    });

    app.post<{ Body: { channel?: unknown } }>('/v1/auth/confirm/code/start', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const u = (await userRow(ctx.db, session.userId))!;
      // Decision (a), owner 2026-12-03: an email or text code confirms only while none of the three choices
      // (passkey, password, two-step check) is set up. Once one is, that is what confirms.
      if (await hasConfirmChoice(ctx.db, u.id, Boolean(u.password_hash))) return fail(reply, 'forbidden', "Use your passkey, password or two-step check to confirm it's you.");
      const channel: Channel = req.body?.channel === 'phone' ? 'phone' : 'email';
      const target = channel === 'email' ? (u.email_confirmed_at ? u.email : null) : await accountPhone(ctx, u);
      if (!target) return fail(reply, 'invalid', channel === 'email' ? 'Your account has no confirmed email.' : 'Your account has no confirmed phone number.', { field: 'channel' });
      const sent = await issueCode(ctx, { purpose: 'confirm', channel, target, userId: u.id });
      if ('limit' in sent) return fail(reply, 'rateLimited', 'Too many codes. Try another way, or wait and try again.', { retryAfter: sent.limit });
      return reply.status(202).send({ ok: true, codeId: sent.id, channel, last2: channel === 'phone' ? u.phone_last2 : null });
    });

    app.post<{ Body: { codeId?: unknown; code?: unknown } }>('/v1/auth/confirm/code/finish', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const taken = await takeCode(ctx, String(req.body?.codeId ?? ''), cleanCode(req.body?.code), ['confirm']);
      if (!taken.ok || taken.row.user_id !== session.userId) return fail(reply, 'invalid', codeWords[taken.ok ? 'expired' : taken.reason], { field: 'code' });
      return confirmed(session.sessionId, reply);
    });

    app.post('/v1/auth/confirm/passkey/options', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const { challenge, options } = await ctx.webauthn.authenticationOptions();
      const id = newId('challenge', ctx.now().getTime());
      await ctx.db.query('INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at) VALUES ($1, $2, $3, $4, $5)', [
        id,
        session.userId,
        challenge,
        'signin',
        new Date(ctx.now().getTime() + 5 * 60_000).toISOString(),
      ]);
      return reply.send({ ok: true, challengeId: id, options });
    });

    app.post<{ Body: { challengeId?: unknown; response?: unknown } }>('/v1/auth/confirm/passkey/finish', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now().toISOString();
      const ch = (await ctx.db.query<{ challenge: string }>(
        "UPDATE webauthn_challenges SET used_at = $2 WHERE id = $1 AND user_id = $3 AND purpose = 'signin' AND used_at IS NULL AND expires_at > $2 RETURNING challenge",
        [String(req.body?.challengeId ?? ''), now, session.userId],
      ))[0];
      const credentialId = (req.body?.response as { id?: unknown } | undefined)?.id;
      const pk = typeof credentialId === 'string' ? (await ctx.db.query<{ id: string; public_key: string; counter: string | number; transports: string[] }>("SELECT * FROM passkeys WHERE id = $1 AND user_id = $2 AND kind = 'passkey'", [credentialId, session.userId]))[0] : undefined;
      if (!ch || !pk) return fail(reply, 'unauthenticated', 'That passkey did not work. Try again, or use another way.');
      const result = await ctx.webauthn.verifyAuthentication({ response: req.body?.response, expectedChallenge: ch.challenge, passkey: { id: pk.id, publicKey: pk.public_key, counter: Number(pk.counter), transports: pk.transports } });
      if (!result) return fail(reply, 'unauthenticated', 'That passkey did not work. Try again, or use another way.');
      await ctx.db.query('UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE id = $1', [pk.id, result.newCounter, now]);
      return confirmed(session.sessionId, reply);
    });

    // ---------- Settings › Security checkup ----------

    app.get('/v1/me/security', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const u = (await userRow(ctx.db, session.userId))!;
      const passkeys = Number((await ctx.db.query<{ n: string | number }>("SELECT count(*) AS n FROM passkeys WHERE user_id = $1 AND kind = 'passkey'", [u.id]))[0]?.n ?? 0);
      const outside = (await ctx.db.query<{ provider: string }>('SELECT provider FROM outside_accounts WHERE user_id = $1', [u.id]).catch(() => [])).map((r) => r.provider);
      const codes = await ctx.db.query<{ kind: string; used_at: string | null }>('SELECT kind, used_at FROM recovery_codes WHERE user_id = $1', [u.id]);
      const friends = (await ctx.db.query<{ friend_id: string }>('SELECT friend_id FROM recovery_friends WHERE user_id = $1', [u.id])).map((r) => r.friend_id);
      const since = new Date(now.getTime() - SECURITY.recentSignInsDays * 86_400_000).toISOString();
      const recent = await ctx.db.query<{ id: string; device_name: string | null; method: string; created_at: string; revoked_at: string | null; expires_at: string }>(
        'SELECT id, device_name, method, created_at, revoked_at, expires_at FROM sessions WHERE user_id = $1 AND created_at > $2 AND id IS NOT NULL ORDER BY created_at DESC LIMIT 50',
        [u.id, since],
      );
      const missing = await contactsMissing(ctx.db, u.id);
      const twoStep = await twoStepWays(ctx.db, u.id);
      const backupLeft = codes.filter((c) => c.kind === 'backup' && !c.used_at).length;
      const hasRecovery = codes.some((c) => c.kind === 'recovery' && !c.used_at);
      const reminder = safeReminder(
        {
          missing: missing.length > 0,
          laterAt: u.safe_later_at ? new Date(u.safe_later_at) : u.signup_completed_at && missing.length ? new Date(u.signup_completed_at) : null,
          snoozedUntil: u.safe_snoozed_until ? new Date(u.safe_snoozed_until) : null,
          cardDismissedAt: u.safe_card_dismissed_at ? new Date(u.safe_card_dismissed_at) : null,
          notifiedAt: u.safe_notified_at ? new Date(u.safe_notified_at) : null,
        },
        now,
      );
      // The checkup: each fix is one tap away, and none is ever scary or red (reminders table).
      const fixes: string[] = [];
      if (missing.includes('email')) fixes.push('add-email');
      if (missing.includes('phone')) fixes.push('add-phone');
      if (!passkeys) fixes.push('add-passkey');
      if (!twoStep.app && !twoStep.keys) fixes.push('add-two-step');
      if (!hasRecovery || backupLeft < 3) fixes.push('new-recovery-codes');
      if (friends.length < SECURITY.recovery.find((r) => r.id === 'passport-friends')!.friends!) fixes.push('choose-passport-friends');
      return reply.send({
        ok: true,
        email: u.email && u.email_confirmed_at ? { masked: maskEmail(u.email), confirmed: true } : null,
        phone: u.phone_confirmed_at ? { last2: u.phone_last2, confirmed: true } : null,
        password: { set: Boolean(u.password_hash), setAt: u.password_set_at ? new Date(u.password_set_at).toISOString() : null },
        passkeys,
        twoStep: { app: twoStep.app, keys: twoStep.keys },
        outside,
        recoveryCodes: { set: hasRecovery, backupLeft },
        passportFriends: friends.length,
        restrictedUntil: u.restricted_until && new Date(u.restricted_until) > now ? new Date(u.restricted_until).toISOString() : null,
        signupComplete: Boolean(u.signup_completed_at),
        moneyReady: missing.length === 0,
        missing,
        reminder,
        fixes,
        recentSignIns: recent.map((r) => ({
          id: r.id,
          deviceName: r.device_name ?? 'Unnamed device',
          method: r.method,
          at: new Date(r.created_at).toISOString(),
          active: !r.revoked_at && new Date(r.expires_at) > now,
          current: r.id === session.sessionId,
        })),
      });
    });

    app.get('/v1/me/money-ready', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const missing = await contactsMissing(ctx.db, session.userId);
      return reply.send({ ok: true, ready: missing.length === 0, missing });
    });
  };
}

/** True when the account keeps a strong way in besides the one named: passkey, password, or Google, Microsoft or Apple. */
export async function hasOtherStrongWay(db: Db, userId: string, except: 'password' | 'passkey' | 'outside' | null, passkeyId?: string): Promise<boolean> {
  const u = (await db.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [userId]))[0];
  if (except !== 'password' && u?.password_hash) return true;
  const pk = await db.query<{ id: string }>("SELECT id FROM passkeys WHERE user_id = $1 AND kind = 'passkey'", [userId]);
  if (pk.some((p) => !(except === 'passkey' && p.id === passkeyId))) return true;
  const out = await db.query<{ provider: string }>('SELECT provider FROM outside_accounts WHERE user_id = $1', [userId]).catch(() => [] as Array<{ provider: string }>);
  return except === 'outside' ? out.length > 1 : out.length > 0;
}

/** Removes an account whose sign-up stopped at the age gate: nothing about it is kept. */
async function removeUnfinished(db: Db, userId: string) {
  // Each on its own: a table that does not hold this account simply has nothing to remove.
  for (const t of ['sessions', 'trusted_devices', 'two_step_tickets', 'recovery_codes', 'recovery_friends', 'passkeys', 'lock_keys', 'outside_accounts', 'sign_in_codes']) await db.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => undefined);
  await db.query('DELETE FROM usernames WHERE owner_id = $1', [userId]).catch(() => undefined);
  const gone = await db.query<{ id: string }>('DELETE FROM users WHERE id = $1 AND signup_completed_at IS NULL RETURNING id', [userId]).catch(() => [] as Array<{ id: string }>);
  // If something still points at the account, everything personal on it is cleared and it can never sign in.
  if (!gone[0]) await db.query("UPDATE users SET email = NULL, phone_hash = NULL, phone_sealed = NULL, phone_last2 = NULL, password_hash = NULL, totp_sealed = NULL, totp_pending_sealed = NULL, totp_on_at = NULL, frozen_at = now() WHERE id = $1", [userId]);
  // The event log keeps only that an account was made (no email, number or birth date).
}

/** Whether any of the three "Confirm it's you" choices is set up: a passkey, a password, or the two-step check. */
export async function hasConfirmChoice(db: Db, userId: string, hasPassword: boolean): Promise<boolean> {
  if (hasPassword) return true;
  const ways = await twoStepWays(db, userId);
  if (ways.app || ways.keys) return true;
  return (await db.query("SELECT 1 FROM passkeys WHERE user_id = $1 AND kind = 'passkey' LIMIT 1", [userId])).length > 0;
}
