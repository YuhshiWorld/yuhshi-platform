import type { FastifyInstance } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { appendToStream, type Db } from '@yuhshi/db';
import { appOrigin, cleanDeviceName, hashToken, randomToken, requireSession } from '../auth';
import { fail, type AppContext } from '../server';
import { forgetDevices } from '../two-step';
import { SECURITY, cleanCode, codeHash, requireConfirmed, requireNotRestricted, sameHash, sixDigits, waitLeft, waitWords, wrongTry, rightTry } from '../sign-in';
import { accountPhone, findAccount, issueCode, signedIn, takeCode } from './security';
import { IdentityCheckError } from '@yuhshi/providers';
import { callbackPath, NoPartner, smilePartner } from '../partners';
import { seal, unseal } from '../seal';

type Method = 'backup-code' | 'recovery-code' | 'passport-friends' | 'email-and-phone-codes' | 'id-check';

const waitHours = (id: string) => SECURITY.recovery.find((r) => r.id === id)?.waitHours ?? 0;
const friendsRule = SECURITY.recovery.find((r) => r.id === 'passport-friends')!;

const event = (db: Db, userId: string, type: string, payload: Record<string, unknown>, now: Date) =>
  appendToStream(db, userId, { id: newId('event', now.getTime()), type, occurredAt: now.toISOString(), actor: { kind: 'server', id: 'identity' }, subject: userId, payload } as never);

/**
 * "Can't sign in?" (Sign-Up and Sign-In Framework): another device, a backup or recovery code (at once); Passport
 * Friends (2 of 3 approve, then 24 hours); email and phone codes together (24 hours); an ID check through the identity
 * partner, keeping only yes or no (72 hours). While a recovery waits, the account's own devices and contacts are told
 * and can stop it. After any recovery: 24 restricted hours and every other device signed out. Also "Someone else got
 * into my account", and approving a sign-in on another device or by QR code.
 */
