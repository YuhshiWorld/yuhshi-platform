import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { migrate, pgliteDb, type Db } from '@yuhshi/db';
import { MemoryVault, TestAgeCheckProvider, TestEmailProvider, TestIdentityCheckProvider, TestPaymentsProvider, TestTextMessageProvider } from '@yuhshi/providers';
import { buildServer } from '../src/server';
import { passwordProblem, reminderPoints, safeReminder } from '../src/sign-in';
import { base32, fromBase32, otpauthUri, stepOf, totpAt, totpStep } from '../src/two-step';
import type { WebAuthn } from '../src/webauthn';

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
    const r = response as { id?: string; challenge?: string };
    return r?.challenge === expectedChallenge && r.id === passkey.id ? { newCounter: passkey.counter + 1 } : null;
  },
};

let db: Db;
let app: FastifyInstance;
let mail: TestEmailProvider;
let texts: TestTextMessageProvider;
let identity: TestIdentityCheckProvider;
let clock: Date;

beforeEach(async () => {
  clock = new Date('2026-12-03T10:00:00.000Z');
  db = await pgliteDb();
  await migrate(db);
  mail = new TestEmailProvider();
  texts = new TestTextMessageProvider();
  identity = new TestIdentityCheckProvider();
  app = await buildServer({
    db,
    providers: { email: mail, ageCheck: new TestAgeCheckProvider(), payments: new TestPaymentsProvider(), textMessages: texts, identityCheck: identity },
    siteOrigin: 'https://yuhshi.com',
    now: () => clock,
    vault: new MemoryVault(),
    webauthn: fakeWebAuthn,
  });
});
afterEach(async () => {
  await app.close();
  await db.close();
});

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const later = (hours: number) => (clock = new Date(clock.getTime() + hours * 3600_000));
const lastCode = (text: string) => text.match(/\b(\d{6})\b/)![1]!;
const STRONG = 'jollof on a rainy tuesday in lagos';

async function codeSignIn(channel: 'email' | 'phone', to: string) {
  const start = (await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel, to } })).json();
  const code = lastCode(channel === 'phone' ? texts.sent.at(-1)!.text : mail.last()!.text);
  const res = await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.codeId, code } });
  return res.json() as { userId: string; sessionToken: string; isNew: boolean; signupComplete: boolean; askSecondContact: boolean };
}

/** A whole sign-up, the way the app walks it: code, birth date, names, username, password, recovery codes, agree. */
async function signUp(email: string, username: string, phone?: string) {
  const me = await codeSignIn('email', email);
  const h = auth(me.sessionToken);
  expect((await app.inject({ method: 'POST', url: '/v1/me/signup/birth-date', headers: h, payload: { date: '1995-04-12' } })).json().adult).toBe(true);
  await app.inject({ method: 'POST', url: '/v1/me/names', headers: h, payload: { realName: `${username} Real`, displayName: username } });
  await app.inject({ method: 'POST', url: '/v1/usernames', headers: h, payload: { username } });
  if (phone) {
    const s = (await app.inject({ method: 'POST', url: '/v1/me/contacts/start', headers: h, payload: { channel: 'phone', to: phone } })).json();
    await app.inject({ method: 'POST', url: '/v1/me/contacts/finish', headers: h, payload: { codeId: s.codeId, code: lastCode(texts.sent.at(-1)!.text) } });
  } else await app.inject({ method: 'POST', url: '/v1/me/contacts/later', headers: h });
  expect((await app.inject({ method: 'PUT', url: '/v1/me/password', headers: h, payload: { password: STRONG } })).statusCode).toBe(200);
  const codes = (await app.inject({ method: 'POST', url: '/v1/me/recovery-codes', headers: h })).json();
  expect((await app.inject({ method: 'POST', url: '/v1/me/signup/finish', headers: h, payload: { agreed: true } })).json().ok).toBe(true);
  return { ...me, codes: codes as { recoveryCode: string; backupCodes: string[] } };
}

const confirmWithPassword = (token: string) => app.inject({ method: 'POST', url: '/v1/auth/confirm/password', headers: auth(token), payload: { password: STRONG } });

