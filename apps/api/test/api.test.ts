import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { migrate, pgliteDb, type Db } from '@yuhshi/db';
import { MemoryVault, TestAgeCheckProvider, TestEmailProvider, TestPaymentsProvider, TestTextMessageProvider } from '@yuhshi/providers';
import { buildServer } from '../src/server';
import type { WebAuthn } from '../src/webauthn';

/** Stands in for a phone's passkey: the response proves it saw the challenge. */
const fakeWebAuthn: WebAuthn = {
  async registrationOptions() {
    const challenge = `reg-${Math.random().toString(36).slice(2)}`;
    return { challenge, options: { challenge } };
  },
  async verifyRegistration({ response, expectedChallenge }) {
    const r = response as { id?: string; challenge?: string };
    return r?.challenge === expectedChallenge && r.id ? { id: r.id, publicKey: 'pk', counter: 0, transports: ['internal'] } : null;
  },
  async authenticationOptions() {
    const challenge = `auth-${Math.random().toString(36).slice(2)}`;
    return { challenge, options: { challenge } };
  },
  async verifyAuthentication({ response, expectedChallenge, passkey }) {
    const r = response as { id?: string; challenge?: string; counter?: number };
    return r?.challenge === expectedChallenge && r.id === passkey.id ? { newCounter: r.counter ?? passkey.counter + 1 } : null;
  },
};

let db: Db;
let app: FastifyInstance;
let mail: TestEmailProvider;
let age: TestAgeCheckProvider;
let clock = new Date('2026-11-28T12:00:00.000Z');
let vault: MemoryVault;
let calls: Array<{ url: string }>;

beforeEach(async () => {
  vault = new MemoryVault();
  calls = [];
  clock = new Date('2026-11-28T12:00:00.000Z');
  db = await pgliteDb();
  await migrate(db);
  mail = new TestEmailProvider();
  age = new TestAgeCheckProvider();
  app = await buildServer({
    db,
    providers: { email: mail, ageCheck: age, payments: new TestPaymentsProvider(), textMessages: new TestTextMessageProvider() },
    siteOrigin: 'https://yuhshi.com',
    now: () => clock,
    vault,
    fetch: async (url) => (calls.push({ url }), { ok: true, status: 200 }),
    webauthn: fakeWebAuthn,
  });
});
afterEach(async () => {
  await app.close();
  await db.close();
});

async function signIn(email = 'ama@example.com') {
  await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email } });
  const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
  const res = await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } });
  return res.json() as { userId: string; sessionToken: string; isNew: boolean };
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

/** "Confirm it's you" for 10 minutes; the ways to confirm are tested in security.test.ts. */
const confirmed = (token: string) => app.inject({ method: 'POST', url: '/v1/auth/confirm/code/start', headers: auth(token), payload: { channel: 'email' } }).then(async (r) => {
  const code = mail.last()!.text.match(/\b(\d{6})\b/)![1]!;
  const done = await app.inject({ method: 'POST', url: '/v1/auth/confirm/code/finish', headers: auth(token), payload: { codeId: r.json().codeId, code } });
  expect(done.statusCode).toBe(200);
});

/** Signs in and gives a real name and display name (L19). */
async function namedSignIn(email = 'ama@example.com') {
  const who = await signIn(email);
  await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(who.sessionToken), payload: { realName: 'Ama Mensah', displayName: 'Ama' } });
  return who;
}

/** A signed-in person with names who has passed the age check, so contact events are allowed (L4, L19). */
async function adultSignIn(email = 'ama@example.com') {
  const who = await namedSignIn(email);
  const { checkId } = (await app.inject({ method: 'POST', url: '/v1/age-check', headers: auth(who.sessionToken), payload: { method: 'mobile-network' } })).json();
  age.set(age.lastRef(), 'adult');
  await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(who.sessionToken) });
  return who;
}

