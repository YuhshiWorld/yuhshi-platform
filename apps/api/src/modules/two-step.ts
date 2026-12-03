import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { appendToStream, type Db } from '@yuhshi/db';
import { cleanDeviceName, hashToken, requireSession, type SignInMethod } from '../auth';
import { seal, unseal } from '../seal';
import { fail, type AppContext } from '../server';
import { SECURITY, cleanCode, codeHash, rightTry, requireConfirmed, requireNotRestricted, waitLeft, waitWords, wrongTry } from '../sign-in';
import { forgetDevices, newTotpSecret, otpauthUri, totpStep, trustDevice, TWO_STEP, twoStepWays } from '../two-step';
import { signedIn } from './security';

const CHALLENGE_MINUTES = 5;
const WRONG = "That code didn't work. Check the code in your authenticator app, or use a backup code.";
const KEY_WRONG = 'That security key did not work. Try again, or use another way.';

interface TicketRow {
  id: string;
  user_id: string;
  method: SignInMethod;
  is_new: boolean;
  next_path: string | null;
  shared: boolean;
  device_name: string | null;
  tries: number;
}

interface KeyRow {
  id: string;
  public_key: string;
  counter: string | number;
  transports: string[];
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const stored = (k: KeyRow) => ({ id: k.id, publicKey: k.public_key, counter: Number(k.counter), transports: k.transports });

const event = (db: Db, userId: string, kind: string, now: Date) =>
  appendToStream(db, userId, {
    id: newId('event', now.getTime()),
    type: 'security.changed',
    occurredAt: now.toISOString(),
    actor: { kind: 'user', id: userId },
    subject: userId,
    payload: { kind },
  } as never);

/**
 * The two-step check, 2FA (owner, 2026-12-03): set up in Settings › Security with an authenticator app or a security
 * key, asked for at sign-in on a device not trusted in the last 30 days, and one of the three choices of "Confirm it's
 * you". Never a text message. Setting up, changing or removing it needs "Confirm it's you" first.
 */
export function twoStepModule(ctx: AppContext) {
  /** An authenticator code, once per time step; or an unused backup code. */
  async function codeWorks(userId: string, code: unknown, now: Date): Promise<'app' | 'backup' | null> {
    const text = typeof code === 'string' ? code : '';
    const u = (await ctx.db.query<{ totp_sealed: string | null; totp_on_at: string | null; totp_last_step: string | number | null }>(
      'SELECT totp_sealed, totp_on_at, totp_last_step FROM users WHERE id = $1',
      [userId],
    ))[0];
    if (u?.totp_on_at && u.totp_sealed && /^\s*\d{3}\s?\d{3}\s*$/.test(text)) {
      const secret = await unseal(ctx.vault, u.totp_sealed);
      const step = secret ? totpStep(secret, text, now, u.totp_last_step === null ? null : Number(u.totp_last_step)) : null;
      if (step !== null) {
        // Taken atomically, so the same code cannot be used twice at once.
        const took = await ctx.db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [userId, step]);
        if (took.length) return 'app';
      }
      return null;
    }
    const clean = cleanCode(text);
    if (clean.length < 8) return null;
    const used = await ctx.db.query(
      "UPDATE recovery_codes SET used_at = $3 WHERE user_id = $1 AND kind = 'backup' AND code_hash = $2 AND used_at IS NULL RETURNING kind",
      [userId, codeHash(clean), now.toISOString()],
    );
    return used.length ? 'backup' : null;
  }

  async function keysOf(userId: string): Promise<KeyRow[]> {
    return ctx.db.query<KeyRow>("SELECT * FROM passkeys WHERE user_id = $1 AND kind = 'security-key' ORDER BY created_at", [userId]);
  }

  async function saveChallenge(userId: string, challenge: string, purpose: 'register' | 'signin') {
    const now = ctx.now();
    const id = newId('challenge', now.getTime());
    await ctx.db.query('INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at) VALUES ($1, $2, $3, $4, $5)', [
      id,
      userId,
      challenge,
      purpose,
      new Date(now.getTime() + CHALLENGE_MINUTES * 60_000).toISOString(),
    ]);
    return id;
  }