export function recoveryModule(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    /** Tells the account's own email and phone that someone is getting back in, with a way to stop it. */
    async function warnOwner(userId: string, method: Method, readyAt: Date | null) {
      const u = (await ctx.db.query<{ email: string | null; email_confirmed_at: string | null }>('SELECT email, email_confirmed_at FROM users WHERE id = $1', [userId]))[0];
      const when = readyAt ? ` It can finish after ${readyAt.toUTCString()}.` : '';
      if (u?.email && u.email_confirmed_at)
        await ctx.providers.email.send({
          from: 'no-reply',
          to: u.email,
          subject: 'Someone is getting back into your Yuhshi account',
          text: `Someone asked to get back into your Yuhshi account (${method.replace(/-/g, ' ')}).${when}\n\nIf this was you, there is nothing to do.\nIf it wasn't you, sign in and go to Settings › Security to stop it: ${appOrigin(ctx.siteOrigin)}/settings/security`,
        });
    }

    async function startRequest(userId: string, method: Method, status: 'waiting-approvals' | 'waiting' | 'ready', readyAt: Date | null, partnerRef: string | null = null) {
      const now = ctx.now();
      const id = newId('recovery', now.getTime());
      const secret = randomToken();
      await ctx.db.query('INSERT INTO recovery_requests (id, user_id, method, status, secret_hash, ready_at, partner_ref, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
        id,
        userId,
        method,
        status,
        hashToken(secret),
        readyAt?.toISOString() ?? null,
        partnerRef,
        now.toISOString(),
      ]);
      await event(ctx.db, userId, 'recovery.started', { method }, now);
      if (method !== 'backup-code' && method !== 'recovery-code') await warnOwner(userId, method, readyAt);
      return { id, secret };
    }

    /** A request for an account that does not exist looks exactly like a real one. */
    const decoy = () => ({ id: newId('recovery', ctx.now().getTime()), secret: randomToken() });

    // Backup or recovery code: back in at once (with the restricted hours).
    app.post<{ Body: { identifier?: unknown; code?: unknown; deviceName?: unknown; cookie?: unknown } }>('/v1/recover/code', async (req, reply) => {
      const now = ctx.now();
      const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().toLowerCase() : '';
      const key = `recover:${hashToken(identifier)}`;
      const wait = await waitLeft(ctx.db, key, now);
      if (wait) return fail(reply, 'rateLimited', waitWords(wait), { retryAfter: wait });
      const found = await findAccount(ctx, identifier);
      const hash = codeHash(cleanCode(req.body?.code));
      const used = found
        ? (await ctx.db.query<{ kind: string }>('UPDATE recovery_codes SET used_at = $3 WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING kind', [found.user.id, hash, now.toISOString()]))[0]
        : undefined;
      if (!found || !used) {
        const w = await wrongTry(ctx.db, key, now);
        return w ? fail(reply, 'rateLimited', waitWords(w), { retryAfter: w }) : fail(reply, 'unauthenticated', "That code didn't work. Check it, or try another way.", { field: 'code' });
      }
      await rightTry(ctx.db, key);
      await finishRecovery(ctx.db, found.user.id, used.kind === 'recovery' ? 'recovery-code' : 'backup-code', now);
      return signedIn(ctx, req, reply, { userId: found.user.id, method: 'recovery' });
    });

    // The ways that wait: Passport Friends, email and phone codes together, or an ID check.
    app.post<{ Body: { identifier?: unknown; method?: unknown; country?: unknown } }>('/v1/recover/start', async (req, reply) => {
      const method = req.body?.method;
      if (method !== 'passport-friends' && method !== 'email-and-phone-codes' && method !== 'id-check') return fail(reply, 'invalid', 'Choose a way to get back in.', { field: 'method' });
      // Whether the ID check is offered depends only on the country chosen on this device, never on the account, so
      // the answer says nothing about whether an account exists.
      if (method === 'id-check') {
        const here = typeof req.body?.country === 'string' && /^[A-Za-z]{2}$/.test(req.body.country) ? req.body.country.toUpperCase() : null;
        const partner = ctx.providers.identityCheck;
        if (!partner || (partner.available && !(await partner.available(here)))) return fail(reply, 'unavailable', 'The ID check is not available in your country yet. Try another way back in.');
      }
      const found = await findAccount(ctx, req.body?.identifier);
      const now = ctx.now();
      if (!found) return reply.status(202).send({ ok: true, ...decoy(), method, status: method === 'passport-friends' ? 'waiting-approvals' : 'waiting-codes' });
      const u = found.user;
      if (method === 'passport-friends') {
        const friends = await ctx.db.query<{ friend_id: string }>('SELECT friend_id FROM recovery_friends WHERE user_id = $1', [u.id]);
        if (friends.length < friendsRule.approvalsNeeded!) return reply.status(202).send({ ok: true, ...decoy(), method, status: 'waiting-approvals' });
        const r = await startRequest(u.id, method, 'waiting-approvals', null);
        return reply.status(202).send({ ok: true, ...r, method, status: 'waiting-approvals', approvalsNeeded: friendsRule.approvalsNeeded });
      }
      if (method === 'email-and-phone-codes') {
        // A phone code is never the only proof: both codes are needed, then 24 hours.
        const phone = await accountPhone(ctx, u);
        if (!phone || !u.email || !u.email_confirmed_at) return reply.status(202).send({ ok: true, ...decoy(), method, status: 'waiting-codes' });
        const r = await startRequest(u.id, method, 'waiting', null);
        const e = await issueCode(ctx, { purpose: 'recover', channel: 'email', target: u.email, userId: u.id });
        // A text that could not be sent answers like an unknown account (no partner here says nothing about the person).
        const p = await issueCode(ctx, { purpose: 'recover', channel: 'phone', target: phone, userId: u.id }).catch(() => null);
        if (!p) {
          await ctx.db.query("UPDATE recovery_requests SET status = 'cancelled', ended_at = $2 WHERE id = $1", [r.id, ctx.now().toISOString()]);
          return reply.status(202).send({ ok: true, ...decoy(), method, status: 'waiting-codes' });
        }
        if ('limit' in e || 'limit' in p) return fail(reply, 'rateLimited', 'Too many codes for now. Try again tomorrow, or try another way.');
        return reply.status(202).send({ ok: true, ...r, method, status: 'waiting-codes', emailCodeId: e.id, phoneCodeId: p.id });
      }
      // ID check through the identity partner: only yes or no comes back, compared with the account's real name.
      const partner = ctx.providers.identityCheck!;
      const realName = (await ctx.db.query<{ real_name: string | null }>('SELECT real_name FROM users WHERE id = $1', [u.id]))[0]?.real_name;
      if (!realName) return reply.status(202).send({ ok: true, ...decoy(), method, status: 'id-check', url: null });
      const r = await startRequest(u.id, method, 'waiting', null);
      let started: { ref: string; url: string };
      try {
        started = await partner.start({ requestId: r.id, realName, returnUrl: `${appOrigin(ctx.siteOrigin)}/recover#id=${r.id}`, country: u.country ?? null });
      } catch (err) {
        if (!(err instanceof NoPartner || err instanceof IdentityCheckError)) throw err;
        // The same answer an unknown account gets, so a partner gap in the account's own country reveals nothing.
        await ctx.db.query("UPDATE recovery_requests SET status = 'cancelled', ended_at = $2 WHERE id = $1", [r.id, ctx.now().toISOString()]);
        return reply.status(202).send({ ok: true, ...decoy(), method, status: 'id-check', url: null });
      }
      // The partner's reference can hold a session token, so it is kept sealed (G5).
      await ctx.db.query('UPDATE recovery_requests SET partner_ref = $2 WHERE id = $1', [r.id, await seal(ctx.vault, started.ref)]);
      return reply.status(202).send({ ok: true, ...r, method, status: 'id-check', url: started.url, readyAt: new Date(now.getTime() + waitHours('id-check') * 3600_000).toISOString() });
    });

    app.post<{ Body: { id?: unknown; secret?: unknown; emailCodeId?: unknown; emailCode?: unknown; phoneCodeId?: unknown; phoneCode?: unknown } }>('/v1/recover/codes', async (req, reply) => {
      const r = await requestFor(ctx.db, req.body?.id, req.body?.secret);
      if (!r || r.method !== 'email-and-phone-codes' || r.status !== 'waiting' || r.ready_at) return fail(reply, 'invalid', 'That request has ended. Start again.');
      const e = await takeCode(ctx, String(req.body?.emailCodeId ?? ''), cleanCode(req.body?.emailCode), ['recover']);
      const p = await takeCode(ctx, String(req.body?.phoneCodeId ?? ''), cleanCode(req.body?.phoneCode), ['recover']);
      if (!e.ok || !p.ok || e.row.user_id !== r.user_id || p.row.user_id !== r.user_id) return fail(reply, 'invalid', "One of the codes isn't right, or has expired. Ask for new ones.", { field: 'code' });
      const readyAt = new Date(ctx.now().getTime() + waitHours('email-and-phone-codes') * 3600_000);
      await ctx.db.query('UPDATE recovery_requests SET ready_at = $2 WHERE id = $1', [r.id, readyAt.toISOString()]);
      await warnOwner(r.user_id, 'email-and-phone-codes', readyAt);
      return reply.send({ ok: true, status: 'waiting', readyAt: readyAt.toISOString() });
    });

    // Where a request stands; the new device asks now and then.
    app.post<{ Body: { id?: unknown; secret?: unknown } }>('/v1/recover/status', async (req, reply) => {
      const r = await requestFor(ctx.db, req.body?.id, req.body?.secret);
      if (!r) return reply.send({ ok: true, status: 'waiting', readyAt: null, approvals: 0 });
      await refreshIdCheck(r);
      const fresh = (await requestFor(ctx.db, req.body?.id, req.body?.secret))!;
      return reply.send({ ok: true, status: fresh.status, readyAt: fresh.ready_at ? new Date(fresh.ready_at).toISOString() : null, approvals: fresh.approvals.length });
    });

    async function refreshIdCheck(r: RequestRow) {
      if (r.method !== 'id-check' || r.ready_at || r.status !== 'waiting' || !r.partner_ref) return;
      const realName = (await ctx.db.query<{ real_name: string | null }>('SELECT real_name FROM users WHERE id = $1', [r.user_id]))[0]?.real_name ?? '';
      const ref = await unseal(ctx.vault, r.partner_ref);
      const outcome = r.partner_outcome ?? (ref ? await ctx.providers.identityCheck?.outcome(ref, realName) : 'failed');
      if (outcome === 'match') {
        // Yes: the person matches the account. Only that yes is kept, then 72 hours from the request.
        await ctx.db.query('UPDATE recovery_requests SET ready_at = $2, partner_ref = NULL, partner_outcome = NULL WHERE id = $1', [r.id, new Date(new Date(r.created_at).getTime() + waitHours('id-check') * 3600_000).toISOString()]);
      } else if (outcome === 'no-match' || outcome === 'failed') {
        await ctx.db.query("UPDATE recovery_requests SET status = 'refused', ended_at = $2, partner_ref = NULL, partner_outcome = NULL WHERE id = $1", [r.id, ctx.now().toISOString()]);
      }
    }

    // Smile ID sends each result to Yuhshi's callback. Only a signed callback counts; the name on the ID is compared
    // with the account's real name here and dropped, and only yes or no is kept until the request is checked.
    app.post<{ Body: Record<string, unknown> }>(callbackPath('smile-id'), async (req, reply) => {
      const smile = await smilePartner({ db: ctx.db, vault: ctx.vault, environment: ctx.environment, fetch: ctx.fetch, siteOrigin: ctx.siteOrigin });
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!smile) return reply.status(404).send({ ok: false });
      if (!(await smile.verifyCallback(body))) return reply.status(401).send({ ok: false });
      const id = smile.callbackRef(body);
      const r = id ? (await ctx.db.query<RequestRow>("SELECT * FROM recovery_requests WHERE id = $1 AND method = 'id-check' AND status = 'waiting'", [id]))[0] : undefined;
      // Unknown or finished requests are acknowledged and ignored, so the partner does not keep retrying.
      if (!r) return reply.send({ ok: true });
      const realName = (await ctx.db.query<{ real_name: string | null }>('SELECT real_name FROM users WHERE id = $1', [r.user_id]))[0]?.real_name ?? '';
      await ctx.db.query('UPDATE recovery_requests SET partner_outcome = $2 WHERE id = $1', [r.id, smile.callbackOutcome(body, realName)]);
      return reply.send({ ok: true });
    });

    app.post<{ Body: { id?: unknown; secret?: unknown; deviceName?: unknown; cookie?: unknown } }>('/v1/recover/finish', async (req, reply) => {
      const now = ctx.now();
      const r = await requestFor(ctx.db, req.body?.id, req.body?.secret);
      if (r) await refreshIdCheck(r);
      const fresh = r ? await requestFor(ctx.db, req.body?.id, req.body?.secret) : undefined;
      if (!fresh || fresh.status === 'cancelled' || fresh.status === 'refused' || fresh.status === 'done') return fail(reply, 'invalid', 'That request has ended. If it was stopped from the account, it was not you, or start again.');
      if (!fresh.ready_at || new Date(fresh.ready_at) > now)
        return fail(reply, 'forbidden', fresh.ready_at ? `You can finish after ${new Date(fresh.ready_at).toUTCString()}.` : 'This request is still waiting.', { retryAfter: fresh.ready_at ? Math.ceil((new Date(fresh.ready_at).getTime() - now.getTime()) / 1000) : 3600 });
      const done = await ctx.db.query<{ id: string }>("UPDATE recovery_requests SET status = 'done', ended_at = $2 WHERE id = $1 AND status IN ('waiting', 'ready') RETURNING id", [fresh.id, now.toISOString()]);
      if (!done[0]) return fail(reply, 'invalid', 'That request has ended.');
      await finishRecovery(ctx.db, fresh.user_id, fresh.method as Method, now);
      return signedIn(ctx, req, reply, { userId: fresh.user_id, method: 'recovery' });
    });

    // ---------- Passport Friends: choose them, and approve a friend's request ----------

    app.put<{ Body: { friendIds?: unknown } }>('/v1/me/recovery-friends', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      const had = Number((await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM recovery_friends WHERE user_id = $1', [session.userId]))[0]?.n ?? 0);
      if (had && !(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      const ids = Array.isArray(req.body?.friendIds) ? [...new Set(req.body!.friendIds.filter((x): x is string => typeof x === 'string'))] : [];
      if (ids.length !== friendsRule.friends) return fail(reply, 'invalid', `Choose ${friendsRule.friends} Passport Friends.`, { field: 'friendIds' });
      // Only Passport Friends: both keep in touch, and neither has blocked the other.
      for (const id of ids) {
        const ok = await ctx.db.query(
          `SELECT 1 FROM keep_in_touch x JOIN keep_in_touch y ON y.user_id = x.other_id AND y.other_id = x.user_id
            WHERE x.user_id = $1 AND x.other_id = $2 AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = $1))`,
          [session.userId, id],
        );
        if (!ok[0]) return fail(reply, 'invalid', 'Choose only Passport Friends: people you both keep in touch with.', { field: 'friendIds' });
      }
      await ctx.db.transaction(async (tx) => {
        await tx.query('DELETE FROM recovery_friends WHERE user_id = $1', [session.userId]);
        for (const id of ids) await tx.query('INSERT INTO recovery_friends (user_id, friend_id, added_at) VALUES ($1, $2, $3)', [session.userId, id, now.toISOString()]);
        await event(tx, session.userId, 'security.changed', { kind: 'passport-friends-chosen' }, now);
      });
      return reply.send({ ok: true });
    });

    app.get('/v1/me/recovery-friends', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<{ friend_id: string; display_name: string | null; name: string | null }>(
        "SELECT f.friend_id, u.display_name, n.name FROM recovery_friends f JOIN users u ON u.id = f.friend_id LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current' WHERE f.user_id = $1",
        [session.userId],
      );
      return reply.send({ ok: true, friends: rows.map((r) => ({ userId: r.friend_id, displayName: r.display_name, username: r.name })) });
    });

    // Requests from friends who asked for help getting back in. The friend sees who, never how or where from.
    app.get('/v1/me/recovery-asks', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<{ id: string; user_id: string; display_name: string | null; name: string | null; created_at: string; approvals: string[] }>(
        `SELECT r.id, r.user_id, u.display_name, n.name, r.created_at, r.approvals FROM recovery_requests r
           JOIN recovery_friends f ON f.user_id = r.user_id AND f.friend_id = $1
           JOIN users u ON u.id = r.user_id LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current'
          WHERE r.method = 'passport-friends' AND r.status = 'waiting-approvals' AND r.created_at > $2`,
        [session.userId, new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString()],
      );
      return reply.send({
        ok: true,
        asks: rows.map((r) => ({ id: r.id, person: { userId: r.user_id, displayName: r.display_name, username: r.name }, askedAt: new Date(r.created_at).toISOString(), approvedByYou: r.approvals.includes(session.userId) })),
      });
    });

    app.post<{ Params: { id: string }; Body: { decision?: unknown } }>('/v1/me/recovery-asks/:id', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const r = (await ctx.db.query<RequestRow>(
        "SELECT r.* FROM recovery_requests r JOIN recovery_friends f ON f.user_id = r.user_id AND f.friend_id = $2 WHERE r.id = $1 AND r.status = 'waiting-approvals'",
        [req.params.id, session.userId],
      ))[0];
      if (!r) return fail(reply, 'notFound', 'That request has ended.');
      if (req.body?.decision === 'not-them') {
        // A friend who thinks it is not really their friend stops the request at once.
        await ctx.db.query("UPDATE recovery_requests SET status = 'refused', ended_at = $2 WHERE id = $1", [r.id, now.toISOString()]);
        return reply.send({ ok: true, status: 'refused' });
      }
      if (req.body?.decision !== 'approve') return fail(reply, 'invalid', 'Choose approve, or not them.');
      // Approving helps someone into an account: Confirm it's you first.
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      const approvals = [...new Set([...r.approvals, session.userId])];
      const enough = approvals.length >= friendsRule.approvalsNeeded!;
      const readyAt = enough ? new Date(now.getTime() + waitHours('passport-friends') * 3600_000) : null;
      await ctx.db.query('UPDATE recovery_requests SET approvals = $2, status = $3, ready_at = $4 WHERE id = $1', [r.id, approvals, enough ? 'waiting' : 'waiting-approvals', readyAt?.toISOString() ?? null]);
      if (enough) await warnOwner(r.user_id, 'passport-friends', readyAt);
      return reply.send({ ok: true, status: enough ? 'waiting' : 'waiting-approvals', approvals: approvals.length });
    });

    // The account's own devices see and can stop any recovery in progress.
    app.get('/v1/me/recovery', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<RequestRow>("SELECT * FROM recovery_requests WHERE user_id = $1 AND status IN ('waiting-approvals', 'waiting', 'ready') ORDER BY created_at DESC", [session.userId]);
      return reply.send({ ok: true, requests: rows.map((r) => ({ id: r.id, method: r.method, status: r.status, askedAt: new Date(r.created_at).toISOString(), readyAt: r.ready_at ? new Date(r.ready_at).toISOString() : null })) });
    });

    // Stopping a recovery is a safety tool: never behind Confirm it's you.
    app.post<{ Params: { id: string } }>('/v1/me/recovery/:id/stop', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const done = await ctx.db.query<{ id: string }>(
        "UPDATE recovery_requests SET status = 'cancelled', ended_at = $3 WHERE id = $1 AND user_id = $2 AND status IN ('waiting-approvals', 'waiting', 'ready') RETURNING id",
        [req.params.id, session.userId, ctx.now().toISOString()],
      );
      if (!done[0]) return fail(reply, 'notFound', 'That request has already ended.');
      return reply.send({ ok: true });
    });

    // "Someone else got into my account": every device is signed out and sign-in stops until a recovery. A safety
    // tool, so it is never behind Confirm it's you.
    app.post('/v1/me/freeze', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      await ctx.db.transaction(async (tx) => {
        await tx.query('UPDATE users SET frozen_at = $2 WHERE id = $1', [session.userId, now.toISOString()]);
        await tx.query('UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL', [session.userId, now.toISOString()]);
        await forgetDevices(tx, session.userId);
        await tx.query("UPDATE recovery_requests SET status = 'cancelled', ended_at = $2 WHERE user_id = $1 AND status IN ('waiting-approvals', 'waiting', 'ready')", [session.userId, now.toISOString()]);
        await event(tx, session.userId, 'security.changed', { kind: 'paused-someone-else-got-in' }, now);
      });
      return reply.send({ ok: true, message: "Your account is paused and every device is signed out. Use \"Can't sign in?\" to get back in safely." });
    });

    // ---------- Approve on another device, and QR sign-in ----------

    app.post<{ Body: { identifier?: unknown; deviceName?: unknown } }>('/v1/auth/approve/start', async (req, reply) => {
      const now = ctx.now();
      const found = req.body?.identifier === undefined ? null : await findAccount(ctx, req.body.identifier);
      const id = newId('approval', now.getTime());
      const code = sixDigits();
      const poll = randomToken();
      const minutes = SECURITY.approveOnAnotherDevice.minutes;
      await ctx.db.query('INSERT INTO device_approvals (id, user_id, code_hash, poll_hash, device_name, status, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
        id,
        found?.user.id ?? null,
        codeHash(code),
        hashToken(poll),
        cleanDeviceName(req.body?.deviceName),
        'waiting',
        now.toISOString(),
        new Date(now.getTime() + minutes * 60_000).toISOString(),
      ]);
      // The same answer for every name typed: the code only works on a device already signed in to that account.
      return reply.status(202).send({ ok: true, id, poll, code, qrUrl: `${appOrigin(ctx.siteOrigin)}/settings/security#approve=${id}&code=${code}`, expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString() });
    });

    app.post<{ Body: { id?: unknown; poll?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown } }>('/v1/auth/approve/poll', async (req, reply) => {
      const now = ctx.now();
      const row = (await ctx.db.query<{ id: string; user_id: string | null; poll_hash: string; status: string; expires_at: string; device_name: string | null; approved_by: string | null }>(
        'SELECT * FROM device_approvals WHERE id = $1',
        [String(req.body?.id ?? '')],
      ))[0];
      if (!row || !sameHash(row.poll_hash, hashToken(String(req.body?.poll ?? '')))) return fail(reply, 'notFound', 'That request has ended. Start again.');
      if (row.status === 'declined') return reply.send({ ok: true, status: 'declined' });
      if (row.status === 'waiting') return reply.send({ ok: true, status: new Date(row.expires_at) <= now ? 'expired' : 'waiting' });
      if (row.status !== 'approved' || !row.user_id) return fail(reply, 'notFound', 'That request has ended. Start again.');
      const used = await ctx.db.query<{ id: string }>("UPDATE device_approvals SET status = 'used' WHERE id = $1 AND status = 'approved' RETURNING id", [row.id]);
      if (!used[0]) return fail(reply, 'notFound', 'That request has ended. Start again.');
      return signedIn(ctx, req, reply, { userId: row.user_id, method: row.approved_by === 'qr' ? 'qr' : 'other-device' });
    });

    // On the signed-in device: requests waiting for this account (from "Approve on another device").
    app.get('/v1/me/approvals', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<{ id: string; device_name: string | null; created_at: string }>(
        "SELECT id, device_name, created_at FROM device_approvals WHERE user_id = $1 AND status = 'waiting' AND expires_at > $2 ORDER BY created_at DESC",
        [session.userId, ctx.now().toISOString()],
      );
      return reply.send({ ok: true, approvals: rows.map((r) => ({ id: r.id, deviceName: r.device_name ?? 'A new device', askedAt: new Date(r.created_at).toISOString() })) });
    });

    // Approve with the 6-digit code shown on the new device (typed, or carried in the QR code), or decline.
    app.post<{ Params: { id: string }; Body: { code?: unknown; decision?: unknown; via?: unknown } }>('/v1/me/approvals/:id', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      const row = (await ctx.db.query<{ id: string; user_id: string | null; code_hash: string; status: string; expires_at: string }>("SELECT * FROM device_approvals WHERE id = $1 AND status = 'waiting'", [req.params.id]))[0];
      if (!row || new Date(row.expires_at) <= now || (row.user_id && row.user_id !== session.userId)) return fail(reply, 'notFound', 'That request has ended. Ask for a new one on the other device.');
      if (req.body?.decision === 'decline') {
        await ctx.db.query("UPDATE device_approvals SET status = 'declined' WHERE id = $1", [row.id]);
        return reply.send({ ok: true, status: 'declined' });
      }
      const key = `approve:${row.id}`;
      if (!sameHash(row.code_hash, codeHash(cleanCode(req.body?.code)))) {
        const w = await wrongTry(ctx.db, key, now);
        if (w) await ctx.db.query("UPDATE device_approvals SET status = 'declined' WHERE id = $1", [row.id]);
        return fail(reply, 'invalid', "That code doesn't match the one on the other device.", { field: 'code' });
      }
      // Letting a new device in is a sensitive change: Confirm it's you first.
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      await ctx.db.query("UPDATE device_approvals SET status = 'approved', user_id = $2, approved_by = $3 WHERE id = $1", [row.id, session.userId, req.body?.via === 'qr' ? 'qr' : 'device']);
      await appendToStream(ctx.db, session.userId, {
        id: newId('event', now.getTime()),
        type: 'security.changed',
        occurredAt: now.toISOString(),
        actor: { kind: 'user', id: session.userId },
        subject: session.userId,
        payload: { kind: req.body?.via === 'qr' ? 'qr-sign-in-approved' : 'device-sign-in-approved' },
      } as never);
      return reply.send({ ok: true, status: 'approved' });
    });
  };
}