describe('sign up and sign in with email or phone, each with a 6-digit code (owner, 2026-12-03)', () => {
  it('sends one email with a link and a 6-digit code, and either works', async () => {
    const start = await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'email', to: 'Ama@Example.com' } });
    expect(start.statusCode).toBe(202);
    const text = mail.last()!.text;
    expect(text).toMatch(/\b\d{6}\b/);
    expect(text).toMatch(/#token=/);
    expect(text).toMatch(/Never share this code/);
    const done = (await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.json().codeId, code: lastCode(text) } })).json();
    expect(done).toMatchObject({ isNew: true, signupComplete: false });
    expect((await db.query<{ email: string }>('SELECT email FROM users'))[0]!.email).toBe('ama@example.com');
  });

  it('signs up with a phone number: a private, sealed number and at most 3 codes a day', async () => {
    const me = await codeSignIn('phone', '+234 803 123 4567');
    expect(me.isNew).toBe(true);
    expect(texts.sent[0]).toMatchObject({ to: '+2348031234567', purpose: 'sign-in-code' });
    const row = (await db.query<{ phone_sealed: string; phone_hash: string; phone_last2: string; email: string | null }>('SELECT * FROM users'))[0]!;
    expect(row.email).toBeNull();
    expect(row.phone_last2).toBe('67');
    expect(row.phone_sealed).toMatch(/^v1\./);
    expect(JSON.stringify(await db.query('SELECT * FROM users'))).not.toContain('8031234567');
    // Nothing about the number in the permanent log or the codes left behind.
    expect(JSON.stringify(await db.query('SELECT * FROM events'))).not.toContain('8031234567');
    expect((await db.query<{ target: string | null }>('SELECT target FROM sign_in_codes')).every((c) => c.target === null)).toBe(true);
    // The same person signs in again with a new code; the fourth code in a day is refused.
    await codeSignIn('phone', '+2348031234567');
    await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'phone', to: '+2348031234567' } });
    const fourth = await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'phone', to: '+2348031234567' } });
    expect(fourth.json()).toMatchObject({ code: 'rateLimited' });
    expect(fourth.json().message).toMatch(/3 codes today/);
  });

  it('refuses numbers that are not real numbers', async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'phone', to: '12345' } })).json().field).toBe('to');
  });

  it('allows 5 tries per code, then the code stops working', async () => {
    const start = (await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'email', to: 'kofi@example.com' } })).json();
    const right = lastCode(mail.last()!.text);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.codeId, code: wrong } })).json().message).toMatch(/isn't right/);
    const fifth = (await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.codeId, code: wrong } })).json();
    expect(fifth.message).toMatch(/expired|Too many/);
    later(1);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.codeId, code: right } })).statusCode).not.toBe(200);
  });
});

describe('sign-up steps', () => {
  it('checks the birth date without keeping it, and removes an under-18 sign-up with nothing kept', async () => {
    const teen = await codeSignIn('email', 'teen@example.com');
    const res = await app.inject({ method: 'POST', url: '/v1/me/signup/birth-date', headers: auth(teen.sessionToken), payload: { date: '2010-06-01' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ adult: false });
    expect(await db.query("SELECT * FROM users WHERE email = 'teen@example.com'")).toHaveLength(0);
    expect((await app.inject({ url: '/v1/me', headers: auth(teen.sessionToken) })).statusCode).toBe(401);
    const adult = await codeSignIn('email', 'ada@example.com');
    await app.inject({ method: 'POST', url: '/v1/me/signup/birth-date', headers: auth(adult.sessionToken), payload: { date: '1990-01-01' } });
    expect(JSON.stringify(await db.query('SELECT * FROM users'))).not.toContain('1990');
  });

  it('finishes only when names, username, a passkey or password and recovery codes are done', async () => {
    const me = await codeSignIn('email', 'ada@example.com');
    const h = auth(me.sessionToken);
    const early = (await app.inject({ method: 'POST', url: '/v1/me/signup/finish', headers: h, payload: { agreed: true } })).json();
    expect(early.field).toBe('names,username,passkey-or-password,recovery-codes');
    const done = await signUp('kofi@example.com', 'kofi.b');
    expect(done.codes.backupCodes).toHaveLength(10);
    expect(done.codes.recoveryCode).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    // Codes are shown once and kept only as hashes.
    expect(JSON.stringify(await db.query('SELECT * FROM recovery_codes'))).not.toContain(done.codes.backupCodes[0]!);
  });
});

describe('passwords (decision A)', () => {
  it('needs 15+ characters and refuses common passwords and the person\'s own names', () => {
    expect(passwordProblem('short one')).toBe('too-short');
    expect(passwordProblem('passwordpassword')).toBe('common');
    expect(passwordProblem('aaaaaaaaaaaaaaaaaa')).toBe('repeated');
    expect(passwordProblem('ama.mensah.forever.ok', { username: 'ama.mensah' })).toBe('contains-name');
    expect(passwordProblem(STRONG)).toBeNull();
  });

  it('signs in by email, phone or username with one answer for every miss, and waits after 5 wrong tries', async () => {
    await signUp('ama@example.com', 'ama.m', '+2348031234567');
    for (const identifier of ['ama@example.com', '+234 803 123 4567', '@ama.m']) {
      const ok = await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier, password: STRONG } });
      expect(ok.statusCode, identifier).toBe(200);
    }
    const nobody = (await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'nobody@example.com', password: STRONG } })).json();
    const wrong = (await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama@example.com', password: 'not the right one at all' } })).json();
    expect(nobody.message).toBe(wrong.message);
    for (let i = 0; i < 4; i++) await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama@example.com', password: 'still not right at all ok' } });
    const waiting = (await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama@example.com', password: STRONG } })).json();
    expect(waiting.code).toBe('rateLimited');
    later(0.1);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama@example.com', password: STRONG } })).statusCode).toBe(200);
    // Never a wipe: the account and its codes are still there.
    expect(await db.query('SELECT * FROM recovery_codes')).toHaveLength(11);
    // Only an Argon2id hash is kept.
    expect((await db.query<{ password_hash: string }>('SELECT password_hash FROM users'))[0]!.password_hash).toMatch(/^\$argon2id\$/);
  });
});