  async function takeChallenge(id: unknown, userId: string, purpose: 'register' | 'signin') {
    const rows = await ctx.db.query<{ challenge: string }>(
      'UPDATE webauthn_challenges SET used_at = $2 WHERE id = $1 AND user_id = $3 AND purpose = $4 AND used_at IS NULL AND expires_at > $2 RETURNING challenge',
      [String(id ?? ''), ctx.now().toISOString(), userId, purpose],
    );
    return rows[0]?.challenge ?? null;
  }

  /** A security key answer for this account, checked and its counter moved on. */
  async function keyWorks(userId: string, challengeId: unknown, response: unknown): Promise<boolean> {
    const challenge = await takeChallenge(challengeId, userId, 'signin');
    const credentialId = (response as { id?: unknown } | undefined)?.id;
    const key =
      typeof credentialId === 'string'
        ? (await ctx.db.query<KeyRow>("SELECT * FROM passkeys WHERE id = $1 AND user_id = $2 AND kind = 'security-key'", [credentialId, userId]))[0]
        : undefined;
    if (!challenge || !key) return false;
    const result = await ctx.webauthn.verifyAuthentication({ response, expectedChallenge: challenge, passkey: stored(key), securityKey: true });
    if (!result) return false;
    // A counter that goes backwards means the key may have been copied.
    if (Number(key.counter) > 0 && result.newCounter <= Number(key.counter)) return false;
    await ctx.db.query('UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE id = $1', [key.id, result.newCounter, ctx.now().toISOString()]);
    return true;
  }

  /** The waiting sign-in, if the ticket is still good. */
  async function ticketOf(token: unknown): Promise<TicketRow | null> {
    if (typeof token !== 'string' || !token) return null;
    const row = (
      await ctx.db.query<TicketRow>(
        'SELECT id, user_id, method, is_new, next_path, shared, device_name, tries FROM two_step_tickets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2',
        [hashToken(token), ctx.now().toISOString()],
      )
    )[0];
    return row && Number(row.tries) < TWO_STEP.ticketTries ? row : null;
  }

  const expired = (reply: FastifyReply) => fail(reply, 'invalid', 'This sign-in has expired. Start again.');

  async function wrongTicketTry(ticket: TicketRow, reply: FastifyReply, words: string) {
    const rows = await ctx.db.query<{ tries: number }>('UPDATE two_step_tickets SET tries = tries + 1 WHERE id = $1 RETURNING tries', [ticket.id]);
    if (Number(rows[0]?.tries ?? TWO_STEP.ticketTries) >= TWO_STEP.ticketTries) {
      await ctx.db.query('UPDATE two_step_tickets SET used_at = $2 WHERE id = $1', [ticket.id, ctx.now().toISOString()]);
      return expired(reply);
    }
    return fail(reply, 'unauthenticated', words, { field: 'code' });
  }

  /** The check passed: the sign-in finishes, and the device is trusted for 30 days unless it is shared. */
  async function passed(req: FastifyRequest<{ Body: { cookie?: unknown; trustThisDevice?: unknown } }>, reply: FastifyReply, ticket: TicketRow) {
    const now = ctx.now();
    const took = await ctx.db.query('UPDATE two_step_tickets SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id', [ticket.id, now.toISOString()]);
    if (!took.length) return expired(reply);
    const trust = !ticket.shared && req.body?.trustThisDevice !== false ? await trustDevice(ctx.db, now, ticket.user_id) : null;
    return signedIn(ctx, req as never, reply, {
      userId: ticket.user_id,
      method: ticket.method,
      isNew: ticket.is_new,
      next: ticket.next_path,
      shared: ticket.shared,
      deviceName: ticket.device_name,
      passedTwoStep: true,
      extra: { trust },
    });
  }

  const confirmed = async (sessionId: string, reply: FastifyReply) => {
    const until = new Date(ctx.now().getTime() + SECURITY.confirmItsYou.minutes * 60_000);
    await ctx.db.query('UPDATE sessions SET confirmed_until = $2 WHERE id = $1', [sessionId, until.toISOString()]);
    return reply.send({ ok: true, confirmedUntil: until.toISOString() });
  };

  /** After the last way of the check is removed, trusted devices are forgotten too. */
  async function afterRemoval(userId: string) {
    const ways = await twoStepWays(ctx.db, userId);
    if (!ways.app && !ways.keys) await forgetDevices(ctx.db, userId);
  }