/** Signs in by email, adds a passkey, then signs in again with it (staff need this, L21). */
async function passkeySignIn(email: string, credentialId = `cred-${email}`) {
  const first = await signIn(email);
  const reg = (await app.inject({ method: 'POST', url: '/v1/passkeys/register/options', headers: auth(first.sessionToken) })).json();
  await app.inject({ method: 'POST', url: '/v1/passkeys/register/verify', headers: auth(first.sessionToken), payload: { challengeId: reg.challengeId, response: { id: credentialId, challenge: reg.options.challenge }, name: 'My phone' } });
  const opts = (await app.inject({ method: 'POST', url: '/v1/auth/passkey/options' })).json();
  const done = (await app.inject({ method: 'POST', url: '/v1/auth/passkey/finish', payload: { challengeId: opts.challengeId, response: { id: credentialId, challenge: opts.options.challenge }, deviceName: 'Owner laptop' } })).json();
  return { userId: first.userId as string, sessionToken: done.sessionToken as string, emailToken: first.sessionToken };
}

describe('platform', () => {
  it('reports health and every country as not open yet', async () => {
    expect((await app.inject('/health')).json()).toEqual({ ok: true });
    const cm = (await app.inject('/v1/countries/cm')).json();
    expect(cm).toMatchObject({ country: 'CM', status: 'notOpenYet', moneyAllowed: false });
    const bad = await app.inject('/v1/countries/xx');
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toMatchObject({ ok: false, code: 'notFound' });
  });
  it('sends the API version and never caches', async () => {
    const res = await app.inject('/health');
    expect(res.headers['yuhshi-api-version']).toBeTruthy();
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('sign-in by email link', () => {
  it('sends a link from the no-reply sending address and signs in once', async () => {
    const start = await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: ' Ama@Example.com ' } });
    expect(start.statusCode).toBe(202);
    expect(mail.last()!.from).toBe('no-reply@mail.yuhshi.com');
    expect(mail.last()!.to).toBe('ama@example.com');
    const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const first = await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } });
    expect(first.json()).toMatchObject({ ok: true, isNew: true });
    const again = await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } });
    expect(again.statusCode).toBe(422);
  });
  it('keeps only hashes of links and sessions', async () => {
    const s = await signIn();
    const links = await db.query<{ token_hash: string }>('SELECT token_hash FROM email_links');
    const sessions = await db.query<{ token_hash: string }>('SELECT token_hash FROM sessions');
    expect(links[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions[0]!.token_hash).not.toContain(s.sessionToken);
  });
  it('expires links after 15 minutes', async () => {
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    clock = new Date(clock.getTime() + 16 * 60 * 1000);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } })).statusCode).toBe(422);
  });
  it('limits sign-in emails per address', async () => {
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    const sixth = await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toMatchObject({ code: 'rateLimited', retryable: true });
  });
  it('records user.registered on the account stream, written by the server', async () => {
    const s = await signIn();
    const res = await app.inject({ url: `/v1/streams/${s.userId}`, headers: auth(s.sessionToken) });
    expect(res.json().events[0]).toMatchObject({ type: 'user.registered', actor: { kind: 'server' } });
  });
  it('signs out and refuses the old session', async () => {
    const s = await signIn();
    expect((await app.inject({ url: '/v1/me', headers: auth(s.sessionToken) })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/v1/auth/signout', headers: auth(s.sessionToken) });
    expect((await app.inject({ url: '/v1/me', headers: auth(s.sessionToken) })).statusCode).toBe(401);
  });
  it('asks for a valid email in plain words', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'nope' } });
    expect(res.json()).toMatchObject({ ok: false, code: 'invalid', field: 'email', message: 'Enter an email address like name@example.com.' });
  });
});