interface RequestRow {
  id: string;
  user_id: string;
  method: string;
  status: string;
  secret_hash: string;
  ready_at: string | null;
  partner_ref: string | null;
  partner_outcome: 'match' | 'no-match' | 'failed' | null;
  approvals: string[];
  created_at: string;
}

async function requestFor(db: Db, id: unknown, secret: unknown): Promise<RequestRow | undefined> {
  if (typeof id !== 'string' || typeof secret !== 'string') return undefined;
  const row = (await db.query<RequestRow>('SELECT * FROM recovery_requests WHERE id = $1', [id]))[0];
  return row && sameHash(row.secret_hash, hashToken(secret)) ? row : undefined;
}

/** After any recovery: every other device signed out, the pause lifted, and 24 restricted hours. */
async function finishRecovery(db: Db, userId: string, method: Method, now: Date) {
  const until = new Date(now.getTime() + SECURITY.afterRecoveryRestrictedHours * 3600_000);
  await db.transaction(async (tx) => {
    await tx.query('UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL', [userId, now.toISOString()]);
    // Trusted devices are forgotten: every device passes the two-step check again after a recovery.
    await forgetDevices(tx, userId);
    await tx.query('UPDATE users SET frozen_at = NULL, restricted_until = $2 WHERE id = $1', [userId, until.toISOString()]);
    await tx.query("UPDATE recovery_requests SET status = 'cancelled', ended_at = $2 WHERE user_id = $1 AND status IN ('waiting-approvals', 'waiting', 'ready')", [userId, now.toISOString()]);
    await event(tx, userId, 'recovery.completed', { method, restrictedUntil: until.toISOString() }, now);
  });
}
