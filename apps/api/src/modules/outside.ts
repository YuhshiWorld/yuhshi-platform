import type { FastifyInstance, FastifyReply } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { appendToStream, type Db } from '@yuhshi/db';
import { vaultName } from '@yuhshi/providers';
import { waysIn } from '@yuhshi/registers';
import { connectors } from '@yuhshi/registers/partners';
import { appOrigin as appOriginOf, cleanDeviceName, createSession, hashToken, randomToken, requireSession, sessionCookie } from '../auth';
import { OUTSIDE_PROVIDERS, PROVIDERS, authorizeUrl, exchangeCode, revokeApple, verifyIdToken, type OutsideProvider } from '../oidc';
import { seal, unseal } from '../seal';
import { fail, type AppContext } from '../server';
import { requireConfirmed, requireNotRestricted } from '../sign-in';
import { hasOtherStrongWay } from './security';
import { openTicket, twoStepNeeded } from '../two-step';
import { safeNext } from './identity';

const FLOW_MINUTES = 10;
const CONFIRM_MINUTES = 15;
const PREFILL_MINUTES = 60;

/** Plain reasons the app shows after a return from Google, Microsoft or Apple (never a technical error). */
export const OUTSIDE_RESULTS = {
  cancelled: 'You closed the sign-in window. Nothing was changed.',
  expired: 'That sign-in took too long or was already used. Try again.',
  failed: 'We could not confirm that sign-in. Try again, or continue with email.',
  'email-taken': 'This email already has a Yuhshi account. Sign in with your email link, then connect this way in from Security in Settings.',
  'no-email': 'We did not get an email address. Continue with email instead.',
  'confirm-email': 'Check your email: open the link we sent to finish signing up.',
  'already-linked': 'That account is already connected to a different Yuhshi account.',
  'already-connected': 'You already have one connected. Remove it first to connect a different one.',
  connected: 'Connected. You can now use it to sign in.',
  'not-available': 'That way in is not available here yet. Continue with email.',
} as const;
export type OutsideResult = keyof typeof OUTSIDE_RESULTS;

/**
 * The provider's permanent number is kept only as a scrambled lookup value (Community Guidelines privacy row):
 * the same person always gives the same value, but it cannot be turned back into their Google, Microsoft or Apple id.
 */
export function subjectKey(p: OutsideProvider, subject: string): string {
  return hashToken(`outside:${p}:${subject}`);
}

function isProvider(p: string): p is OutsideProvider {
  return (OUTSIDE_PROVIDERS as readonly string[]).includes(p);
}

function label(p: OutsideProvider): string {
  return waysIn.outside.find((o) => o.id === p)?.label.en ?? p;
}

/**
 * Outside sign-in (L17): Google, Microsoft and Apple, after Yuhshi's own ways in. Every option leads to the
 * same steps (confirmed email, names, username, age check before contact). Matching is by the provider's
 * permanent number; an email that already has an account is never joined automatically. Keys come from the
 * vault through the Connections screen; a way in shows only where staff switched it on for the country.
 */
