import type { FastifyInstance } from 'fastify';
import { newId, normaliseUsername } from '@yuhshi/contracts';
import { appendToStream } from '@yuhshi/db';
import { appOrigin, cleanDeviceName, clearedSessionCookie, createSession, hashToken, randomToken, requestToken, requireSession, requireUser, sessionCookie } from '../auth';
import { fail, type AppContext } from '../server';
import { seal, unseal } from '../seal';
import { issueCode } from './security';
import { SECURITY, requireConfirmed } from '../sign-in';
import { openTicket, twoStepNeeded } from '../two-step';
import { randomBytes } from 'node:crypto';

/** Where to return after signing in: a path on Yuhshi only, never another site (gates that return, L16). */
export function safeNext(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 300) return null;
  if (!input.startsWith('/') || input.startsWith('//') || input.includes('\\') || /[\u0000-\u001f]/.test(input)) return null;
  return input;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const LINK_MINUTES = 15;
const LINKS_PER_HOUR = 5;

/**
 * Identity module (YuhID). Sign-in by one-time email link (by email or username) and passkeys (passkeys module).
 * Sessions are per device: people see their devices and can sign out of one or all.
 * Each email carries a link and a 6-digit code; phone numbers get a 6-digit text code (security module, owner
 * 2026-12-03). The same answer is given whether or not an account exists, so nobody can learn who uses Yuhshi.
 */
