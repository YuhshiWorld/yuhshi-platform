import type { FastifyInstance } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { appendToStream } from '@yuhshi/db';
import { cleanDeviceName, createSession, requireSession, sessionCookie } from '../auth';
import { fail, type AppContext } from '../server';
import { requireConfirmed, requireNotRestricted } from '../sign-in';
import { hasOtherStrongWay } from './security';
import type { StoredPasskey } from '../webauthn';

const CHALLENGE_MINUTES = 5;

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: string;
  counter: string | number;
  transports: string[];
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const toStored = (r: PasskeyRow): StoredPasskey => ({ id: r.id, publicKey: r.public_key, counter: Number(r.counter), transports: r.transports });

/**
 * Passkeys (L4, L17): sign in with face, fingerprint or the phone's PIN, with nothing to type and
 * nothing to steal. Offered after the first sign-in; works offline on the phone's side. Only the
 * public half of each passkey reaches Yuhshi. Staff must use a passkey for the private side (L21).
 */
export function passkeysModule(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    async function takeChallenge(id: string, purpose: 'register' | 'signin', userId: string | null): Promise<string | null> {
      const now = ctx.now().toISOString();
      const rows = await ctx.db.query<{ challenge: string; user_id: string | null }>(
        'UPDATE webauthn_challenges SET used_at = $2 WHERE id = $1 AND purpose = $3 AND used_at IS NULL AND expires_at > $2 RETURNING challenge, user_id',
        [id, now, purpose],
      );
      const row = rows[0];
      if (!row || (userId !== null && row.user_id !== userId)) return null;
      return row.challenge;
    }

    async function saveChallenge(challenge: string, purpose: 'register' | 'signin', userId: string | null) {
      const now = ctx.now();
      const id = newId('challenge', now.getTime());
      await ctx.db.query('INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at) VALUES ($1, $2, $3, $4, $5)', [
        id,
        userId,
        challenge,
        purpose,
        new Date(now.getTime() + CHALLENGE_MINUTES * 60 * 1000).toISOString(),
      ]);
      return id;
    }

    app.post('/v1/passkeys/register/options', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const me = (await ctx.db.query<{ email: string; display_name: string | null; name: string | null }>(
        "SELECT u.email, u.display_name, n.name FROM users u LEFT JOIN usernames n ON n.owner_id = u.id AND n.status = 'current' WHERE u.id = $1",
        [session.userId],
      ))[0]!;
      const existing = await ctx.db.query<PasskeyRow>('SELECT * FROM passkeys WHERE user_id = $1', [session.userId]);
      const { challenge, options } = await ctx.webauthn.registrationOptions({
        userId: session.userId,
        // The passkey shows the username, never the real name (L19).
        userName: me.name ? `@${me.name}` : me.email,
        displayName: me.display_name ?? (me.name ? `@${me.name}` : 'Yuhshi'),
        exclude: existing.map(toStored),
      });
      const challengeId = await saveChallenge(challenge, 'register', session.userId);
      return reply.send({ ok: true, challengeId, options });
    });

    app.post<{ Body: { challengeId?: unknown; response?: unknown; name?: unknown } }>('/v1/passkeys/register/verify', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const challenge = await takeChallenge(String(req.body?.challengeId ?? ''), 'register', session.userId);
      if (!challenge) return fail(reply, 'invalid', 'That took too long. Try adding the passkey again.');
      const passkey = await ctx.webauthn.verifyRegistration({ response: req.body?.response, expectedChallenge: challenge });
      if (!passkey) return fail(reply, 'invalid', 'The passkey could not be added. Try again.');
      const now = ctx.now();
      const name = cleanDeviceName(req.body?.name) ?? 'Passkey';
      const saved = await ctx.db.transaction(async (tx) => {
        const taken = (await tx.query<{ user_id: string }>('SELECT user_id FROM passkeys WHERE id = $1', [passkey.id]))[0];
        if (taken) return false;
        await tx.query('INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
          passkey.id,
          session.userId,
          passkey.publicKey,
          passkey.counter,
          passkey.transports,
          name,
          now.toISOString(),
        ]);
        await appendToStream(tx, session.userId, {
          id: newId('event', now.getTime()),
          type: 'passkey.added',
          occurredAt: now.toISOString(),
          actor: { kind: 'server', id: 'identity' },
          subject: session.userId,
          payload: { name },
        });
        return true;
      });
      if (!saved) return fail(reply, 'conflict', 'This passkey is already on an account.');
      return reply.send({ ok: true, passkey: { id: passkey.id, name } });
    });

    app.post('/v1/auth/passkey/options', async (_req, reply) => {
      const { challenge, options } = await ctx.webauthn.authenticationOptions();
      const challengeId = await saveChallenge(challenge, 'signin', null);
      return reply.send({ ok: true, challengeId, options });
    });

    app.post<{ Body: { challengeId?: unknown; response?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown } }>('/v1/auth/passkey/finish', async (req, reply) => {
      const challenge = await takeChallenge(String(req.body?.challengeId ?? ''), 'signin', null);
      const credentialId = (req.body?.response as { id?: unknown } | undefined)?.id;
      const row = typeof credentialId === 'string' ? (await ctx.db.query<PasskeyRow>("SELECT * FROM passkeys WHERE id = $1 AND kind = 'passkey'", [credentialId]))[0] : undefined;
      // One answer for every failure, so nobody learns which passkeys exist.
      const refuse = () => fail(reply, 'unauthenticated', 'That passkey did not work. Try again, or sign in with an email link.');
      if (!challenge || !row) return refuse();
      const result = await ctx.webauthn.verifyAuthentication({ response: req.body?.response, expectedChallenge: challenge, passkey: toStored(row) });
      if (!result) return refuse();
      // A counter that goes backwards means the passkey may have been copied.
      if (Number(row.counter) > 0 && result.newCounter <= Number(row.counter)) return refuse();
      const now = ctx.now();
      const { token, sessionId } = await ctx.db.transaction(async (tx) => {
        await tx.query('UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE id = $1', [row.id, result.newCounter, now.toISOString()]);
        return createSession(tx, { userId: row.user_id, method: 'passkey', deviceName: cleanDeviceName(req.body?.deviceName), now, shared: req.body?.shared === true });
      });
      if (req.body?.cookie === true) reply.header('set-cookie', sessionCookie(token, req.body?.shared === true));
      return reply.send({ ok: true, userId: row.user_id, sessionToken: token, sessionId, shared: req.body?.shared === true });
    });

    app.get('/v1/passkeys', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<PasskeyRow>("SELECT * FROM passkeys WHERE user_id = $1 AND kind = 'passkey' ORDER BY created_at", [session.userId]);
      return reply.send({
        ok: true,
        passkeys: rows.map((r) => ({ id: r.id, name: r.name, addedAt: new Date(r.created_at).toISOString(), lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null })),
      });
    });

    app.delete<{ Params: { id: string } }>('/v1/passkeys/:id', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const now = ctx.now();
      // Removing a passkey is a sensitive change (Confirm it's you), waits during the restricted hours after a
      // recovery, and never removes the last strong way in (passkey, password, or Google, Microsoft or Apple).
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await hasOtherStrongWay(ctx.db, session.userId, 'passkey', req.params.id))) return fail(reply, 'conflict', 'Add a password first. Every account keeps a passkey, a password, or Google, Microsoft or Apple.');
      const removed = await ctx.db.transaction(async (tx) => {
        const rows = await tx.query<{ name: string }>("DELETE FROM passkeys WHERE id = $1 AND user_id = $2 AND kind = 'passkey' RETURNING name", [req.params.id, session.userId]);
        if (!rows[0]) return false;
        await appendToStream(tx, session.userId, {
          id: newId('event', now.getTime()),
          type: 'passkey.removed',
          occurredAt: now.toISOString(),
          actor: { kind: 'user', id: session.userId },
          subject: session.userId,
          payload: { name: rows[0].name },
        });
        return true;
      });
      if (!removed) return fail(reply, 'notFound', 'That passkey is not on your account.');
      // Another strong way in always stays, so removing a passkey never locks anyone out (L17).
      return reply.send({ ok: true });
    });
  };
}