describe('outbox operations', () => {
  const exchange = newId('exchange');
  const op = (type: string, extra: Record<string, unknown> = {}) => ({
    opId: newId('operation'),
    type,
    subject: exchange,
    occurredAt: '2026-11-28T11:59:00.000Z',
    payload: { mode: 'audio' },
    ...extra,
  });

  it('needs sign-in', async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/ops', payload: { ops: [op('phrase.saved')] } })).statusCode).toBe(401);
  });
  it('applies each operation once, even when retried', async () => {
    const s = await adultSignIn();
    const o = op('phrase.saved');
    const first = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(s.sessionToken), payload: { ops: [o] } })).json();
    const retry = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(s.sessionToken), payload: { ops: [o] } })).json();
    expect(first.results[0]).toMatchObject({ state: 'delivered', seq: 1 });
    expect(retry.results[0]).toEqual(first.results[0]);
    const stream = (await app.inject({ url: `/v1/streams/${exchange}`, headers: auth(s.sessionToken) })).json();
    expect(stream.events).toHaveLength(1);
    expect(stream.chainOk).toBe(true);
  });
  it('refuses server-only events from devices', async () => {
    const s = await adultSignIn();
    const res = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(s.sessionToken), payload: { ops: [op('stamp.awarded'), op('payment.confirmed'), op('age.check_passed')] } })).json();
    expect(res.results.map((r: { code: string }) => r.code)).toEqual(['forbidden', 'forbidden', 'forbidden']);
  });
  it('refuses unknown events, bad IDs, missing subjects and future times', async () => {
    const s = await adultSignIn();
    const res = (await app.inject({
      method: 'POST',
      url: '/v1/ops',
      headers: auth(s.sessionToken),
      payload: { ops: [op('made.up'), op('phrase.saved', { opId: 'x' }), op('phrase.saved', { subject: 'nope' }), op('phrase.saved', { occurredAt: '2027-01-01T00:00:00Z' })] },
    })).json();
    expect(res.results.map((r: { state: string; code: string }) => `${r.state}:${r.code}`)).toEqual(['failed:invalid', 'failed:invalid', 'failed:invalid', 'failed:invalid']);
  });
  it("never lets one person reuse another person's operation ID or read their streams", async () => {
    const a = await adultSignIn('a@example.com');
    const b = await adultSignIn('b@example.com');
    const o = op('phrase.saved');
    await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(a.sessionToken), payload: { ops: [o] } });
    const res = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(b.sessionToken), payload: { ops: [o] } })).json();
    expect(res.results[0]).toMatchObject({ state: 'failed', code: 'conflict' });
    expect((await app.inject({ url: `/v1/streams/${exchange}`, headers: auth(b.sessionToken) })).statusCode).toBe(404);
    expect((await app.inject({ url: `/v1/streams/${a.userId}`, headers: auth(b.sessionToken) })).statusCode).toBe(404);
  });
  it('keeps the chain across several people writing to one stream', async () => {
    const a = await adultSignIn('a@example.com');
    const b = await adultSignIn('b@example.com');
    await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(a.sessionToken), payload: { ops: [op('phrase.saved')] } });
    await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(b.sessionToken), payload: { ops: [op('phrase.saved')] } });
    const stream = (await app.inject({ url: `/v1/streams/${exchange}`, headers: auth(a.sessionToken) })).json();
    expect(stream.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2]);
    expect(stream.chainOk).toBe(true);
  });
  it('limits batch size', async () => {
    const s = await adultSignIn();
    const ops = Array.from({ length: 101 }, () => op('phrase.saved'));
    expect((await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(s.sessionToken), payload: { ops } })).statusCode).toBe(422);
  });
});

