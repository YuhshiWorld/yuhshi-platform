/** Sign in with Google, Microsoft and Apple (L17), against a fake provider that signs real tokens. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SignJWT, decodeJwt, exportJWK, exportPKCS8, generateKeyPair, type JWTPayload } from 'jose';
import { migrate, pgliteDb, type Db } from '@yuhshi/db';
import { MemoryVault, TestAgeCheckProvider, TestEmailProvider, TestPaymentsProvider, TestTextMessageProvider, vaultName } from '@yuhshi/providers';
import { buildServer } from '../src/server';
import { clearKeyCache, PROVIDERS, type OutsideProvider } from '../src/oidc';
import { subjectKey } from '../src/modules/outside';

let db: Db;
let app: FastifyInstance;
let mail: TestEmailProvider;
let vault: MemoryVault;
let clock = new Date('2026-12-01T10:00:00.000Z');
let signingKey: CryptoKey;
let jwks: { keys: unknown[] };
/** What the fake provider says next time a code is exchanged. */
let nextClaims: JWTPayload = {};
let tokenCalls: Array<{ url: string; body: URLSearchParams }>;
let revokeCalls: URLSearchParams[];
let appleKeyPem: string;

const ISS: Record<OutsideProvider, (c: JWTPayload) => string> = {
  google: () => 'https://accounts.google.com',
  microsoft: (c) => `https://login.microsoftonline.com/${c.tid}/v2.0`,
  apple: () => 'https://appleid.apple.com',
};
const CLIENT: Record<OutsideProvider, string> = { google: 'g-client', microsoft: 'm-client', apple: 'com.yuhshi.signin' };
const TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

async function fakeHttp(url: string, init?: RequestInit): Promise<Response> {
  if (Object.values(PROVIDERS).some((p) => p.jwks === url)) return new Response(JSON.stringify(jwks), { status: 200 });
  const provider = (Object.keys(PROVIDERS) as OutsideProvider[]).find((p) => PROVIDERS[p].token === url);
  if (provider) {
    const body = new URLSearchParams(String(init?.body ?? ''));
    tokenCalls.push({ url, body });
    if (body.get('code') !== 'good-code') return new Response('{"error":"invalid_grant"}', { status: 400 });
    const claims = { aud: CLIENT[provider], ...nextClaims };
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISS[provider](claims))
      .setIssuedAt(Math.floor(clock.getTime() / 1000))
      .setExpirationTime(typeof claims.exp === 'number' ? claims.exp : Math.floor(clock.getTime() / 1000) + 600)
      .sign(signingKey);
    return new Response(JSON.stringify({ id_token: idToken, ...(provider === 'apple' ? { refresh_token: 'apple-refresh-secret' } : {}) }), { status: 200 });
  }
  if (url === PROVIDERS.apple.revoke) {
    revokeCalls.push(new URLSearchParams(String(init?.body ?? '')));
    return new Response('', { status: 200 });
  }
  return new Response('not found', { status: 404 });
}

beforeEach(async () => {
  clearKeyCache();
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  const apple = await generateKeyPair('ES256', { extractable: true });
  appleKeyPem = await exportPKCS8(apple.privateKey);
  tokenCalls = [];
  revokeCalls = [];
  nextClaims = {};
  clock = new Date('2026-12-01T10:00:00.000Z');
  vault = new MemoryVault();
  db = await pgliteDb();
  await migrate(db);
  mail = new TestEmailProvider();
  app = await buildServer({
    db,
    providers: { email: mail, ageCheck: new TestAgeCheckProvider(), payments: new TestPaymentsProvider(), textMessages: new TestTextMessageProvider() },
    siteOrigin: 'https://yuhshi.com',
    now: () => clock,
    vault,
    httpFetch: fakeHttp,
  });
});
afterEach(async () => {
  await app.close();
  await db.close();
});

/** What staff do on the Connections screen: keys in the vault, a passing check, countries switched on. */
async function switchOn(p: OutsideProvider, countries = ['NG', 'US']) {
  const fields: Record<OutsideProvider, Record<string, string>> = {
    google: { clientId: CLIENT.google, clientSecret: 'g-secret' },
    microsoft: { clientId: CLIENT.microsoft, clientSecret: 'm-secret' },
    apple: { servicesId: CLIENT.apple, teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: appleKeyPem },
  };
  const connector = PROVIDERS[p].connector;
  for (const [k, v] of Object.entries(fields[p])) await vault.put(vaultName(connector, 'test', k), v);
  await db.query(
    `INSERT INTO connections (connector_id, environment, fields_set, countries, last_test_at, last_test_ok, updated_by, updated_at) VALUES ($1, 'test', $2, $3, now(), true, 'staff', now())`,
    [connector, Object.keys(fields[p]), countries],
  );
}