export function outsideModule(ctx: AppContext) {
  const env = ctx.environment;
  const appOrigin = appOriginOf(ctx.siteOrigin);
  const redirectUri = (p: OutsideProvider) => `${appOrigin}/v1/auth/outside/${p}/callback`;

  async function creds(p: OutsideProvider): Promise<Record<string, string> | null> {
    const c = connectors.connectors.find((x) => x.id === PROVIDERS[p].connector)!;
    const out: Record<string, string> = {};
    for (const f of c.fields) {
      const v = await ctx.vault.get(vaultName(c.id, env, f.id));
      if (!v) return null;
      out[f.id] = v;
    }
    return out;
  }

  /** Switched on by staff for this country, with keys that passed their check (Connections screen). */
  async function availableIn(p: OutsideProvider, country: string | null): Promise<boolean> {
    const row = (
      await ctx.db.query<{ countries: string[]; last_test_ok: boolean | null }>('SELECT countries, last_test_ok FROM connections WHERE connector_id = $1 AND environment = $2', [
        PROVIDERS[p].connector,
        env,
      ])
    )[0];
    if (!row?.last_test_ok || !row.countries.length) return false;
    if (country && !row.countries.includes(country)) return false;
    return (await creds(p)) !== null;
  }

  const go = (reply: FastifyReply, path: string, result?: OutsideResult) => {
    const url = new URL(path, appOrigin);
    if (result) url.searchParams.set('outside', result);
    return reply.redirect(url.toString(), 303);
  };

  async function register(db: Db, userId: string, email: string, p: OutsideProvider, now: Date) {
    // Only verified emails reach here (by the provider, or by Yuhshi's own link for Microsoft).
    await db.query('INSERT INTO users (id, email, email_confirmed_at) VALUES ($1, $2, $3)', [userId, email, now.toISOString()]);
    await appendToStream(db, userId, {
      id: newId('event', now.getTime()),
      type: 'user.registered',
      occurredAt: now.toISOString(),
      actor: { kind: 'server', id: 'identity' },
      subject: userId,
      payload: { method: p },
    });
  }

  /** `subject` is the provider's id, or its scrambled key when it was already scrambled (pending confirmation). */
  async function linked(db: Db, userId: string, p: OutsideProvider, subject: string, now: Date, refreshToken: string | null, scrambled = false) {
    await db.query('INSERT INTO outside_accounts (provider, subject, user_id, added_at, last_used_at, revoke_token_seal) VALUES ($1, $2, $3, $4, $4, $5)', [
      p,
      scrambled ? subject : subjectKey(p, subject),
      userId,
      now.toISOString(),
      refreshToken && p === 'apple' ? await seal(ctx.vault, refreshToken) : null,
    ]);
    await appendToStream(db, userId, {
      id: newId('event', now.getTime()),
      type: 'outside.linked',
      occurredAt: now.toISOString(),
      actor: { kind: 'server', id: 'identity' },
      subject: userId,
      payload: { provider: p },
    });
  }

  async function startFlow(p: OutsideProvider, intent: 'signin' | 'link', userId: string | null, next: string | null, deviceName: string | null, shared = false, trust: unknown = null) {
    const c = await creds(p);
    if (!c) return null;
    const now = ctx.now();
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48);
    await ctx.db.query(
      `INSERT INTO sign_in_flows (id, provider, intent, user_id, state_hash, nonce, code_verifier, next_path, device_name, created_at, expires_at, shared, trust_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [newId('signInFlow', now.getTime()), p, intent, userId, hashToken(state), nonce, verifier, next, deviceName, now.toISOString(), new Date(now.getTime() + FLOW_MINUTES * 60 * 1000).toISOString(), shared, typeof trust === 'string' && trust ? hashToken(trust) : null],
    );
    return authorizeUrl(p, c, { state, nonce, verifier, redirectUri: redirectUri(p) });
  }

  return async (app: FastifyInstance) => {
    // Apple returns with a form POST; read it without adding a dependency.
    if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
      app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      });
    }

    /** Which outside ways in to show, in register order. Nothing from a provider loads until someone taps. */
    app.get<{ Querystring: { country?: string } }>('/v1/auth/outside', async (req, reply) => {
      const country = typeof req.query.country === 'string' && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
      const providers = [];
      for (const p of OUTSIDE_PROVIDERS) if (await availableIn(p, country)) providers.push({ id: p, label: label(p) });
      return reply.send({ ok: true, providers });
    });

    app.post<{ Params: { provider: string }; Body: { next?: unknown; deviceName?: unknown; country?: unknown; shared?: unknown } }>('/v1/auth/outside/:provider/start', async (req, reply) => {
      const p = req.params.provider;
      const country = typeof req.body?.country === 'string' && /^[A-Za-z]{2}$/.test(req.body.country) ? req.body.country.toUpperCase() : null;
      if (!isProvider(p) || !(await availableIn(p, country))) return fail(reply, 'notFound', OUTSIDE_RESULTS['not-available']);
      const url = await startFlow(p, 'signin', null, safeNext(req.body?.next), cleanDeviceName(req.body?.deviceName), req.body?.shared === true, (req.body as { trust?: unknown } | undefined)?.trust);
      if (!url) return fail(reply, 'notFound', OUTSIDE_RESULTS['not-available']);
      return reply.send({ ok: true, url });
    });

    // Connect a provider to the signed-in account (Settings). Never by email: only by signing in with it.
    app.post<{ Params: { provider: string }; Body: { next?: unknown } }>('/v1/me/outside/:provider/start', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const p = req.params.provider;
      if (!isProvider(p) || !(await availableIn(p, null))) return fail(reply, 'notFound', OUTSIDE_RESULTS['not-available']);
      const url = await startFlow(p, 'link', session.userId, safeNext(req.body?.next) ?? '/settings/security', null);
      if (!url) return fail(reply, 'notFound', OUTSIDE_RESULTS['not-available']);
      return reply.send({ ok: true, url });
    });

    const callback = async (p: string, params: Record<string, unknown>, reply: FastifyReply) => {
      if (!isProvider(p)) return go(reply, '/signin', 'failed');
      const now = ctx.now();
      const state = typeof params.state === 'string' ? params.state : '';
      const flow = (
        await ctx.db.query<{ id: string; intent: 'signin' | 'link'; user_id: string | null; nonce: string; code_verifier: string; next_path: string | null; device_name: string | null; shared: boolean; trust_hash: string | null }>(
          `UPDATE sign_in_flows SET used_at = $3 WHERE state_hash = $1 AND provider = $2 AND used_at IS NULL AND expires_at > $3
           RETURNING id, intent, user_id, nonce, code_verifier, next_path, device_name, shared, trust_hash`,
          [hashToken(state), p, now.toISOString()],
        )
      )[0];
      if (!flow) return go(reply, '/signin', 'expired');
      const back = flow.intent === 'link' ? (flow.next_path ?? '/settings/security') : '/signin';
      if (typeof params.error === 'string' || typeof params.code !== 'string') return go(reply, back, 'cancelled');
      const c = await creds(p);
      if (!c) return go(reply, back, 'not-available');
      const tokens = await exchangeCode(p, c, { code: params.code, verifier: flow.code_verifier, redirectUri: redirectUri(p), now }, ctx.httpFetch);
      const who = tokens && (await verifyIdToken(p, tokens.idToken, { clientId: PROVIDERS[p].clientId(c), nonce: flow.nonce, now }, ctx.httpFetch));
      if (!tokens || !who) return go(reply, back, 'failed');
      // Apple sends the person's name only the first time, outside the token.
      let name = who.name;
      if (p === 'apple' && typeof params.user === 'string') {
        try {
          const u = JSON.parse(params.user) as { name?: { firstName?: string; lastName?: string } };
          name = [u.name?.firstName, u.name?.lastName].filter(Boolean).join(' ') || name;
        } catch {
          // A broken extra field changes nothing: the name is only a suggestion.
        }
      }
      const existing = (await ctx.db.query<{ user_id: string }>('SELECT user_id FROM outside_accounts WHERE provider = $1 AND subject = $2', [p, subjectKey(p, who.subject)]))[0];

      if (flow.intent === 'link') {
        if (existing) return go(reply, back, existing.user_id === flow.user_id ? 'connected' : 'already-linked');
        const has = (await ctx.db.query('SELECT 1 FROM outside_accounts WHERE user_id = $1 AND provider = $2', [flow.user_id, p]))[0];
        if (has) return go(reply, back, 'already-connected');
        await ctx.db.transaction((tx) => linked(tx, flow.user_id!, p, who.subject, now, tokens.refreshToken));
        return go(reply, back, 'connected');
      }

      let userId: string;
      let isNew = false;
      if (existing) {
        userId = existing.user_id;
        await ctx.db.query('UPDATE outside_accounts SET last_used_at = $3, revoke_token_seal = COALESCE($4, revoke_token_seal) WHERE provider = $1 AND subject = $2', [
          p,
          subjectKey(p, who.subject),
          now.toISOString(),
          tokens.refreshToken && p === 'apple' ? await seal(ctx.vault, tokens.refreshToken) : null,
        ]);
      } else {
        if (!who.email) return go(reply, '/signin', 'no-email');
        if (!who.emailTrusted) {
          // Yuhshi confirms the email itself before any account exists (confirmed email is step one for every way in).
          const token = randomToken();
          await ctx.db.query('INSERT INTO outside_pending (token_hash, provider, subject, email, next_path, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', [
            hashToken(token),
            p,
            subjectKey(p, who.subject),
            who.email,
            flow.next_path,
            new Date(now.getTime() + CONFIRM_MINUTES * 60 * 1000).toISOString(),
          ]);
          await ctx.providers.email.send({
            from: 'no-reply',
            to: who.email,
            subject: 'Confirm your email for Yuhshi',
            text: `Open this link within ${CONFIRM_MINUTES} minutes to confirm your email and finish signing up with ${label(p).replace('Continue with ', '')}:\n\n${appOrigin}/signin#confirm=${token}\n\nIf you didn't ask for this, you can ignore this email.`,
          });
          return go(reply, '/signin', 'confirm-email');
        }
        const taken = (await ctx.db.query('SELECT 1 FROM users WHERE email = $1', [who.email]))[0];
        if (taken) return go(reply, '/signin', 'email-taken');
        userId = newId('user', now.getTime());
        isNew = true;
        await ctx.db.transaction(async (tx) => {
          await register(tx, userId, who.email!, p, now);
          await linked(tx, userId, p, who.subject, now, tokens.refreshToken);
        });
      }
      if (isNew && name) {
        // The provider's name only prefills the real-name field, once; it is sealed and expires within the hour (L19).
        await ctx.db.query('INSERT INTO name_prefills (user_id, name_seal, expires_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET name_seal = $2, expires_at = $3', [
          userId,
          await seal(ctx.vault, name.slice(0, 200)),
          new Date(now.getTime() + PREFILL_MINUTES * 60 * 1000).toISOString(),
        ]);
      }
      // The two-step check (2FA): the browser comes back to sign-in holding only a ticket for it.
      const ways = isNew ? null : await twoStepNeeded(ctx.db, now, { userId, method: p, trustHash: flow.trust_hash });
      if (ways) {
        const ticket = await openTicket(ctx.db, now, { userId, method: p, next: flow.next_path, shared: flow.shared === true, deviceName: flow.device_name });
        const url = new URL('/signin', appOrigin);
        url.hash = `twostep=${ticket}&app=${ways.app ? 1 : 0}&keys=${ways.keys > 0 ? 1 : 0}`;
        return reply.redirect(url.toString(), 303);
      }
      const created = await createSession(ctx.db, { userId, method: p, deviceName: flow.device_name, now, shared: flow.shared === true });
      reply.header('set-cookie', sessionCookie(created.token, flow.shared === true));
      return go(reply, isNew ? '/welcome' : (flow.next_path ?? '/'));
    };

    app.get<{ Params: { provider: string }; Querystring: Record<string, unknown> }>('/v1/auth/outside/:provider/callback', (req, reply) => callback(req.params.provider, req.query, reply));
    app.post<{ Params: { provider: string }; Body: Record<string, unknown> }>('/v1/auth/outside/:provider/callback', (req, reply) => callback(req.params.provider, req.body ?? {}, reply));

    // The email link for a provider whose email Yuhshi had to confirm itself.
    app.post<{ Body: { token?: unknown; deviceName?: unknown; cookie?: unknown; shared?: unknown } }>('/v1/auth/outside/confirm', async (req, reply) => {
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const now = ctx.now();
      const result = await ctx.db.transaction(async (tx) => {
        const row = (
          await tx.query<{ provider: OutsideProvider; subject: string; email: string; next_path: string | null }>(
            'UPDATE outside_pending SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING provider, subject, email, next_path',
            [hashToken(token), now.toISOString()],
          )
        )[0];
        if (!row) return null;
        const owner = (await tx.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [row.email]))[0];
        const taken = (await tx.query<{ user_id: string }>('SELECT user_id FROM outside_accounts WHERE provider = $1 AND subject = $2', [row.provider, row.subject]))[0];
        let userId: string;
        let connected = false;
        if (owner) {
          // The email link proves the email, so this signs in to that account, but never joins the provider to it.
          userId = owner.id;
        } else if (taken) {
          userId = taken.user_id;
        } else {
          userId = newId('user', now.getTime());
          await register(tx, userId, row.email, row.provider, now);
          await linked(tx, userId, row.provider, row.subject, now, null, true);
          connected = true;
        }
        const ways = connected ? null : await twoStepNeeded(tx, now, { userId, method: 'email-link', trust: (req.body as { trust?: unknown } | undefined)?.trust });
        if (ways) return { twoStep: { ticket: await openTicket(tx, now, { userId, method: 'email-link', next: row.next_path, shared: req.body?.shared === true, deviceName: cleanDeviceName(req.body?.deviceName) }), app: ways.app, keys: ways.keys > 0 } };
        const created = await createSession(tx, { userId, method: 'email-link', deviceName: cleanDeviceName(req.body?.deviceName), now, shared: req.body?.shared === true });
        return { userId, sessionToken: created.token, sessionId: created.sessionId, isNew: connected, connected, next: row.next_path, provider: row.provider, alreadyHadAccount: !!owner };
      });
      if (!result) return fail(reply, 'invalid', 'This link has expired or was already used. Start again.');
      if ('twoStep' in result) return reply.send({ ok: true, twoStep: result.twoStep });
      if (req.body?.cookie === true) reply.header('set-cookie', sessionCookie(result.sessionToken, req.body?.shared === true));
      const message = result.alreadyHadAccount ? `You already had a Yuhshi account with this email, so you are signed in to it. Connect ${label(result.provider).replace('Continue with ', '')} from Security in Settings if you want.` : undefined;
      return reply.send({ ok: true, ...result, ...(message ? { message } : {}) });
    });

    app.get('/v1/me/outside', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const rows = await ctx.db.query<{ provider: OutsideProvider; added_at: string; last_used_at: string | null }>(
        'SELECT provider, added_at, last_used_at FROM outside_accounts WHERE user_id = $1 ORDER BY added_at',
        [session.userId],
      );
      return reply.send({
        ok: true,
        connected: rows.map((r) => ({ provider: r.provider, label: label(r.provider), addedAt: new Date(r.added_at).toISOString(), lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null })),
      });
    });

    // Removing one never locks anyone out: another strong way in must remain (ways-in register: lastWayRemovable false).
    // It is a sensitive change (Confirm it's you) and waits during the restricted hours after a recovery.
    app.delete<{ Params: { provider: string } }>('/v1/me/outside/:provider', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const p = req.params.provider;
      if (!isProvider(p)) return fail(reply, 'notFound', 'There is nothing to remove.');
      const now = ctx.now();
      if (!(await requireNotRestricted(ctx.db, now, session.userId, reply))) return reply;
      if (!(await requireConfirmed(ctx.db, now, session.sessionId, reply))) return reply;
      if (!(await hasOtherStrongWay(ctx.db, session.userId, 'outside'))) return fail(reply, 'conflict', 'Add a passkey or a password first, so you can still sign in.');
      const row = (await ctx.db.query<{ revoke_token_seal: string | null }>('DELETE FROM outside_accounts WHERE user_id = $1 AND provider = $2 RETURNING revoke_token_seal', [session.userId, p]))[0];
      if (!row) return fail(reply, 'notFound', 'There is nothing to remove.');
      let revoked: boolean | null = null;
      if (p === 'apple' && row.revoke_token_seal) {
        const token = await unseal(ctx.vault, row.revoke_token_seal);
        const c = await creds('apple');
        revoked = !!token && !!c && (await revokeApple(c, token, now, ctx.httpFetch));
      }
      await appendToStream(ctx.db, session.userId, {
        id: newId('event', now.getTime()),
        type: 'outside.unlinked',
        occurredAt: now.toISOString(),
        actor: { kind: 'user', id: session.userId },
        subject: session.userId,
        payload: { provider: p },
      });
      return reply.send({
        ok: true,
        message:
          revoked === false
            ? `Removed from Yuhshi. Apple did not answer, so also remove Yuhshi in your Apple ID settings.`
            : `Removed. You can still sign in with your other ways in.`,
      });
    });

    /** The provider's name, offered once to prefill the real-name field, then forgotten (L19). */
    app.get('/v1/me/names/prefill', async (req, reply) => {
      const session = await requireSession(ctx.db, ctx.now(), req, reply);
      if (!session) return reply;
      const row = (await ctx.db.query<{ name_seal: string; expires_at: string }>('DELETE FROM name_prefills WHERE user_id = $1 RETURNING name_seal, expires_at', [session.userId]))[0];
      const realName = row && new Date(row.expires_at).getTime() > ctx.now().getTime() ? await unseal(ctx.vault, row.name_seal) : null;
      return reply.send({ ok: true, realName });
    });
  };
}
