/** Giving safety (L25, W4): where gifts may be given, who may give and receive, members' own limits, fraud holds. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '@yuhshi/contracts';
import { migrate, pgliteDb, readStream, type Db } from '@yuhshi/db';
import { TestAgeCheckProvider, TestEmailProvider, TestPaymentsProvider, TestTextMessageProvider } from '@yuhshi/providers';
import { buildServer } from '../src/server';
import { asksForGifts, decideBuy, decideGive, fraudSignals, pauseEnd, type BuyFacts, type GiveFacts } from '../src/giving-rules';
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
    const r = response as { id?: string; challenge?: string; counter?: number };
    return r?.challenge === expectedChallenge && r.id === passkey.id ? { newCounter: r.counter ?? passkey.counter + 1 } : null;
  },
};

let db: Db;
let app: FastifyInstance;
let mail: TestEmailProvider;
let age: TestAgeCheckProvider;
let clock = new Date('2026-12-01T10:00:00.000Z');

beforeEach(async () => {
  clock = new Date('2026-12-01T10:00:00.000Z');
  db = await pgliteDb();
  await migrate(db);
  mail = new TestEmailProvider();
  age = new TestAgeCheckProvider();
  app = await buildServer({
    db,
    providers: { email: mail, ageCheck: age, payments: new TestPaymentsProvider(), textMessages: new TestTextMessageProvider() },
    siteOrigin: 'https://yuhshi.com',
    now: () => clock,
    webauthn: fakeWebAuthn,
  });
});
afterEach(async () => {
  await app.close();
  await db.close();
});

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

/** "Confirm it's you" for 10 minutes; the ways to confirm are tested in security.test.ts. */
const confirmed = (token: string) => app.inject({ method: 'POST', url: '/v1/auth/confirm/code/start', headers: auth(token), payload: { channel: 'email' } }).then(async (r) => {
  const code = mail.last()!.text.match(/\b(\d{6})\b/)![1]!;
  const done = await app.inject({ method: 'POST', url: '/v1/auth/confirm/code/finish', headers: auth(token), payload: { codeId: r.json().codeId, code } });
  expect(done.statusCode).toBe(200);
});
async function signIn(email: string) {
  await app.inject({ method: 'POST', url: '/v1/auth/email/start', payload: { email } });
  const token = mail.last()!.text.match(/#token=([A-Za-z0-9_-]+)/)![1]!;
  return (await app.inject({ method: 'POST', url: '/v1/auth/email/finish', payload: { token } })).json() as { userId: string; sessionToken: string };
}
async function member(email: string, username: string) {
  const who = await signIn(email);
  await app.inject({ method: 'POST', url: '/v1/me/names', headers: auth(who.sessionToken), payload: { realName: `${username} Real`, displayName: username } });
  await app.inject({ method: 'POST', url: '/v1/usernames', headers: auth(who.sessionToken), payload: { username } });
  const { checkId } = (await app.inject({ method: 'POST', url: '/v1/age-check', headers: auth(who.sessionToken), payload: { method: 'mobile-network' } })).json();
  age.set(age.lastRef(), 'adult');
  await app.inject({ method: 'POST', url: `/v1/age-check/${checkId}/finish`, headers: auth(who.sessionToken) });
  return who;
}

const now = new Date('2026-12-01T10:00:00.000Z');
const old = new Date('2026-06-01T10:00:00.000Z');
const give = (over: Partial<GiveFacts> = {}): GiveFacts => ({
  place: 'post', giverId: 'usr_a', recipientId: 'usr_b', valueUsd: 5, now,
  giverAgeChecked: true, recipientAgeChecked: true, blockedEitherWay: false, recipientReceiving: true, recipientCountryReceive: true,
  giverRestricted: false, recipientRestricted: false, giverPausedUntil: null, giverAccountCreatedAt: old,
  givenToRecipientLastDayUsd: 0, recipientGiftsBefore: 10, signals: [], ...over,
});
const buy = (over: Partial<BuyFacts> = {}): BuyFacts => ({
  amountUsd: 10, now, ageChecked: true, countryBuy: true, restricted: false, pausedUntil: null, accountCreatedAt: old,
  boughtLastDayUsd: 0, unusedUsd: 0, spentThisMonthUsd: 0, monthlyLimitUsd: null, coolingOff: false, ...over,
});

describe('where gifts may be given', () => {
  it('allows the six gift places and refuses exchanges, chats, messages, games and anything unknown', () => {
    for (const place of ['post', 'live', 'event', 'lesson', 'experience', 'culture-contribution']) expect(decideGive(give({ place })).ok, place).toBe(true);
    for (const place of ['exchange', 'chat', 'message', 'game', 'comment', '']) expect(decideGive(give({ place })), place).toEqual({ ok: false, reason: 'place-not-allowed' });
  });
  it('refuses before the age check, across a block, when receiving is off, in closed countries and to oneself', () => {
    expect(decideGive(give({ giverAgeChecked: false }))).toEqual({ ok: false, reason: 'age-check-giver' });
    expect(decideGive(give({ recipientAgeChecked: false }))).toEqual({ ok: false, reason: 'age-check-recipient' });
    expect(decideGive(give({ blockedEitherWay: true }))).toEqual({ ok: false, reason: 'blocked' });
    expect(decideGive(give({ recipientReceiving: false }))).toEqual({ ok: false, reason: 'receiving-off' });
    expect(decideGive(give({ recipientCountryReceive: false }))).toEqual({ ok: false, reason: 'country-closed' });
    expect(decideGive(give({ recipientId: 'usr_a' }))).toEqual({ ok: false, reason: 'own-gift' });
  });
  it('respects a pause and safety decisions on either side', () => {
    expect(decideGive(give({ giverPausedUntil: new Date('2027-01-01') }))).toEqual({ ok: false, reason: 'giver-paused' });
    expect(decideGive(give({ giverPausedUntil: new Date('2026-11-01') })).ok).toBe(true);
    expect(decideGive(give({ giverRestricted: true }))).toEqual({ ok: false, reason: 'giver-restricted' });
    expect(decideGive(give({ recipientRestricted: true }))).toEqual({ ok: false, reason: 'recipient-restricted' });
  });
});

describe('holds, confirmation and fraud signals', () => {
  it('asks once to confirm gifts of $20 or more', () => {
    expect(decideGive(give({ valueUsd: 19.99 }))).toMatchObject({ ok: true, confirm: false });
    expect(decideGive(give({ valueUsd: 20 }))).toMatchObject({ ok: true, confirm: true });
  });
  it('holds 14 days normally, 60 days for a recipient\'s first gifts, 60 days for review', () => {
    expect(decideGive(give())).toMatchObject({ holdDays: 14, holdReason: 'safety-hold', review: [] });
    expect(decideGive(give({ recipientGiftsBefore: 0 }))).toMatchObject({ holdDays: 60, holdReason: 'safety-hold' });
    expect(decideGive(give({ signals: ['circle', 'circle'] }))).toMatchObject({ ok: true, holdDays: 60, holdReason: 'review', review: ['circle'] });
  });
  it('never refuses a gift because of fraud signals alone: it is held for a person', () => {
    const d = decideGive(give({ signals: ['linked-accounts', 'shared-device', 'shared-card', 'spike', 'payment-risk'] }));
    expect(d.ok).toBe(true);
  });
  it('finds linked accounts, shared device or card, circles, spikes and risky payments', () => {
    const none = { sameDevice: false, sameCard: false, linkedAccounts: false, recipientGaveToGiverRecently: false, givenLastDayUsd: 10, averageDailyLast30Usd: 5, paymentRisk: false };
    expect(fraudSignals(none)).toEqual([]);
    expect(fraudSignals({ ...none, linkedAccounts: true, sameDevice: true, sameCard: true, recipientGaveToGiverRecently: true, paymentRisk: true })).toEqual(['linked-accounts', 'shared-device', 'shared-card', 'circle', 'payment-risk']);
    expect(fraudSignals({ ...none, givenLastDayUsd: 120, averageDailyLast30Usd: 10 })).toEqual(['spike']);
    expect(fraudSignals({ ...none, givenLastDayUsd: 90, averageDailyLast30Usd: 1 })).toEqual([]);
    expect(fraudSignals({ ...none, givenLastDayUsd: 120, averageDailyLast30Usd: 30 })).toEqual([]);
  });
  it('limits new accounts to $50 a day to one person', () => {
    const fresh = new Date('2026-11-20T10:00:00.000Z');
    expect(decideGive(give({ giverAccountCreatedAt: fresh, valueUsd: 50 })).ok).toBe(true);
    expect(decideGive(give({ giverAccountCreatedAt: fresh, valueUsd: 20, givenToRecipientLastDayUsd: 40 }))).toEqual({ ok: false, reason: 'new-account-limit' });
  });
});

describe('buying limits and the member\'s own controls', () => {
  it('keeps the closed-loop limits: $1,000 a day and $2,000 unused', () => {
    expect(decideBuy(buy({ amountUsd: 1000 })).ok).toBe(true);
    expect(decideBuy(buy({ amountUsd: 10, boughtLastDayUsd: 995 }))).toEqual({ ok: false, reason: 'daily-limit', limitUsd: 1000 });
    expect(decideBuy(buy({ amountUsd: 50, unusedUsd: 1980 }))).toEqual({ ok: false, reason: 'unused-limit', limitUsd: 2000 });
  });
  it('gives new accounts $100 a day and a gentle $100 monthly default', () => {
    const fresh = new Date('2026-11-25T10:00:00.000Z');
    expect(decideBuy(buy({ accountCreatedAt: fresh, amountUsd: 150 }))).toEqual({ ok: false, reason: 'new-account-limit', limitUsd: 100 });
    expect(decideBuy(buy({ accountCreatedAt: fresh, amountUsd: 20, spentThisMonthUsd: 90 }))).toEqual({ ok: false, reason: 'monthly-limit', limitUsd: 100 });
    expect(decideBuy(buy({ amountUsd: 500, spentThisMonthUsd: 900 })).ok).toBe(true);
  });
  it('follows the member\'s own monthly limit, pause and cooling-off', () => {
    expect(decideBuy(buy({ monthlyLimitUsd: 30, spentThisMonthUsd: 25 }))).toEqual({ ok: false, reason: 'monthly-limit', limitUsd: 30 });
    expect(decideBuy(buy({ pausedUntil: new Date('2027-03-01') }))).toEqual({ ok: false, reason: 'paused' });
    const d = decideBuy(buy({ coolingOff: true }));
    expect(d.ok && d.payAfter.toISOString()).toBe('2026-12-02T10:00:00.000Z');
    expect(decideBuy(buy({ ageChecked: false }))).toEqual({ ok: false, reason: 'age-check' });
    expect(decideBuy(buy({ countryBuy: false }))).toEqual({ ok: false, reason: 'country-closed' });
    expect(decideBuy(buy({ restricted: true }))).toEqual({ ok: false, reason: 'restricted' });
  });
  it('a self-pause runs 1 to 12 months and is never shortened', () => {
    expect(pauseEnd(now, 1, null).toISOString()).toBe('2027-01-01T10:00:00.000Z');
    expect(pauseEnd(now, 1, new Date('2027-06-01')).toISOString()).toBe('2027-06-01T00:00:00.000Z');
    expect(() => pauseEnd(now, 0, null)).toThrow();
    expect(() => pauseEnd(now, 13, null)).toThrow();
  });
});

describe('asking for gifts', () => {
  it('flags asking for gifts or offering something for them, in English and Portuguese', () => {
    expect(asksForGifts('Hey, send me a gift please!')).toBe(true);
    expect(asksForGifts('GIFT ME and I will follow')).toBe(true);
    expect(asksForGifts('me manda um presente')).toBe(true);
    expect(asksForGifts('If you send a gift, I’ll sing')).toBe(true);
  });
  it('does not flag ordinary talk about gifts', () => {
    expect(asksForGifts('Thank you for the lovely gift yesterday')).toBe(false);
    expect(asksForGifts('In my country we give gifts at weddings')).toBe(false);
    expect(asksForGifts('Gifted students learn fast')).toBe(false);
  });
});

describe('member controls on the server', () => {
  it('turns receiving on only after the age check', async () => {
    const plain = await signIn('ama@example.com');
    const refused = await app.inject({ method: 'POST', url: '/v1/me/giving', headers: auth(plain.sessionToken), payload: { receiving: true } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('ageCheckNeeded');
    const kofi = await member('kofi@example.com', 'kofi.b');
    // Receiving gifts is money: a confirmed phone number too (owner, 2026-12-03).
    await db.query('UPDATE users SET phone_confirmed_at = NULL WHERE id = $1', [kofi.userId]);
    const noPhone = await app.inject({ method: 'POST', url: '/v1/me/giving', headers: auth(kofi.sessionToken), payload: { receiving: true } });
    expect(noPhone.json()).toMatchObject({ code: 'contactsNeeded', field: 'phone' });
    await db.query('UPDATE users SET phone_confirmed_at = $2 WHERE id = $1', [kofi.userId, now.toISOString()]);
    // Turning gifts on is money: "Confirm it's you" first (owner, 2026-12-03).
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: auth(kofi.sessionToken), payload: { receiving: true } })).json().code).toBe('confirmNeeded');
    await confirmed(kofi.sessionToken);
    const on = (await app.inject({ method: 'POST', url: '/v1/me/giving', headers: auth(kofi.sessionToken), payload: { receiving: true } })).json();
    expect(on.receiving).toBe(true);
    const read = (await app.inject({ url: '/v1/me/giving', headers: auth(kofi.sessionToken) })).json();
    expect(read).toMatchObject({ receiving: true, newAccount: true, defaultMonthlyLimitMinor: 10000, coolingOffHours: 24 });
  });
  it('lowers a limit at once but waits 24 hours to raise or remove it', async () => {
    const ama = await member('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { monthlyLimitUsd: 50 } })).json().monthlyLimitMinor).toBe(5000);
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { monthlyLimitUsd: 20 } })).json().monthlyLimitMinor).toBe(2000);
    const raised = (await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { monthlyLimitUsd: 200 } })).json();
    expect(raised.monthlyLimitMinor).toBe(2000);
    expect(raised.pendingLimit).toEqual({ minor: 20000, from: '2026-12-02T10:00:00.000Z' });
    clock = new Date('2026-12-02T10:00:01.000Z');
    expect((await app.inject({ url: '/v1/me/giving', headers: h })).json()).toMatchObject({ monthlyLimitMinor: 20000, pendingLimit: null });
    const removed = (await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { monthlyLimitUsd: null } })).json();
    expect(removed).toMatchObject({ monthlyLimitMinor: 20000, pendingLimit: { minor: null } });
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { monthlyLimitUsd: 2.5 } })).statusCode).toBe(422);
  });
  it('pauses for whole months, never shorter than an existing pause', async () => {
    const ama = await member('ama@example.com', 'ama.m');
    const h = auth(ama.sessionToken);
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { pauseMonths: 6 } })).json().pausedUntil).toBe('2027-06-01T10:00:00.000Z');
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { pauseMonths: 1 } })).json().pausedUntil).toBe('2027-06-01T10:00:00.000Z');
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { pauseMonths: 13 } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/v1/me/giving', headers: h, payload: { coolingOff: true } })).json().coolingOff).toBe(true);
  });
  it('is only for signed-in people', async () => {
    expect((await app.inject({ url: '/v1/me/giving' })).statusCode).toBe(401);
  });
});