describe("Confirm it's you", () => {
  it('guards sensitive changes, never safety tools', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    expect((await app.inject({ method: 'PUT', url: '/v1/me/password', headers: h, payload: { password: 'a whole new phrase for yuhshi' } })).json().code).toBe('confirmNeeded');
    expect((await app.inject({ method: 'POST', url: '/v1/me/recovery-codes', headers: h })).json().code).toBe('confirmNeeded');
    // Decision (a): an email or text code confirms only while none of passkey, password and 2FA is set up.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/confirm/code/start', headers: h, payload: { channel: 'email' } })).statusCode).toBe(403);
    expect((await confirmWithPassword(ama.sessionToken)).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/v1/me/password', headers: h, payload: { password: 'a whole new phrase for yuhshi' } })).statusCode).toBe(200);
    // It lasts 10 minutes.
    later(0.2);
    expect((await app.inject({ method: 'POST', url: '/v1/me/recovery-codes', headers: h })).json().code).toBe('confirmNeeded');
    // Report, block, Leave, Quick hide and Get help now are never behind it; neither are stopping a recovery or pausing.
    const block = await app.inject({ method: 'POST', url: '/v1/blocks', headers: h, payload: { username: 'nobody.here' } });
    expect(block.json().code).not.toBe('confirmNeeded');
    expect((await app.inject({ method: 'POST', url: '/v1/me/freeze', headers: h })).statusCode).toBe(200);
  });

  it('does not let the last strong way in be removed', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    await confirmWithPassword(ama.sessionToken);
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/password', headers: auth(ama.sessionToken) })).json().code).toBe('conflict');
  });
});