  return async (app: FastifyInstance) => {
    // ---------- Settings › Security › Two-step check (2FA) ----------

    app.get('/v1/me/two-step', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const u = (await ctx.db.query<{ totp_on_at: string | null }>('SELECT totp_on_at FROM users WHERE id = $1', [session.userId]))[0];
      const backup = Number(
        (await ctx.db.query<{ n: string | number }>("SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1 AND kind = 'backup' AND used_at IS NULL", [session.userId]))[0]?.n ?? 0,
      );
      const keys = (await keysOf(session.userId)).map((k) => ({ id: k.id, name: k.name, createdAt: k.created_at, lastUsedAt: k.last_used_at }));
      return reply.send({ ok: true, app: { on: Boolean(u?.totp_on_at), since: u?.totp_on_at ?? null }, keys, backupCodesLeft: backup });
    });

    app.post('/v1/me/two-step/app/start', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      const me = (await ctx.db.query<{ email: string | null; name: string | null }>(
        "SELECT u.email, n.name FROM users u LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current' WHERE u.id = $1",
        [session.userId],
      ))[0];
      const secret = newTotpSecret();
      await ctx.db.query('UPDATE users SET totp_pending_sealed = $2 WHERE id = $1', [session.userId, await seal(ctx.vault, secret)]);
      // The app shows the username, never the real name or the email (L19).
      const account = me?.name ? `@${me.name}` : 'Yuhshi';
      return reply.send({ ok: true, secret, uri: otpauthUri(secret, account) });
    });

    app.post<{ Body: { code?: unknown } }>('/v1/me/two-step/app/finish', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      const u = (await ctx.db.query<{ totp_pending_sealed: string | null }>('SELECT totp_pending_sealed FROM users WHERE id = $1', [session.userId]))[0];
      const secret = u?.totp_pending_sealed ? await unseal(ctx.vault, u.totp_pending_sealed) : null;
      if (!secret) return fail(reply, 'invalid', 'That took too long. Start again.');
      const step = totpStep(secret, typeof req.body?.code === 'string' ? req.body.code : '', now, null);
      if (step === null) return fail(reply, 'invalid', "That code didn't work. Check the time on your phone is right, and type the code your app shows now.", { field: 'code' });
      await ctx.db.transaction(async (tx) => {
        await tx.query('UPDATE users SET totp_sealed = totp_pending_sealed, totp_pending_sealed = NULL, totp_on_at = $2, totp_last_step = $3 WHERE id = $1', [
          session.userId,
          now.toISOString(),
          step,
        ]);
        await event(tx, session.userId, 'two-step-app-added', now);
      });
      return reply.send({ ok: true });
    });

    app.delete('/v1/me/two-step/app', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      await ctx.db.query('UPDATE users SET totp_sealed = NULL, totp_pending_sealed = NULL, totp_on_at = NULL, totp_last_step = NULL WHERE id = $1', [session.userId]);
      await event(ctx.db, session.userId, 'two-step-app-removed', now);
      await afterRemoval(session.userId);
      return reply.send({ ok: true });
    });

    app.post('/v1/me/two-step/key/options', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      const me = (await ctx.db.query<{ name: string | null }>("SELECT n.name FROM users u LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current' WHERE u.id = $1", [
        session.userId,
      ]))[0];
      const existing = await ctx.db.query<KeyRow>('SELECT * FROM passkeys WHERE user_id = $1', [session.userId]);
      const label = me?.name ? `@${me.name}` : 'Yuhshi';
      const { challenge, options } = await ctx.webauthn.registrationOptions({ userId: session.userId, userName: label, displayName: label, exclude: existing.map(stored), securityKey: true });
      return reply.send({ ok: true, challengeId: await saveChallenge(session.userId, challenge, 'register'), options });
    });

    app.post<{ Body: { challengeId?: unknown; response?: unknown; name?: unknown } }>('/v1/me/two-step/key/finish', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      const challenge = await takeChallenge(req.body?.challengeId, session.userId, 'register');
      if (!challenge) return fail(reply, 'invalid', 'That took too long. Try adding the security key again.');
      const key = await ctx.webauthn.verifyRegistration({ response: req.body?.response, expectedChallenge: challenge, securityKey: true });
      if (!key) return fail(reply, 'invalid', 'The security key could not be added. Try again.');
      const name = cleanDeviceName(req.body?.name) ?? 'Security key';
      const saved = await ctx.db.transaction(async (tx) => {
        if ((await tx.query('SELECT 1 FROM passkeys WHERE id = $1', [key.id])).length) return false;
        await tx.query("INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at, kind) VALUES ($1, $2, $3, $4, $5, $6, $7, 'security-key')", [
          key.id,
          session.userId,
          key.publicKey,
          key.counter,
          key.transports,
          name,
          now.toISOString(),
        ]);
        await event(tx, session.userId, 'two-step-key-added', now);
        return true;
      });
      if (!saved) return fail(reply, 'conflict', 'This security key is already on an account.');
      return reply.send({ ok: true, key: { id: key.id, name } });
    });

    app.delete<{ Params: { id: string } }>('/v1/me/two-step/key/:id', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      const gone = await ctx.db.query("DELETE FROM passkeys WHERE id = $1 AND user_id = $2 AND kind = 'security-key' RETURNING id", [req.params.id, session.userId]);
      if (!gone.length) return fail(reply, 'notFound', 'That security key is not on your account.');
      await event(ctx.db, session.userId, 'two-step-key-removed', now);
      await afterRemoval(session.userId);
      return reply.send({ ok: true });
    });

    // ---------- The check at sign-in ----------

    app.post<{ Body: { ticket?: unknown; code?: unknown; cookie?: unknown; trustThisDevice?: unknown } }>('/v1/auth/two-step', async (req, reply) => {
      const ticket = await ticketOf(req.body?.ticket);
      if (!ticket) return expired(reply);
      const way = await codeWorks(ticket.user_id, req.body?.code, ctx.now());
      if (!way) return wrongTicketTry(ticket, reply, WRONG);
      return passed(req, reply, ticket);
    });

    app.post<{ Body: { ticket?: unknown } }>('/v1/auth/two-step/key/options', async (req, reply) => {
      const ticket = await ticketOf(req.body?.ticket);
      if (!ticket) return expired(reply);
      const keys = await keysOf(ticket.user_id);
      if (!keys.length) return fail(reply, 'invalid', 'There is no security key on this account. Use your authenticator app or a backup code.');
      const { challenge, options } = await ctx.webauthn.authenticationOptions({ allow: keys.map(stored) });
      return reply.send({ ok: true, challengeId: await saveChallenge(ticket.user_id, challenge, 'signin'), options });
    });

    app.post<{ Body: { ticket?: unknown; challengeId?: unknown; response?: unknown; cookie?: unknown; trustThisDevice?: unknown } }>(
      '/v1/auth/two-step/key/finish',
      async (req, reply) => {
        const ticket = await ticketOf(req.body?.ticket);
        if (!ticket) return expired(reply);
        if (!(await keyWorks(ticket.user_id, req.body?.challengeId, req.body?.response))) return wrongTicketTry(ticket, reply, KEY_WRONG);
        return passed(req, reply, ticket);
      },
    );

    // ---------- "Confirm it's you" with the two-step check ----------

    app.post<{ Body: { code?: unknown } }>('/v1/auth/confirm/two-step', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      const key = `confirm:${session.userId}`;
      const wait = await waitLeft(ctx.db, key, now);
      if (wait) return fail(reply, 'rateLimited', waitWords(wait), { retryAfter: wait });
      if (!(await codeWorks(session.userId, req.body?.code, now))) {
        const w = await wrongTry(ctx.db, key, now);
        return w ? fail(reply, 'rateLimited', waitWords(w), { retryAfter: w }) : fail(reply, 'unauthenticated', WRONG, { field: 'code' });
      }
      await rightTry(ctx.db, key);
      return confirmed(session.sessionId, reply);
    });

    app.post('/v1/auth/confirm/two-step/key/options', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const keys = await keysOf(session.userId);
      if (!keys.length) return fail(reply, 'invalid', 'There is no security key on your account.');
      const { challenge, options } = await ctx.webauthn.authenticationOptions({ allow: keys.map(stored) });
      return reply.send({ ok: true, challengeId: await saveChallenge(session.userId, challenge, 'signin'), options });
    });

    app.post<{ Body: { challengeId?: unknown; response?: unknown } }>('/v1/auth/confirm/two-step/key/finish', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      if (!(await keyWorks(session.userId, req.body?.challengeId, req.body?.response))) return fail(reply, 'unauthenticated', KEY_WRONG);
      return confirmed(session.sessionId, reply);
    });
  };
}