describe('errors', () => {
  it('answers unknown routes and broken requests in plain words', async () => {
    expect((await app.inject('/nope')).json()).toMatchObject({ ok: false, code: 'notFound', message: 'There is nothing here.' });
    const broken = await app.inject({ method: 'POST', url: '/v1/auth/email/start', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    expect(broken.json()).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('usernames (Username and Handle Framework)', () => {
  it('checks, claims, refuses taken names and suggests free ones', async () => {
    const ama = await signIn('ama@example.com');
    const kofi = await signIn('kofi@example.com');
    const check = (await app.inject({ url: '/v1/usernames/check?name=Ama.Travels', headers: auth(ama.sessionToken) })).json();
    expect(check).toMatchObject({ ok: true, free: true, username: 'ama.travels' });
    const claim = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(ama.sessionToken), payload: { username: 'ama.travels' } });
    expect(claim.json()).toMatchObject({ ok: true, username: 'ama.travels', changed: true });
    const taken = (await app.inject({ url: '/v1/usernames/check?name=ama.travels', headers: auth(kofi.sessionToken) })).json();
    expect(taken.free).toBe(false);
    expect(taken.suggestions.length).toBeGreaterThan(0);
    expect(taken.suggestions).not.toContain('ama.travels');
    const steal = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(kofi.sessionToken), payload: { username: 'ama.travels' } });
    expect(steal.statusCode).toBe(409);
    const reserved = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(kofi.sessionToken), payload: { username: 'yuhshi' } });
    expect(reserved.statusCode).toBe(422);
    const me = (await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).json();
    expect(me).toMatchObject({ username: 'ama.travels', ageChecked: false });
  });

  it('allows one change every 30 days, keeps the old name for its owner and redirects it', async () => {
    const ama = await signIn();
    await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(ama.sessionToken), payload: { username: 'ama.one' } });
    const first = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(ama.sessionToken), payload: { username: 'ama.two' } });
    expect(first.json()).toMatchObject({ username: 'ama.two', changed: true });
    const tooSoon = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(ama.sessionToken), payload: { username: 'ama.three' } });
    expect(tooSoon.statusCode).toBe(409);
    expect(tooSoon.json().message).toMatch(/30 days/);
    const old = (await app.inject({ url: '/v1/usernames/ama.one', headers: auth(ama.sessionToken) })).json();
    expect(old).toEqual({ ok: true, username: 'ama.two', redirect: true });
    const kofi = await signIn('kofi@example.com');
    const reuse = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(kofi.sessionToken), payload: { username: 'ama.one' } });
    expect(reuse.statusCode).toBe(409);
    clock = new Date(clock.getTime() + 31 * 24 * 60 * 60 * 1000);
    const again = await signIn();
    const later = await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(again.sessionToken), payload: { username: 'ama.three' } });
    expect(later.json()).toMatchObject({ username: 'ama.three' });
    const stream = (await app.inject({ url: `/v1/streams/${ama.userId}`, headers: auth(again.sessionToken) })).json();
    expect(stream.events.map((e: { type: string }) => e.type)).toEqual(['user.registered', 'username.claimed', 'username.changed', 'username.changed']);
    expect(stream.chainOk).toBe(true);
  });

  it('signs in with a username without revealing whether it exists', async () => {
    const ama = await signIn();
    await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(ama.sessionToken), payload: { username: 'ama.travels' } });
    const before = mail.outbox.length;
    const known = await app.inject({ method: 'POST', url: '/v1/auth/username/start', payload: { username: '@Ama.Travels' } });
    const unknown = await app.inject({ method: 'POST', url: '/v1/auth/username/start', payload: { username: 'nobody.here' } });
    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    // Both answers look the same: a code id of the same shape, and the same words.
    const { codeId: a, ...knownRest } = known.json();
    const { codeId: b, ...unknownRest } = unknown.json();
    expect(knownRest).toEqual(unknownRest);
    expect(String(a)).toMatch(/^cod_/);
    expect(String(b)).toMatch(/^cod_/);
    expect(mail.outbox.length).toBe(before + 1);
    expect(mail.last()!.to).toBe('ama@example.com');
  });
});