describe('the second contact and "Keep your account safe" reminders', () => {
  it('adds a phone to an email account, and money needs both', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    expect((await app.inject({ url: '/v1/me/money-ready', headers: h })).json()).toMatchObject({ ready: false, missing: ['phone'] });
    const s = (await app.inject({ method: 'POST', url: '/v1/me/contacts/start', headers: h, payload: { channel: 'phone', to: '+27 82 123 4567' } })).json();
    expect(s.last2).toBe('67');
    const done = await app.inject({ method: 'POST', url: '/v1/me/contacts/finish', headers: h, payload: { codeId: s.codeId, code: lastCode(texts.sent.at(-1)!.text) } });
    expect(done.statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/me/money-ready', headers: h })).json()).toMatchObject({ ready: true, missing: [] });
    // The same number cannot go on a second account.
    const kofi = await signUp('kofi@example.com', 'kofi.b');
    const s2 = (await app.inject({ method: 'POST', url: '/v1/me/contacts/start', headers: auth(kofi.sessionToken), payload: { channel: 'phone', to: '+27821234567' } })).json();
    expect((await app.inject({ method: 'POST', url: '/v1/me/contacts/finish', headers: auth(kofi.sessionToken), payload: { codeId: s2.codeId, code: lastCode(texts.sent.at(-1)!.text) } })).json().code).toBe('conflict');
  });

  it('reminds on day 3 (card), days 14 and 30, then every 60 days, with "Remind me in 90 days"', async () => {
    expect(reminderPoints(13)).toEqual([]);
    expect(reminderPoints(31)).toEqual([14, 30]);
    expect(reminderPoints(151)).toEqual([14, 30, 90, 150]);
    const start = new Date('2026-12-01T00:00:00Z');
    const at = (d: number) => new Date(start.getTime() + d * 86_400_000);
    const base = { missing: true, laterAt: start, snoozedUntil: null, cardDismissedAt: null, notifiedAt: null };
    expect(safeReminder(base, at(2))).toEqual({ card: false, notify: false });
    expect(safeReminder(base, at(3))).toEqual({ card: true, notify: false });
    expect(safeReminder(base, at(14))).toEqual({ card: true, notify: true });
    expect(safeReminder({ ...base, notifiedAt: at(14) }, at(20)).notify).toBe(false);
    expect(safeReminder({ ...base, notifiedAt: at(14) }, at(30)).notify).toBe(true);
    expect(safeReminder({ ...base, snoozedUntil: at(100) }, at(50))).toEqual({ card: false, notify: false });
    expect(safeReminder({ ...base, missing: false }, at(50))).toEqual({ card: false, notify: false });
    const ama = await signUp('ama@example.com', 'ama.m');
    later(24 * 3);
    const sec = (await app.inject({ url: '/v1/me/security', headers: auth(ama.sessionToken) })).json();
    expect(sec.reminder).toEqual({ card: true, notify: false });
    expect(sec.fixes).toEqual(expect.arrayContaining(['add-phone', 'add-passkey', 'choose-passport-friends']));
    await app.inject({ method: 'POST', url: '/v1/me/security/reminder', headers: auth(ama.sessionToken), payload: { what: 'snooze' } });
    expect((await app.inject({ url: '/v1/me/security', headers: auth(ama.sessionToken) })).json().reminder).toEqual({ card: false, notify: false });
  });
});