export function identityModule(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    /**
     * Sends one email with a one-time link and a 6-digit code (Sign-Up and Sign-In Framework, decision C), with a limit
     * of 5 an hour per address. Returns the code's id, or null when the limit is reached.
     */
    async function sendLink(email: string, next: string | null, shared = false): Promise<string | null> {
      const now = ctx.now();
      const recent = await ctx.db.query<{ n: string | number }>(
        'SELECT count(*) AS n FROM email_links WHERE email = $1 AND expires_at > $2',
        [email, new Date(now.getTime() - 60 * 60 * 1000 + LINK_MINUTES * 60 * 1000).toISOString()],
      );
      if (Number(recent[0]?.n ?? 0) >= LINKS_PER_HOUR) return null;
      const token = randomToken();
      await ctx.db.query('INSERT INTO email_links (token_hash, email, expires_at, next_path, shared) VALUES ($1, $2, $3, $4, $5)', [
        hashToken(token),
        email,
        new Date(now.getTime() + LINK_MINUTES * 60 * 1000).toISOString(),
        next,
        shared,
      ]);
      const sent = await issueCode(ctx, { purpose: 'sign-in', channel: 'email', target: email, userId: null, next, shared, linkToken: token });
      return 'id' in sent ? sent.id : null;
    }

    app.post<{ Body: { email?: unknown; next?: unknown; shared?: unknown } }>('/v1/auth/email/start', async (req, reply) => {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      if (!EMAIL.test(email)) return fail(reply, 'invalid', 'Enter an email address like name@example.com.', { field: 'email' });
      const codeId = await sendLink(email, safeNext(req.body?.next), req.body?.shared === true);
      if (!codeId) return fail(reply, 'rateLimited', 'Too many sign-in emails. Wait a few minutes, then try again.', { retryAfter: 600 });
      return reply.status(202).send({ ok: true, codeId, channel: 'email', message: 'Check your email for a link and a 6-digit code.' });
    });

    // "Continue with username": the link goes to the account's email. The answer is the same
    // whether or not the username exists, so usernames cannot be used to find accounts.
    app.post<{ Body: { username?: unknown; next?: unknown; shared?: unknown } }>('/v1/auth/username/start', async (req, reply) => {
      const name = normaliseUsername(typeof req.body?.username === 'string' ? req.body.username : '');
      if (!name) return fail(reply, 'invalid', 'Enter your username.', { field: 'username' });
      // The link and code go to the account's email, or by text message when it has only a phone number.
      const owner = (await ctx.db.query<{ email: string | null; email_confirmed_at: string | null; phone_sealed: string | null; phone_confirmed_at: string | null }>(
        "SELECT u.email, u.email_confirmed_at, u.phone_sealed, u.phone_confirmed_at FROM usernames n JOIN users u ON u.id = n.owner_id WHERE n.name = $1 AND n.status = 'current'",
        [name],
      ))[0];
      let codeId: string | null = null;
      let channel: 'email' | 'phone' = 'email';
      if (owner?.email && owner.email_confirmed_at) codeId = await sendLink(owner.email, safeNext(req.body?.next), req.body?.shared === true);
      else if (owner?.phone_sealed && owner.phone_confirmed_at) {
        const phone = await unseal(ctx.vault, owner.phone_sealed);
        // A text that could not be sent answers like an unknown username, so nothing about the account shows.
        const sent = phone ? await issueCode(ctx, { purpose: 'sign-in', channel: 'phone', target: phone, userId: null, next: safeNext(req.body?.next), shared: req.body?.shared === true }).catch(() => null) : null;
        codeId = sent && 'id' in sent ? sent.id : null;
        channel = 'phone';
      }
      // A code id is always returned, so the answer looks the same whether or not the username exists.
      return reply.status(202).send({ ok: true, codeId: codeId ?? newId('code', ctx.now().getTime()), channel, message: 'If that username is yours, we sent a code to the email or phone number on it.' });
    });

    app.post<{ Body: { token?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown; trust?: unknown } }>('/v1/auth/email/finish', async (req, reply) => {
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const now = ctx.now();
      const result = await ctx.db.transaction(async (tx) => {
        const links = await tx.query<{ email: string; next_path: string | null; shared: boolean }>(
          'UPDATE email_links SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING email, next_path, shared',
          [hashToken(token), now.toISOString()],
        );
        const email = links[0]?.email;
        if (!email) return null;
        let user = (await tx.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]))[0];
        let isNew = false;
        if (!user) {
          user = { id: newId('user', now.getTime()) };
          isNew = true;
          // The link proves the email: it is confirmed now (Sign-Up and Sign-In Framework).
          await tx.query('INSERT INTO users (id, email, email_confirmed_at) VALUES ($1, $2, $3)', [user.id, email, now.toISOString()]);
          await appendToStream(tx, user.id, {
            id: newId('event', now.getTime()),
            type: 'user.registered',
            occurredAt: now.toISOString(),
            actor: { kind: 'server', id: 'identity' },
            subject: user.id,
            payload: { method: 'email-link' },
          });
        }
        if (!isNew) await tx.query('UPDATE users SET email_confirmed_at = COALESCE(email_confirmed_at, $2) WHERE id = $1', [user.id, now.toISOString()]);
        const shared = links[0]!.shared === true || req.body?.shared === true;
        // The two-step check (2FA) comes before any session, as for every way in.
        const ways = isNew ? null : await twoStepNeeded(tx, now, { userId: user.id, method: 'email-link', trust: req.body?.trust });
        if (ways) return { twoStep: { ticket: await openTicket(tx, now, { userId: user.id, method: 'email-link', next: links[0]!.next_path ?? null, shared, deviceName: cleanDeviceName(req.body?.deviceName) }), app: ways.app, keys: ways.keys > 0 } };
        const created = await createSession(tx, { userId: user.id, method: 'email-link', deviceName: cleanDeviceName(req.body?.deviceName), now, shared });
        return { userId: user.id, sessionToken: created.token, sessionId: created.sessionId, isNew, next: links[0]!.next_path ?? null, shared };
      });
      if (!result) return fail(reply, 'invalid', 'This sign-in link has expired or was already used. Ask for a new one.');
      if ('twoStep' in result) return reply.send({ ok: true, twoStep: result.twoStep });
      if (req.body?.cookie === true) reply.header('set-cookie', sessionCookie(result.sessionToken, result.shared));
      return reply.send({ ok: true, ...result });
    });

    app.post('/v1/auth/signout', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      await ctx.db.query('UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1', [hashToken(requestToken(req).token), ctx.now().toISOString()]);
      reply.header('set-cookie', clearedSessionCookie());
      return reply.send({ ok: true });
    });

    // "Your devices": every signed-in device, with sign out of one or all (L15 device-bound sessions).
    app.get('/v1/sessions', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<{ id: string; device_name: string | null; method: string; created_at: string }>(
        'SELECT id, device_name, method, created_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2 AND id IS NOT NULL ORDER BY created_at DESC',
        [session.userId, ctx.now().toISOString()],
      );
      return reply.send({
        ok: true,
        sessions: rows.map((r) => ({ id: r.id, deviceName: r.device_name ?? 'Unnamed device', method: r.method, signedInAt: new Date(r.created_at).toISOString(), current: r.id === session.sessionId })),
      });
    });

    app.delete<{ Params: { id: string } }>('/v1/sessions/:id', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const done = await ctx.db.query<{ id: string }>('UPDATE sessions SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id', [
        req.params.id,
        session.userId,
        ctx.now().toISOString(),
      ]);
      if (!done[0]) return fail(reply, 'notFound', 'That device is not signed in.');
      if (req.params.id === session.sessionId) reply.header('set-cookie', clearedSessionCookie());
      return reply.send({ ok: true });
    });

    app.post('/v1/auth/signout-everywhere', async (req, reply) => {
      const now = ctx.now();
      const session = await requireSession(ctx.db, now, req, reply);
      if (!session) return reply;
      // From a device signed in under 24 hours ago, "Confirm it's you" first, so a new sign-in cannot throw the
      // owner out of every device (owner, 2026-12-03). An older device signs everyone out at once.
      const age = (await ctx.db.query<{ created_at: string }>('SELECT created_at FROM sessions WHERE id = $1', [session.sessionId]))[0];
      const newDevice = !age || now.getTime() - new Date(age.created_at).getTime() < SECURITY.confirmItsYou.newDeviceHours * 3_600_000;
      if (newDevice && !(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      const done = await ctx.db.query<{ id: string }>('UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL RETURNING token_hash AS id', [
        session.userId,
        ctx.now().toISOString(),
      ]);
      reply.header('set-cookie', clearedSessionCookie());
      return reply.send({ ok: true, signedOut: done.length, message: 'Signed out on every device, including this one.' });
    });

    // The key for work kept locked on a shared phone. Only the signed-in owner gets it, so locked work
    // stays unreadable on the phone until that person signs in again. Never cached, never logged.
    app.get('/v1/me/lock-key', async (req, reply) => {
      const userId = await requireUser(ctx.db, ctx.now(), req, reply);
      if (!userId) return reply;
      reply.header('cache-control', 'no-store');
      const row = (await ctx.db.query<{ sealed_key: string }>('SELECT sealed_key FROM lock_keys WHERE user_id = $1', [userId]))[0];
      if (row) {
        const key = await unseal(ctx.vault, row.sealed_key);
        if (key) return reply.send({ ok: true, key });
      }
      const key = randomBytes(32).toString('base64url');
      await ctx.db.query(
        'INSERT INTO lock_keys (user_id, sealed_key, created_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET sealed_key = EXCLUDED.sealed_key',
        [userId, await seal(ctx.vault, key), ctx.now().toISOString()],
      );
      return reply.send({ ok: true, key });
    });

    app.get('/v1/me', async (req, reply) => {
      const userId = await requireUser(ctx.db, ctx.now(), req, reply);
      if (!userId) return reply;
      const me = (await ctx.db.query<{ age_checked_at: string | null; name: string | null; display_name: string | null; real_name: string | null; country: string | null; languages: string[]; signup_completed_at: string | null }>(
        "SELECT u.age_checked_at, u.display_name, u.real_name, u.country, u.languages, u.signup_completed_at, n.name FROM users u LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current' WHERE u.id = $1",
        [userId],
      ))[0];
      return reply.send({ ok: true, userId, username: me?.name ?? null, displayName: me?.display_name ?? null, namesSet: Boolean(me?.real_name && me?.display_name), ageChecked: Boolean(me?.age_checked_at), country: me?.country ?? null, languages: me?.languages ?? [], signupComplete: Boolean(me?.signup_completed_at) });
    });
  };
}