describe('age check before first contact (L4)', () => {
  const contactOp = (opId: string) => ({ opId, type: 'exchange.requested', subject: newId('exchange'), occurredAt: clock.toISOString(), payload: {} });

  it('blocks contact until a check passes, keeps only adult yes, method and date', async () => {
    const ama = await namedSignIn();
    const blocked = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(ama.sessionToken), payload: { ops: [contactOp(newId('operation'))] } })).json();
    expect(blocked.results[0]).toMatchObject({ state: 'needs-attention', code: 'ageCheckNeeded' });
    const solo = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(ama.sessionToken), payload: { ops: [{ opId: newId('operation'), type: 'phrase.saved', subject: newId('phrase'), occurredAt: clock.toISOString(), payload: {} }] } })).json();
    expect(solo.results[0].state).toBe('delivered');

    const start = await app.inject({ method: 'POST', url: '/v1/age-check', headers: auth(ama.sessionToken), payload: { method: 'mobile-network' } });
    expect(start.statusCode).toBe(201);
    const { checkId, next } = start.json();
    expect(next.kind).toBe('redirect');
    // The partner sends the person back to the app's Age check screen, never to the public site.
    expect(decodeURIComponent(next.url)).toContain(`https://app.yuhshi.com/settings/age-check#check=${checkId}`);
    const pending = await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(ama.sessionToken) });
    expect(pending.json()).toMatchObject({ passed: false, status: 'pending' });
    age.set(age.lastRef(), 'adult');
    const passed = await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(ama.sessionToken) });
    expect(passed.json()).toMatchObject({ ok: true, passed: true });

    const stream = (await app.inject({ url: `/v1/streams/${ama.userId}`, headers: auth(ama.sessionToken) })).json();
    const ev = stream.events.find((e: { type: string }) => e.type === 'age.check_passed');
    expect(ev.payload).toEqual({ adult: true, method: 'mobile-network', checkedAt: '2026-11-28' });
    expect(ev.actor.kind).toBe('server');
    await db.query("UPDATE users SET country = 'NG'");
    const allowed = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(ama.sessionToken), payload: { ops: [contactOp(newId('operation'))] } })).json();
    expect(allowed.results[0].state).toBe('delivered');
    expect((await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).json().ageChecked).toBe(true);
  });

  it('lists the partner\'s ways to check, only for signed-in people', async () => {
    const ama = await signIn();
    const res = (await app.inject({ url: '/v1/age-check/methods', headers: auth(ama.sessionToken) })).json();
    expect(res.methods).toEqual(['face-estimate-on-device', 'mobile-network', 'licensed-id']);
    expect((await app.inject({ url: '/v1/age-check/methods' })).statusCode).toBe(401);
  });

  it('keeps contact closed when the person is not an adult, and devices cannot fake a pass', async () => {
    const ama = await signIn();
    const { checkId } = (await app.inject({ method: 'POST', url: '/v1/age-check', headers: auth(ama.sessionToken), payload: { method: 'licensed-id' } })).json();
    age.set(age.lastRef(), 'not-adult');
    const res = (await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(ama.sessionToken) })).json();
    expect(res).toMatchObject({ passed: false, status: 'not-passed' });
    const kept = await db.query('SELECT * FROM age_checks WHERE user_id = $1', [ama.userId]);
    expect(kept).toEqual([]);
    const fake = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(ama.sessionToken), payload: { ops: [{ opId: newId('operation'), type: 'age.check_passed', subject: ama.userId, occurredAt: clock.toISOString(), payload: { adult: true } }] } })).json();
    expect(fake.results[0]).toMatchObject({ state: 'failed', code: 'forbidden' });
    const bad = await app.inject({ method: 'POST', url: '/v1/age-check', headers: auth(ama.sessionToken), payload: { method: 'self-declared' } });
    expect(bad.statusCode).toBe(422);
    const kofi = await signIn('kofi@example.com');
    const other = await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(kofi.sessionToken) });
    expect(other.statusCode).toBe(404);
  });
});

describe('real name and display name (L19)', () => {
  const contactOp = () => ({ opId: newId('operation'), type: 'exchange.requested', subject: newId('exchange'), occurredAt: clock.toISOString(), payload: {} });

  it('blocks contact until both names are given', async () => {
    const ama = await signIn();
    const res = (await app.inject({ method: 'POST', url: '/v1/ops', headers: auth(ama.sessionToken), payload: { ops: [contactOp()] } })).json();
    expect(res.results[0]).toMatchObject({ state: 'needs-attention', code: 'namesNeeded' });
    expect((await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).json()).toMatchObject({ namesSet: false, displayName: null });
  });
  it('shows the real name only to its owner and never writes it to the event log', async () => {
    const ama = await namedSignIn();
    const me = (await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).json();
    expect(me).toMatchObject({ namesSet: true, displayName: 'Ama' });
    expect(JSON.stringify(me)).not.toContain('Mensah');
    expect((await app.inject({ url: '/v1/me/names', headers: auth(ama.sessionToken) })).json()).toMatchObject({ realName: 'Ama Mensah', displayName: 'Ama' });
    const log = (await app.inject({ url: `/v1/streams/${ama.userId}`, headers: auth(ama.sessionToken) })).json();
    expect(JSON.stringify(log)).not.toContain('Mensah');
    expect(log.events.find((e: { type: string }) => e.type === 'names.set').payload).toEqual({ changed: ['realName', 'displayName'] });
  });
  it('refuses contact details and allows one real-name change every 30 days; display names change freely', async () => {
    const ama = await namedSignIn();
    const bad = await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(ama.sessionToken), payload: { displayName: 'ama@mail.com' } });
    expect(bad.json()).toMatchObject({ ok: false, code: 'invalid' });
    const first = await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(ama.sessionToken), payload: { realName: 'Ama Owusu' } });
    expect(first.json()).toMatchObject({ ok: false, code: 'confirmNeeded' });
    // Changing a real name already set is a critical action (owner, 2026-12-03).
    await confirmed(ama.sessionToken);
    const changed = await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(ama.sessionToken), payload: { realName: 'Ama Owusu' } });
    expect(changed.json()).toMatchObject({ ok: true, changed: ['realName'] });
    const again = await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(ama.sessionToken), payload: { realName: 'Ama Boateng' } });
    expect(again.statusCode).toBe(409);
    const nick = await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(ama.sessionToken), payload: { displayName: 'Sunny' } });
    expect(nick.json()).toMatchObject({ ok: true, changed: ['displayName'] });
  });
});