describe("Can't sign in?", () => {
  it('lets a backup code back in at once, once, with 24 restricted hours and every other device signed out', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const back = await app.inject({ method: 'POST', url: '/v1/recover/code', payload: { identifier: 'ama.m', code: ama.codes.backupCodes[0]!.toLowerCase() } });
    expect(back.statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).statusCode).toBe(401);
    const h = auth(back.json().sessionToken);
    await confirmWithPassword(back.json().sessionToken);
    expect((await app.inject({ method: 'PUT', url: '/v1/me/password', headers: h, payload: { password: 'a whole new phrase for yuhshi' } })).json().code).toBe('restricted');
    later(25);
    await confirmWithPassword(back.json().sessionToken);
    expect((await app.inject({ method: 'PUT', url: '/v1/me/password', headers: h, payload: { password: 'a whole new phrase for yuhshi' } })).statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/v1/recover/code', payload: { identifier: 'ama.m', code: ama.codes.backupCodes[0] } });
    expect(again.statusCode).toBe(401);
  });

  it('lets Passport Friends help: 2 of 3 approve, then 24 hours, and the owner can stop it', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const friends = [await signUp('f1@example.com', 'friend.one'), await signUp('f2@example.com', 'friend.two'), await signUp('f3@example.com', 'friend.three')];
    for (const f of friends)
      for (const [a, b] of [
        [ama.userId, f.userId],
        [f.userId, ama.userId],
      ])
        await db.query('INSERT INTO keep_in_touch (user_id, other_id, at) VALUES ($1, $2, $3)', [a, b, clock.toISOString()]);
    expect((await app.inject({ method: 'PUT', url: '/v1/me/recovery-friends', headers: auth(ama.sessionToken), payload: { friendIds: friends.map((f) => f.userId) } })).statusCode).toBe(200);
    const asked = (await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: 'ama@example.com', method: 'passport-friends' } })).json();
    expect(asked).toMatchObject({ status: 'waiting-approvals', approvalsNeeded: 2 });
    for (const f of friends.slice(0, 2)) {
      const asks = (await app.inject({ url: '/v1/me/recovery-asks', headers: auth(f.sessionToken) })).json().asks;
      expect(asks[0].person.username).toBe('ama.m');
      expect((await app.inject({ method: 'POST', url: `/v1/me/recovery-asks/${asks[0].id}`, headers: auth(f.sessionToken), payload: { decision: 'approve' } })).json().code).toBe('confirmNeeded');
      await confirmWithPassword(f.sessionToken);
      await app.inject({ method: 'POST', url: `/v1/me/recovery-asks/${asks[0].id}`, headers: auth(f.sessionToken), payload: { decision: 'approve' } });
    }
    expect(mail.outbox.some((m) => m.to === 'ama@example.com' && /getting back into your Yuhshi account/.test(m.subject))).toBe(true);
    const early = await app.inject({ method: 'POST', url: '/v1/recover/finish', payload: { id: asked.id, secret: asked.secret } });
    expect(early.statusCode).toBe(403);
    later(24);
    const done = await app.inject({ method: 'POST', url: '/v1/recover/finish', payload: { id: asked.id, secret: asked.secret } });
    expect(done.statusCode).toBe(200);
    // Another request, stopped by the owner's own device.
    const again = (await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: 'ama@example.com', method: 'passport-friends' } })).json();
    const mine = (await app.inject({ url: '/v1/me/recovery', headers: auth(done.json().sessionToken) })).json().requests;
    expect(mine[0].id).toBe(again.id);
    expect((await app.inject({ method: 'POST', url: `/v1/me/recovery/${again.id}/stop`, headers: auth(done.json().sessionToken) })).statusCode).toBe(200);
  });

  it('needs both an email and a phone code, never a phone code alone, then 24 hours', async () => {
    await signUp('ama@example.com', 'ama.m', '+2348031234567');
    const r = (await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: '+2348031234567', method: 'email-and-phone-codes' } })).json();
    const emailCode = lastCode(mail.outbox.filter((m) => /get back into/.test(m.text)).at(-1)!.text);
    const phoneCode = lastCode(texts.sent.at(-1)!.text);
    const onlyPhone = await app.inject({ method: 'POST', url: '/v1/recover/codes', payload: { id: r.id, secret: r.secret, emailCodeId: r.emailCodeId, emailCode: '000000', phoneCodeId: r.phoneCodeId, phoneCode } });
    expect(onlyPhone.statusCode).toBe(422);
    const r2 = (await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: 'ama@example.com', method: 'email-and-phone-codes' } })).json();
    const both = await app.inject({
      method: 'POST',
      url: '/v1/recover/codes',
      payload: { id: r2.id, secret: r2.secret, emailCodeId: r2.emailCodeId, emailCode: lastCode(mail.outbox.filter((m) => /get back into/.test(m.text)).at(-1)!.text), phoneCodeId: r2.phoneCodeId, phoneCode: lastCode(texts.sent.at(-1)!.text) },
    });
    expect(both.json().status).toBe('waiting');
    void emailCode;
    later(24);
    expect((await app.inject({ method: 'POST', url: '/v1/recover/finish', payload: { id: r2.id, secret: r2.secret } })).statusCode).toBe(200);
  });

  it('uses the ID check with only yes or no kept, and finishes after 72 hours', async () => {
    await signUp('ama@example.com', 'ama.m');
    const r = (await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: 'ama.m', method: 'id-check' } })).json();
    expect(r.url).toMatch(/identity\.test/);
    identity.set(identity.lastRef(), 'match');
    expect((await app.inject({ method: 'POST', url: '/v1/recover/status', payload: { id: r.id, secret: r.secret } })).json().readyAt).toBeTruthy();
    expect((await db.query<{ partner_ref: string | null }>('SELECT partner_ref FROM recovery_requests'))[0]!.partner_ref).toBeNull();
    later(71);
    expect((await app.inject({ method: 'POST', url: '/v1/recover/finish', payload: { id: r.id, secret: r.secret } })).statusCode).toBe(403);
    later(1);
    expect((await app.inject({ method: 'POST', url: '/v1/recover/finish', payload: { id: r.id, secret: r.secret } })).statusCode).toBe(200);
  });

  it('answers the same for accounts that do not exist', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/recover/start', payload: { identifier: 'nobody.at.all', method: 'passport-friends' } });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ status: 'waiting-approvals' });
  });

  it('"Someone else got into my account" signs out everywhere and stops sign-in until a recovery', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    await app.inject({ method: 'POST', url: '/v1/me/freeze', headers: auth(ama.sessionToken) });
    expect((await app.inject({ url: '/v1/me', headers: auth(ama.sessionToken) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama.m', password: STRONG } })).json().message).toMatch(/paused/);
    const back = await app.inject({ method: 'POST', url: '/v1/recover/code', payload: { identifier: 'ama.m', code: ama.codes.recoveryCode } });
    expect(back.statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/me', headers: auth(back.json().sessionToken) })).statusCode).toBe(200);
  });
});

describe('approve on another device, and QR sign-in', () => {
  it('lets a signed-in device approve a new one with the code it shows, after Confirm it\'s you', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const start = (await app.inject({ method: 'POST', url: '/v1/auth/approve/start', payload: { identifier: 'ama.m', deviceName: 'Chrome on a laptop' } })).json();
    expect(start.code).toMatch(/^\d{6}$/);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/approve/poll', payload: { id: start.id, poll: start.poll } })).json().status).toBe('waiting');
    const list = (await app.inject({ url: '/v1/me/approvals', headers: auth(ama.sessionToken) })).json().approvals;
    expect(list[0]).toMatchObject({ id: start.id, deviceName: 'Chrome on a laptop' });
    expect((await app.inject({ method: 'POST', url: `/v1/me/approvals/${start.id}`, headers: auth(ama.sessionToken), payload: { code: '000001' } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: `/v1/me/approvals/${start.id}`, headers: auth(ama.sessionToken), payload: { code: start.code } })).json().code).toBe('confirmNeeded');
    await confirmWithPassword(ama.sessionToken);
    await app.inject({ method: 'POST', url: `/v1/me/approvals/${start.id}`, headers: auth(ama.sessionToken), payload: { code: start.code } });
    const signed = (await app.inject({ method: 'POST', url: '/v1/auth/approve/poll', payload: { id: start.id, poll: start.poll } })).json();
    expect(signed.userId).toBe(ama.userId);
    // Used once only.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/approve/poll', payload: { id: start.id, poll: start.poll } })).statusCode).toBe(404);
  });

  it('signs in by QR code with no name typed', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const start = (await app.inject({ method: 'POST', url: '/v1/auth/approve/start', payload: {} })).json();
    expect(start.qrUrl).toBe(`https://app.yuhshi.com/settings/security#approve=${start.id}&code=${start.code}`);
    await confirmWithPassword(ama.sessionToken);
    await app.inject({ method: 'POST', url: `/v1/me/approvals/${start.id}`, headers: auth(ama.sessionToken), payload: { code: start.code, via: 'qr' } });
    const signed = (await app.inject({ method: 'POST', url: '/v1/auth/approve/poll', payload: { id: start.id, poll: start.poll } })).json();
    expect(signed.userId).toBe(ama.userId);
    const methods = await db.query<{ method: string }>('SELECT method FROM sessions WHERE user_id = $1 ORDER BY created_at', [ama.userId]);
    expect(methods.map((m) => m.method)).toContain('qr');
  });
});