async function startAndReturn(p: OutsideProvider, claims: JWTPayload, opts: { code?: string; extra?: Record<string, string>; next?: string } = {}) {
  const start = await app.inject({ method: 'POST', url: `/v1/auth/outside/${p}/start`, payload: { country: 'NG', deviceName: 'Phone', ...(opts.next ? { next: opts.next } : {}) } });
  expect(start.statusCode).toBe(200);
  const url = new URL(start.json().url);
  const state = url.searchParams.get('state')!;
  nextClaims = { nonce: url.searchParams.get('nonce')!, ...claims };
  const params = { code: opts.code ?? 'good-code', state, ...(opts.extra ?? {}) };
  const res =
    p === 'apple'
      ? await app.inject({ method: 'POST', url: `/v1/auth/outside/${p}/callback`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(params).toString() })
      : await app.inject({ url: `/v1/auth/outside/${p}/callback?${new URLSearchParams(params).toString()}` });
  return { res, authorize: url, state };
}

const sessionFrom = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').match(/__Host-yuh_session=([^;]+)/)?.[1];
const location = (res: { headers: Record<string, unknown> }) => new URL(String(res.headers.location));
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

describe('outside sign-in (L17)', () => {
  it('offers a way in only where staff switched it on with keys that passed their check', async () => {
    expect((await app.inject({ url: '/v1/auth/outside?country=NG' })).json().providers).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/outside/google/start', payload: { country: 'NG' } })).statusCode).toBe(404);
    await switchOn('google', ['NG']);
    await switchOn('apple', ['US']);
    expect((await app.inject({ url: '/v1/auth/outside?country=NG' })).json().providers).toEqual([{ id: 'google', label: 'Continue with Google' }]);
    expect((await app.inject({ url: '/v1/auth/outside?country=US' })).json().providers.map((p: { id: string }) => p.id)).toEqual(['apple']);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/outside/twitter/start', payload: {} })).statusCode).toBe(404);
  });

  it('asks only for openid, email and profile, with a one-time state, nonce and PKCE', async () => {
    await switchOn('google');
    const { authorize } = await startAndReturn('google', { sub: 'g-1', email: 'ama@example.com', email_verified: true });
    expect(authorize.origin + authorize.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(authorize.searchParams.get('scope')).toBe('openid email profile');
    expect(authorize.searchParams.get('redirect_uri')).toBe('https://app.yuhshi.com/v1/auth/outside/google/callback');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(tokenCalls[0]!.body.get('code_verifier')).toBeTruthy();
    const flows = await db.query<{ state_hash: string }>('SELECT state_hash FROM sign_in_flows');
    expect(flows[0]!.state_hash).not.toBe(authorize.searchParams.get('state'));
  });

  it('creates a new account from a verified Google email, signs in, and prefills only the real name once', async () => {
    await switchOn('google');
    const { res } = await startAndReturn('google', { sub: 'g-1', email: 'Ama@Example.com', email_verified: true, name: 'Ama Mensah' });
    expect(res.statusCode).toBe(303);
    expect(location(res).toString()).toBe('https://app.yuhshi.com/welcome');
    const token = sessionFrom(res)!;
    const me = (await app.inject({ url: '/v1/me', headers: auth(token) })).json();
    expect((await db.query<{ id: string; email: string }>('SELECT id, email FROM users'))[0]).toEqual({ id: me.userId, email: 'ama@example.com' });
    const session = (await db.query<{ method: string; device_name: string }>('SELECT method, device_name FROM sessions'))[0]!;
    expect(session).toEqual({ method: 'google', device_name: 'Phone' });
    const events = await db.query<{ type: string; payload: unknown }>('SELECT type, payload FROM events ORDER BY seq');
    expect(events.map((e) => e.type)).toEqual(['user.registered', 'outside.linked']);
    expect(JSON.stringify(events)).not.toMatch(/Ama Mensah|g-1|example\.com/);
    expect((await app.inject({ url: '/v1/me/names/prefill', headers: auth(token) })).json().realName).toBe('Ama Mensah');
    expect((await app.inject({ url: '/v1/me/names/prefill', headers: auth(token) })).json().realName).toBeNull();
    const raw = JSON.stringify(await db.query('SELECT * FROM name_prefills'));
    expect(raw).not.toMatch(/Ama/);
  });

  it('matches returning people by the permanent number, even after their email changes at the provider', async () => {
    await switchOn('google');
    const first = await startAndReturn('google', { sub: 'g-1', email: 'ama@example.com', email_verified: true });
    const again = await startAndReturn('google', { sub: 'g-1', email: 'new-address@example.com', email_verified: true }, { next: '/discover' });
    expect(location(again.res).pathname).toBe('/discover');
    const users = await db.query('SELECT id FROM users');
    expect(users).toHaveLength(1);
    expect(sessionFrom(again.res)).not.toBe(sessionFrom(first.res));
  });

  it('comes back to the two-step check with a ticket, never a session, once 2FA is on', async () => {
    await switchOn('google');
    const first = await startAndReturn('google', { sub: 'g-2', email: 'kofi@example.com', email_verified: true });
    const userId = (await db.query<{ id: string }>('SELECT id FROM users'))[0]!.id;
    await db.query("UPDATE users SET totp_sealed = 'x', totp_on_at = now() WHERE id = $1", [userId]);
    const again = await startAndReturn('google', { sub: 'g-2', email: 'kofi@example.com', email_verified: true });
    expect(sessionFrom(first.res)).toBeTruthy();
    expect(sessionFrom(again.res)).toBeUndefined();
    const back = location(again.res);
    expect(back.pathname).toBe('/signin');
    expect(back.search).toBe('');
    expect(back.hash).toMatch(/^#twostep=[A-Za-z0-9_-]+&app=1&keys=0$/);
  });
  it('never joins an existing account by email automatically', async () => {
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } });
    await switchOn('google');
    const { res } = await startAndReturn('google', { sub: 'g-9', email: 'ama@example.com', email_verified: true });
    expect(location(res).toString()).toBe('https://app.yuhshi.com/signin?outside=email-taken');
    expect(sessionFrom(res)).toBeUndefined();
    expect(await db.query('SELECT * FROM outside_accounts')).toHaveLength(0);
  });

  it('refuses a reused state, a wrong nonce, another audience, an expired token or a bad code', async () => {
    await switchOn('google');
    const ok = await startAndReturn('google', { sub: 'g-1', email: 'a@example.com', email_verified: true });
    const replay = await app.inject({ url: `/v1/auth/outside/google/callback?code=good-code&state=${ok.state}` });
    expect(location(replay).search).toBe('?outside=expired');
    const badNonce = await startAndReturn('google', { sub: 'g-2', email: 'b@example.com', email_verified: true, nonce: 'someone-else' });
    expect(location(badNonce.res).search).toBe('?outside=failed');
    const otherApp = await startAndReturn('google', { sub: 'g-3', email: 'c@example.com', email_verified: true, aud: 'another-client' });
    expect(location(otherApp.res).search).toBe('?outside=failed');
    const old = await startAndReturn('google', { sub: 'g-4', email: 'd@example.com', email_verified: true, exp: Math.floor(clock.getTime() / 1000) - 3600 });
    expect(location(old.res).search).toBe('?outside=failed');
    const badCode = await startAndReturn('google', { sub: 'g-5' }, { code: 'stolen' });
    expect(location(badCode.res).search).toBe('?outside=failed');
    const cancelled = await startAndReturn('google', {}, { extra: { error: 'access_denied' } });
    expect(location(cancelled.res).search).toBe('?outside=cancelled');
    clock = new Date(clock.getTime() + 11 * 60 * 1000);
    expect(await db.query('SELECT id FROM users')).toHaveLength(1);
  });

  it('confirms a Microsoft email itself before any account exists, matching by tenant and object id', async () => {
    await switchOn('microsoft');
    const { res } = await startAndReturn('microsoft', { sub: 'pairwise', oid: 'oid-1', tid: TENANT, email: 'kofi@outlook.com', email_verified: true });
    expect(location(res).search).toBe('?outside=confirm-email');
    expect(sessionFrom(res)).toBeUndefined();
    expect(await db.query('SELECT id FROM users')).toHaveLength(0);
    const token = mail.last()!.text.match(/#confirm=([A-Za-z0-9_-]+)/)![1]!;
    expect(mail.last()!.to).toBe('kofi@outlook.com');
    const done = (await app.inject({ method: 'POST', url: '/v1/auth/outside/confirm', payload: { token } })).json();
    expect(done).toMatchObject({ ok: true, connected: true, isNew: true });
    const stored = (await db.query<{ subject: string }>('SELECT subject FROM outside_accounts'))[0]!.subject;
    expect(stored).toBe(subjectKey('microsoft', `${TENANT}:oid-1`));
    expect(stored).not.toContain('oid-1');
    expect((await app.inject({ method: 'POST', url: '/v1/auth/outside/confirm', payload: { token } })).statusCode).toBe(422);
    const back = await startAndReturn('microsoft', { sub: 'pairwise', oid: 'oid-1', tid: TENANT, email: 'kofi@outlook.com' });
    expect(location(back.res).pathname).toBe('/');
    expect(sessionFrom(back.res)).toBeTruthy();
  });

  it('signs in to an account that already had the confirmed email, without connecting Microsoft to it', async () => {
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'kofi@outlook.com' } });
    const t = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const first = (await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token: t } })).json();
    await switchOn('microsoft');
    await startAndReturn('microsoft', { oid: 'oid-2', tid: TENANT, email: 'kofi@outlook.com' });
    const token = mail.last()!.text.match(/#confirm=([A-Za-z0-9_-]+)/)![1]!;
    const done = (await app.inject({ method: 'POST', url: '/v1/auth/outside/confirm', payload: { token } })).json();
    expect(done).toMatchObject({ userId: first.userId, connected: false, alreadyHadAccount: true });
    expect(done.message).toMatch(/Security in Settings/);
    expect(await db.query('SELECT * FROM outside_accounts')).toHaveLength(0);
  });

  it("reads Apple's form post, signs its client secret, keeps its token only sealed, and revokes it on removal", async () => {
    await switchOn('apple');
    const { res, authorize } = await startAndReturn('apple', { sub: 'a-1', email: 'x1@privaterelay.appleid.com', email_verified: 'true' }, { extra: { user: JSON.stringify({ name: { firstName: 'Nia', lastName: 'Bello' } }) } });
    expect(authorize.searchParams.get('response_mode')).toBe('form_post');
    expect(authorize.searchParams.get('scope')).toBe('openid email name');
    expect(location(res).pathname).toBe('/welcome');
    const secret = decodeJwt(tokenCalls[0]!.body.get('client_secret')!);
    expect(secret).toMatchObject({ iss: 'TEAM123456', sub: CLIENT.apple, aud: 'https://appleid.apple.com' });
    const stored = await db.query<{ revoke_token_seal: string }>('SELECT revoke_token_seal FROM outside_accounts');
    expect(stored[0]!.revoke_token_seal).toMatch(/^v1\./);
    expect(JSON.stringify(stored)).not.toContain('apple-refresh-secret');
    const token = sessionFrom(res)!;
    expect((await app.inject({ url: '/v1/me/names/prefill', headers: auth(token) })).json().realName).toBe('Nia Bello');
    expect((await app.inject({ url: '/v1/me/outside', headers: auth(token) })).json().connected).toMatchObject([{ provider: 'apple', label: 'Continue with Apple' }]);
    // Removing it is a sensitive change: another strong way in first, then Confirm it's you.
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/outside/apple', headers: auth(token) })).json().code).toBe('confirmNeeded');
    const password = 'kola nuts under a harmattan moon';
    await app.inject({ method: 'PUT', url: '/v1/me/password', headers: auth(token), payload: { password } });
    expect((await app.inject({ method: 'POST', url: '/v1/auth/confirm/password', headers: auth(token), payload: { password } })).statusCode).toBe(200);
    const removed = (await app.inject({ method: 'DELETE', url: '/v1/me/outside/apple', headers: auth(token) })).json();
    expect(removed.message).toMatch(/other ways in/);
    expect(revokeCalls[0]!.get('token')).toBe('apple-refresh-secret');
    expect(await db.query('SELECT * FROM outside_accounts')).toHaveLength(0);
    const types = (await db.query<{ type: string }>('SELECT type FROM events ORDER BY seq')).map((e) => e.type);
    expect(types).toContain('outside.unlinked');
  });

  it('connects a provider from Settings only by signing in with it, and never to two accounts', async () => {
    await switchOn('google');
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    const t = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const ama = (await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token: t } })).json();
    const start = (await app.inject({ method: 'POST', url: '/v1/me/outside/google/start', headers: auth(ama.sessionToken), payload: {} })).json();
    const url = new URL(start.url);
    nextClaims = { nonce: url.searchParams.get('nonce')!, sub: 'g-ama', email: 'other@gmail.com', email_verified: true };
    const res = await app.inject({ url: `/v1/auth/outside/google/callback?code=good-code&state=${url.searchParams.get('state')}` });
    expect(location(res).toString()).toBe('https://app.yuhshi.com/settings/security?outside=connected');
    expect(sessionFrom(res)).toBeUndefined();
    // Someone else trying to connect the same Google account is refused.
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'kojo@example.com' } });
    const t2 = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const kojo = (await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token: t2 } })).json();
    const s2 = new URL((await app.inject({ method: 'POST', url: '/v1/me/outside/google/start', headers: auth(kojo.sessionToken), payload: {} })).json().url);
    nextClaims = { nonce: s2.searchParams.get('nonce')!, sub: 'g-ama', email: 'other@gmail.com', email_verified: true };
    const r2 = await app.inject({ url: `/v1/auth/outside/google/callback?code=good-code&state=${s2.searchParams.get('state')}` });
    expect(location(r2).search).toBe('?outside=already-linked');
    // And signing in with Google now opens Ama's account.
    const back = await startAndReturn('google', { sub: 'g-ama', email: 'other@gmail.com', email_verified: true });
    const me = (await app.inject({ url: '/v1/me', headers: auth(sessionFrom(back.res)!) })).json();
    expect(me.userId).toBe(ama.userId);
  });
});