describe('connections, private side (owner request 2026-12-01)', () => {
  it('is invisible to people who are not staff', async () => {
    const ama = await signIn();
    const res = await app.inject({ url: '/internal/v1/connections', headers: auth(ama.sessionToken) });
    expect(res.statusCode).toBe(404);
  });
  it('lets the owner paste keys once, test, then switch countries on, test before live, without ever showing a key', async () => {
    const owner = await passkeySignIn('owner@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{owner}', now())", [owner.userId]);
    const h = auth(owner.sessionToken);
    const list = (await app.inject({ url: '/internal/v1/connections', headers: h })).json();
    const stripe = list.connectors.find((c: { id: string }) => c.id === 'stripe');
    expect(stripe.fields.map((f: { id: string }) => f.id)).toEqual(['secretKey', 'webhookSecret']);
    expect(stripe.environments.test.ready).toBe(false);

    const early = await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/test/countries', headers: h, payload: { countries: ['US'] } });
    expect(early.statusCode).toBe(409);
    const wrong = await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/test/keys', headers: h, payload: { fields: { password: 'x' } } });
    expect(wrong.statusCode).toBe(422);
    await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/test/keys', headers: h, payload: { fields: { secretKey: 'sk_test_abc', webhookSecret: 'whsec_abc' } } });
    expect(await vault.get('connections/stripe/test/secretKey')).toBe('sk_test_abc');

    const tested = (await app.inject({ method: 'POST', url: '/internal/v1/connections/stripe/test/test', headers: h })).json();
    expect(tested).toMatchObject({ passed: true });
    expect(calls[0]).toMatchObject({ url: 'https://api.stripe.com/v1/balance' });
    const notCovered = await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/test/countries', headers: h, payload: { countries: ['CU'] } });
    expect(notCovered.statusCode).toBe(422);
    expect((await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/test/countries', headers: h, payload: { countries: ['us'] } })).json()).toMatchObject({ countriesOn: ['US'] });

    await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/live/keys', headers: h, payload: { fields: { secretKey: 'sk_live_abc', webhookSecret: 'whsec_live' } } });
    await app.inject({ method: 'POST', url: '/internal/v1/connections/stripe/live/test', headers: h });
    const noContract = await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/live/countries', headers: h, payload: { countries: ['US'] } });
    expect(noContract.statusCode).toBe(409);
    await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/contract', headers: h, payload: { reference: 'Stripe Services Agreement, CruxOmni Group', signedOn: '2026-11-20' } });
    const asked = await app.inject({ method: 'PUT', url: '/internal/v1/connections/stripe/live/countries', headers: h, payload: { countries: ['US'] } });
    expect(asked.statusCode).toBe(202);
    const { approvalId } = asked.json();
    const self = await app.inject({ method: 'POST', url: `/internal/v1/connections/approvals/${approvalId}/approve`, headers: h });
    expect(self.statusCode).toBe(409);
    const second = await passkeySignIn('second@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{connections}', now())", [second.userId]);
    const approved = await app.inject({ method: 'POST', url: `/internal/v1/connections/approvals/${approvalId}/approve`, headers: auth(second.sessionToken) });
    expect(approved.json()).toMatchObject({ countriesOn: ['US'] });
    const listed = (await app.inject({ url: '/internal/v1/connections', headers: h })).json().connectors.find((c: { id: string }) => c.id === 'stripe');
    expect(listed.requestMessage).toMatch(/Hello Stripe Connect team/);
    expect(listed.requestMessage).toMatch(/webhooks\/stripe/);
    expect(listed.environments.live).toMatchObject({ countriesOn: ['US'], contract: { signedOn: '2026-11-20' } });

    const unplug = (await app.inject({ method: 'DELETE', url: '/internal/v1/connections/stripe/live', headers: h })).json();
    expect(unplug.message).toMatch(/revoke them in the Stripe Connect dashboard/);
    expect(await vault.has('connections/stripe/live/secretKey')).toBe(false);
    const afterUnplug = (await app.inject({ url: '/internal/v1/connections', headers: h })).json().connectors.find((c: { id: string }) => c.id === 'stripe');
    expect(afterUnplug.environments.live).toMatchObject({ countriesOn: [], fieldsFilled: [], ready: false });

    const after = JSON.stringify((await app.inject({ url: '/internal/v1/connections', headers: h })).json());
    const log = JSON.stringify((await app.inject({ url: '/v1/streams/connections', headers: h })).json());
    for (const text of [after, log]) expect(text).not.toMatch(/sk_test_abc|sk_live_abc|whsec_abc|whsec_live/);
  });
  it('tells the staff console where a visitor stands, always with 200', async () => {
    expect((await app.inject({ url: '/internal/v1/whoami' })).json()).toEqual({ ok: true, signedIn: false, staff: false, passkey: false });
    const ama = await signIn('visitor@example.com');
    expect((await app.inject({ url: '/internal/v1/whoami', headers: auth(ama.sessionToken) })).json()).toMatchObject({ signedIn: true, staff: false });
    const boss = await passkeySignIn('boss2@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{connections}', now())", [boss.userId]);
    expect((await app.inject({ url: '/internal/v1/whoami', headers: auth(boss.sessionToken) })).json()).toMatchObject({ signedIn: true, staff: true, passkey: true, roles: ['connections'] });
    expect((await app.inject({ url: '/internal/v1/whoami', headers: auth(boss.emailToken) })).json()).toMatchObject({ staff: true, passkey: false });
    const list = (await app.inject({ url: '/internal/v1/connections', headers: auth(boss.sessionToken) })).json();
    expect(list.me).toBe(boss.userId);
    expect(list.connectors.find((c: { id: string }) => c.id === 'dlocal').howSure.level).toBe('secondary');
  });
  it('shows one country at a glance: partners per slot with the next step, or the reason there is none', async () => {
    const owner = await passkeySignIn('owner3@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{owner}', now())", [owner.userId]);
    const h = auth(owner.sessionToken);
    const cm = (await app.inject({ url: '/internal/v1/coverage/cm', headers: h })).json();
    expect(cm.country).toBe('CM');
    const local = cm.slots.find((s: { slot: string }) => s.slot === 'local-payment-methods');
    expect(local.partners[0]).toEqual({ id: 'flutterwave', name: 'Flutterwave', next: 'request-keys' });
    expect(cm.slots.find((s: { slot: string }) => s.slot === 'ussd').gap).toMatch(/text messages only/);
    const cu = (await app.inject({ url: '/internal/v1/coverage/CU', headers: h })).json();
    expect(cu.excluded).toMatch(/sanctions/);
    expect((await app.inject({ url: '/internal/v1/coverage/XX', headers: h })).statusCode).toBe(404);
    const ama = await signIn('someone@example.com');
    expect((await app.inject({ url: '/internal/v1/coverage/CM', headers: auth(ama.sessionToken) })).statusCode).toBe(404);
  });
  it('needs a confirmation by hand for partners without an automatic test', async () => {
    const owner = await passkeySignIn('owner2@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{connections}', now())", [owner.userId]);
    const h = auth(owner.sessionToken);
    await app.inject({ method: 'PUT', url: '/internal/v1/connections/smile-id/test/keys', headers: h, payload: { fields: { partnerId: '123', apiKey: 'k' } } });
    expect((await app.inject({ method: 'POST', url: '/internal/v1/connections/smile-id/test/test', headers: h })).json()).toMatchObject({ passed: false });
    expect((await app.inject({ method: 'POST', url: '/internal/v1/connections/smile-id/test/test', headers: h, payload: { confirmedByHand: true } })).json()).toMatchObject({ passed: true });
  });
});

describe('passkeys and devices (W1.3)', () => {
  it('adds a passkey, signs in with it, and refuses old challenges, unknown passkeys and copied counters', async () => {
    const ama = await passkeySignIn('ama@example.com', 'cred-ama');
    expect(ama.sessionToken).toBeTruthy();
    const list = (await app.inject({ url: '/v1/passkeys', headers: auth(ama.sessionToken) })).json();
    expect(list.passkeys).toMatchObject([{ id: 'cred-ama', name: 'My phone' }]);
    const opts = (await app.inject({ method: 'POST', url: '/v1/auth/passkey/options' })).json();
    const unknown = await app.inject({ method: 'POST', url: '/v1/auth/passkey/finish', payload: { challengeId: opts.challengeId, response: { id: 'nope', challenge: opts.options.challenge } } });
    expect(unknown.statusCode).toBe(401);
    const reused = await app.inject({ method: 'POST', url: '/v1/auth/passkey/finish', payload: { challengeId: opts.challengeId, response: { id: 'cred-ama', challenge: opts.options.challenge } } });
    expect(reused.statusCode).toBe(401);
    const o2 = (await app.inject({ method: 'POST', url: '/v1/auth/passkey/options' })).json();
    const copied = await app.inject({ method: 'POST', url: '/v1/auth/passkey/finish', payload: { challengeId: o2.challengeId, response: { id: 'cred-ama', challenge: o2.options.challenge, counter: 1 } } });
    expect(copied.statusCode).toBe(401);
    const log = JSON.stringify((await app.inject({ url: `/v1/streams/${ama.userId}`, headers: auth(ama.sessionToken) })).json());
    expect(log).toContain('passkey.added');
    expect(log).not.toContain('pk');
  });
  it('lists devices and signs out of one or all', async () => {
    const a = await signIn('dev@example.com');
    const b = await signIn('dev@example.com');
    const devices = (await app.inject({ url: '/v1/sessions', headers: auth(a.sessionToken) })).json().sessions;
    expect(devices).toHaveLength(2);
    expect(devices.filter((d: { current: boolean }) => d.current)).toHaveLength(1);
    const other = devices.find((d: { current: boolean }) => !d.current);
    await app.inject({ method: 'DELETE', url: `/v1/sessions/${other.id}`, headers: auth(a.sessionToken) });
    expect((await app.inject({ url: '/v1/me', headers: auth(b.sessionToken) })).statusCode).toBe(401);
    // A device signed in under 24 hours ago confirms first, so a new sign-in cannot throw the owner out everywhere.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/signout-everywhere', headers: auth(a.sessionToken) })).json().code).toBe('confirmNeeded');
    await confirmed(a.sessionToken);
    const all = (await app.inject({ method: 'POST', url: '/v1/auth/signout-everywhere', headers: auth(a.sessionToken) })).json();
    expect(all.signedOut).toBe(1);
    expect((await app.inject({ url: '/v1/me', headers: auth(a.sessionToken) })).statusCode).toBe(401);
  });
  it('sets the __Host- cookie on request, and cookie requests that change things need Yuhshi-Request', async () => {
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'web@example.com', next: '/en/discover' } });
    const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const res = await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token, cookie: true } });
    expect(res.json().next).toBe('/en/discover');
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^__Host-yuh_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/);
    expect(cookie.length).toBeLessThan(200);
    const jar = { cookie: cookie.split(';')[0]! };
    expect((await app.inject({ url: '/v1/me', headers: jar })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/signout', headers: jar })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/signout', headers: { ...jar, 'yuhshi-request': '1' } })).statusCode).toBe(200);
  });
  it('only returns to paths on Yuhshi after sign-in', async () => {
    for (const next of ['https://evil.example', '//evil.example', '/\\evil', 'javascript:alert(1)']) {
      await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'next@example.com', next } });
      const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
      expect((await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } })).json().next, next).toBeNull();
    }
  });
  it('keeps the private side closed to staff signed in by email link only', async () => {
    const owner = await passkeySignIn('boss@example.com');
    await db.query("INSERT INTO staff (user_id, roles, added_at) VALUES ($1, '{owner}', now())", [owner.userId]);
    const viaEmail = await app.inject({ url: '/internal/v1/connections', headers: auth(owner.emailToken) });
    expect(viaEmail.statusCode).toBe(403);
    expect((await app.inject({ url: '/internal/v1/connections', headers: auth(owner.sessionToken) })).statusCode).toBe(200);
  });
});

describe('country packs (G4, S4)', () => {
  it('reads the register: founding countries planned but not open, no money anywhere yet', async () => {
    for (const code of ['ng', 'za', 'in', 'ph', 'us', 'br', 'cm', 'fr']) {
      const c = (await app.inject(`/v1/countries/${code}`)).json();
      expect(c).toMatchObject({ status: 'notOpenYet', moneyAllowed: false, limits: [] });
    }
  });
});