describe('Settings › Security checkup', () => {
  it('shows each way in, masked, with recent sign-ins for 90 days', async () => {
    const ama = await signUp('ama@example.com', 'ama.m', '+2348031234567');
    const sec = (await app.inject({ url: '/v1/me/security', headers: auth(ama.sessionToken) })).json();
    expect(sec).toMatchObject({ email: { masked: 'a***@e***.com' }, phone: { last2: '67' }, password: { set: true }, recoveryCodes: { set: true, backupLeft: 10 }, moneyReady: true, signupComplete: true });
    expect(sec.recentSignIns[0]).toMatchObject({ current: true, method: 'email-code' });
    expect(JSON.stringify(sec)).not.toContain('8031234567');
  });
});

describe('the two-step check, 2FA (owner, 2026-12-03)', () => {
  const codeNow = (secret: string) => totpAt(secret, stepOf(clock));
  const passwordSignIn = (body: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/v1/auth/password', payload: { identifier: 'ama.m', password: STRONG, ...body } }).then((r) => r.json());

  async function withApp() {
    const ama = await signUp('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    // Setting it up is a critical action.
    expect((await app.inject({ method: 'POST', url: '/v1/me/two-step/app/start', headers: h })).json().code).toBe('confirmNeeded');
    await confirmWithPassword(ama.sessionToken);
    const start = (await app.inject({ method: 'POST', url: '/v1/me/two-step/app/start', headers: h })).json();
    // The app shows the username, never a real name or an email.
    expect(start.uri).toBe(otpauthUri(start.secret, '@ama.m'));
    expect(start.uri).not.toContain('example.com');
    expect((await app.inject({ method: 'POST', url: '/v1/me/two-step/app/finish', headers: h, payload: { code: '000000' } })).json().field).toBe('code');
    expect((await app.inject({ method: 'POST', url: '/v1/me/two-step/app/finish', headers: h, payload: { code: codeNow(start.secret) } })).statusCode).toBe(200);
    return { ...ama, secret: start.secret as string };
  }

  it('follows RFC 6238 (the SHA-1 test vectors) and allows one step of clock drift, never a replay', () => {
    const secret = base32(new TextEncoder().encode('12345678901234567890'));
    expect(new TextDecoder().decode(fromBase32(secret))).toBe('12345678901234567890');
    expect(totpAt(secret, Math.floor(59 / 30), 8)).toBe('94287082');
    expect(totpAt(secret, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(totpAt(secret, Math.floor(20000000000 / 30), 8)).toBe('65353130');
    const at = new Date(1111111109_000);
    const step = Math.floor(1111111109 / 30);
    expect(totpStep(secret, totpAt(secret, step - 1), at, null)).toBe(step - 1);
    expect(totpStep(secret, totpAt(secret, step - 2), at, null)).toBeNull();
    expect(totpStep(secret, totpAt(secret, step), at, step)).toBeNull();
  });

  it('asks for it at sign-in, then trusts the device for 30 days, never on a shared phone', async () => {
    const ama = await withApp();
    expect((await app.inject({ url: '/v1/me/security', headers: auth(ama.sessionToken) })).json()).toMatchObject({ twoStep: { app: true, keys: 0 } });
    // The password alone gives a ticket, never a session.
    const first = await passwordSignIn();
    expect(first.sessionToken).toBeUndefined();
    expect(first.twoStep).toMatchObject({ app: true, keys: false });
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: first.twoStep.ticket, code: '123456' } })).json().field).toBe('code');
    later(0.01);
    const done = (await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: first.twoStep.ticket, code: codeNow(ama.secret) } })).json();
    expect(done.sessionToken).toBeTruthy();
    expect(done.trust).toBeTruthy();
    // The same ticket cannot be used twice.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: first.twoStep.ticket, code: codeNow(ama.secret) } })).statusCode).toBe(422);
    // The trusted device signs in with the password alone, for 30 days.
    expect((await passwordSignIn({ trust: done.trust })).sessionToken).toBeTruthy();
    later(24 * 31);
    expect((await passwordSignIn({ trust: done.trust })).twoStep).toBeTruthy();
    // A shared phone is never trusted.
    const shared = await passwordSignIn({ shared: true });
    later(0.01);
    const sharedDone = (await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: shared.twoStep.ticket, code: codeNow(ama.secret) } })).json();
    expect(sharedDone.sessionToken).toBeTruthy();
    expect(sharedDone.trust).toBeNull();
  });

  it('takes a backup code once, and ends the sign-in after 5 wrong tries', async () => {
    const ama = await withApp();
    const t = (await passwordSignIn()).twoStep.ticket;
    const backup = ama.codes.backupCodes[0]!;
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t, code: backup } })).json().sessionToken).toBeTruthy();
    const t2 = (await passwordSignIn()).twoStep.ticket;
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t2, code: backup } })).json().field).toBe('code');
    for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t2, code: '111111' } });
    const fifth = await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t2, code: '111111' } });
    expect(fifth.json().message).toMatch(/expired/);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t2, code: codeNow(ama.secret) } })).json().message).toMatch(/expired/);
    // A ticket lasts 10 minutes.
    const t3 = (await passwordSignIn()).twoStep.ticket;
    later(0.2);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t3, code: codeNow(ama.secret) } })).json().message).toMatch(/expired/);
  });

  it('guards every way in: email and phone codes and the email link too', async () => {
    await withApp();
    const start = (await app.inject({ method: 'POST', url: '/v1/auth/code/start', payload: { channel: 'email', to: 'ama@example.com' } })).json();
    const byCode = (await app.inject({ method: 'POST', url: '/v1/auth/code/finish', payload: { codeId: start.codeId, code: lastCode(mail.last()!.text) } })).json();
    expect(byCode.sessionToken).toBeUndefined();
    expect(byCode.twoStep.ticket).toBeTruthy();
    await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email: 'ama@example.com' } });
    const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
    const byLink = (await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } })).json();
    expect(byLink.sessionToken).toBeUndefined();
    expect(byLink.twoStep.ticket).toBeTruthy();
  });

  it('adds a security key that completes the check but never signs in alone', async () => {
    const ama = await signUp('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    await confirmWithPassword(ama.sessionToken);
    const o = (await app.inject({ method: 'POST', url: '/v1/me/two-step/key/options', headers: h })).json();
    expect((await app.inject({ method: 'POST', url: '/v1/me/two-step/key/finish', headers: h, payload: { challengeId: o.challengeId, response: { id: 'key-1', challenge: o.options.challenge }, name: 'Blue key' } })).statusCode).toBe(200);
    const listed = (await app.inject({ url: '/v1/me/two-step', headers: h })).json();
    expect(listed.keys).toHaveLength(1);
    expect(listed.app.on).toBe(false);
    // Not a passkey: not in the passkey list, and not a way in on its own.
    expect((await app.inject({ url: '/v1/passkeys', headers: h })).json().passkeys).toHaveLength(0);
    const p = (await app.inject({ method: 'POST', url: '/v1/auth/passkey/options' })).json();
    expect((await app.inject({ method: 'POST', url: '/v1/auth/passkey/finish', payload: { challengeId: p.challengeId, response: { id: 'key-1', challenge: p.options.challenge } } })).statusCode).toBe(401);
    // With the password, the key finishes the sign-in.
    const t = (await passwordSignIn()).twoStep;
    expect(t).toMatchObject({ app: false, keys: true });
    const ko = (await app.inject({ method: 'POST', url: '/v1/auth/two-step/key/options', payload: { ticket: t.ticket } })).json();
    const done = (await app.inject({ method: 'POST', url: '/v1/auth/two-step/key/finish', payload: { ticket: t.ticket, challengeId: ko.challengeId, response: { id: 'key-1', challenge: ko.options.challenge } } })).json();
    expect(done.sessionToken).toBeTruthy();
  });

  it('is one of the three ways to confirm it\'s you, and removing it forgets trusted devices', async () => {
    const ama = await withApp();
    const h = auth(ama.sessionToken);
    later(0.2);
    later(0.01);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/confirm/two-step', headers: h, payload: { code: '000000' } })).json().field).toBe('code');
    expect((await app.inject({ method: 'POST', url: '/v1/auth/confirm/two-step', headers: h, payload: { code: codeNow(ama.secret) } })).statusCode).toBe(200);
    const t = (await passwordSignIn()).twoStep.ticket;
    later(0.01);
    const trust = (await app.inject({ method: 'POST', url: '/v1/auth/two-step', payload: { ticket: t, code: codeNow(ama.secret) } })).json().trust;
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/two-step/app', headers: h })).statusCode).toBe(200);
    expect(await db.query('SELECT 1 FROM trusted_devices')).toHaveLength(0);
    expect((await passwordSignIn({ trust })).sessionToken).toBeTruthy();
    expect((await app.inject({ url: '/v1/me/security', headers: h })).json().fixes).toContain('add-two-step');
  });

  it('asks "Confirm it\'s you" before every critical action', async () => {
    const ama = await signUp('ama@example.com', 'ama.m', '+27821234567');
    const h = auth(ama.sessionToken);
    await app.inject({ method: 'POST', url: '/v1/age/check/start', headers: h });
    const critical: Array<[string, string, Record<string, unknown>?]> = [
      ['PUT', '/v1/me/password', { password: 'a whole new phrase for yuhshi' }],
      ['POST', '/v1/me/recovery-codes'],
      ['POST', '/v1/me/two-step/app/start'],
      ['DELETE', '/v1/me/two-step/app'],
      ['POST', '/v1/me/two-step/key/options'],
      ['DELETE', '/v1/me/two-step/key/key-1'],
      ['POST', '/v1/me/names', { realName: 'Ama Owusu' }],
      ['POST', '/v1/auth/signout-everywhere'],
    ];
    for (const [method, url, payload] of critical) {
      const res = await app.inject({ method: method as 'POST', url, headers: h, ...(payload ? { payload } : {}) });
      expect([url, res.json().code]).toEqual([url, 'confirmNeeded']);
    }
  });
});
