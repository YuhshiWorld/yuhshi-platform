/**
 * Signed-out screens (Sign-Up and Sign-In Framework, owner 2026-12-03): start with email or phone number and a 6-digit
 * code (an email also carries a link), a passkey, approve on another device, a QR code, a password or a username,
 * then "or" and Google, Microsoft and Apple. "Can't sign in?" opens the ways back in. Same steps for every way in (L17).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { getCountryCallingCode } from 'libphonenumber-js/min';
import { en, type WordKey } from '@yuhshi/i18n';
import { borderWidth, space, control } from '@yuhshi/tokens';
import { AccountField, Banner, Button, Choice, Row, Text, TextField, Waiting, useTheme, Logo, HandleField } from '@yuhshi/ui';
import { useApp } from '../context';
import { Page, Padded, TopBar } from '../components/Chrome';
import { LanguageCountry, languageLabel } from './LanguageCountry';
import { GetHelpContent } from './Help';
import { LegalNoticeForm } from './Legal';
import { Recover } from './Recover';
import { QrCode } from '../components/QrCode';
import { Footer } from '../components/Footer';
import { assertionToJSON, passkeysSupported, requestOptionsFromJSON } from '../webauthn';

type Channel = 'email' | 'phone';
type Step =
  | { kind: 'choose' }
  | { kind: 'code'; channel: Channel; codeId: string; to: string; last2: string | null; viaUsername?: boolean }
  | { kind: 'password' }
  | { kind: 'username' }
  | { kind: 'device'; mode: 'other' | 'qr'; id?: string; poll?: string; code?: string; qrUrl?: string; status?: 'waiting' | 'declined' | 'expired' }
  | { kind: 'recover' }
  | { kind: 'language' }
  | { kind: 'help' }
  | { kind: 'legal' }
  | { kind: 'two-step'; ticket: string; app: boolean; keys: boolean; way: string }
  | { kind: 'finishing' };
type Notice = { tone: 'info' | 'warning' | 'error' | 'success'; text: string } | null;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OUTSIDE_KEYS: Record<string, WordKey> = { google: 'signIn.withGoogle', microsoft: 'signIn.withMicrosoft', apple: 'signIn.withApple' };
/** The sign-in column: comfortable on phones, never a stretched form on wide screens. */
export const SIGNIN_MAX = 440;
const POLL_MS = 2000;

export type SignedInData = {
  userId: string;
  sessionToken?: string;
  next?: string | null;
  shared?: boolean;
  isNew?: boolean;
  signupComplete?: boolean;
  /** The two-step check (2FA) comes first: no session yet, only a ticket for it. */
  twoStep?: { ticket: string; app: boolean; keys: boolean };
  /** This device passed the check: not asked again here for 30 days (never on a shared phone). */
  trust?: string | null;
};

export function SignIn() {
  const app = useApp();
  const { w, platform, session, snap, country } = app;
  const { colors } = useTheme();
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [notice, setNotice] = useState<Notice>(null);
  const [channel, setChannel] = useState<Channel>('email');
  const [value, setValue] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const [outside, setOutside] = useState<string[]>([]);
  // A shared phone (W4, storage.sharedPhone): a 12-hour session that ends with the browser, and nothing remembered.
  const [phone, setPhone] = useState<'own' | 'shared'>('own');
  const shared = phone === 'shared';
  const started = useRef(false);
  // Where the person arrived: an ID check for "Can't sign in?" returns to /recover.
  const arrivedAt = useRef(platform.location.path());
  const offline = snap.connection === 'offline';
  // A signed-in address opened while signed out comes back after sign-in (gates that return, L16).
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    const path = platform.location.path();
    if (!path.startsWith('/signin')) {
      if (path !== '/') returnTo.current = path;
      platform.location.replace('/signin' + (typeof window !== 'undefined' && platform.kind === 'web' ? window.location.search + window.location.hash : ''));
    }
  }, [platform]);

  // The note that this device passed the two-step check (2FA). Never sent from a shared phone.
  const trust = () => (shared ? undefined : (platform.prefs.get('yuh_trusted_device') ?? undefined));

  const reset = (next: Step = { kind: 'choose' }) => {
    setFieldError(undefined);
    setCode('');
    setStep(next);
  };

  async function finish(data: SignedInData, way: string) {
    if (data.twoStep) {
      setNotice(null);
      return reset({ kind: 'two-step', ...data.twoStep, way });
    }
    if (data.trust && !data.shared && !shared) platform.prefs.set('yuh_trusted_device', data.trust);
    if (!data.shared && !shared) app.rememberSignIn(way);
    const next = data.next ?? returnTo.current;
    // A new account continues with the sign-up steps; they open on their own once signed in.
    platform.location.replace(data.signupComplete === false ? '/welcome' : next && next.startsWith('/') && !next.startsWith('//') ? next : '/world');
    await session.signedIn(data);
  }

  const titles: Partial<Record<Step['kind'], WordKey>> = {
    code: 'code.title',
    'two-step': 'twoStep.title',
    password: 'password.signInTitle',
    username: 'signIn.withUsername',
    device: 'device.title',
    recover: 'recover.title',
    language: 'signIn.languageAndCountry',
    help: 'help.title',
    legal: 'legal.title',
  };
  useEffect(() => {
    const key = titles[step.kind];
    platform.setTitle(key ? `${w.t(key)} · Yuhshi` : w.t('signIn.title'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, step.kind, w]);

  // Arriving from a sign-in link (#token=…), an email confirmation (#confirm=…) or an outside sign-in (?outside=…).
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const hash = platform.location.takeHash();
    const result = platform.location.takeQuery('outside');
    if (result) {
      const key = `outside.${result}`;
      const known = key in en ? (key as WordKey) : 'outside.failed';
      setNotice({ tone: result === 'connected' || result === 'confirm-email' ? 'info' : 'warning', text: w.t(known) });
    }
    if (arrivedAt.current.startsWith('/recover')) return setStep({ kind: 'recover' });
    if (hash.twostep) return setStep({ kind: 'two-step', ticket: hash.twostep, app: hash.app === '1', keys: hash.keys === '1', way: 'outside' });
    const token = hash.token ?? hash.confirm;
    if (!token) return;
    setStep({ kind: 'finishing' });
    void (async () => {
      const path = hash.token ? '/v1/auth/email/finish' : '/v1/auth/outside/confirm';
      const res = await session.api.post<SignedInData>(path, { token, deviceName: platform.deviceName(), cookie: platform.kind === 'web', trust: trust() });
      if (res.ok) return finish(res.data, 'email');
      setStep({ kind: 'choose' });
      setNotice({ tone: 'warning', text: res.kind === 'offline' ? w.t('signIn.needsConnection') : w.t('signIn.linkExpired') });
    })();
    // Runs once on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Outside ways in are asked for only after the screen opens, and never load anything from the provider before a tap.
  useEffect(() => {
    if (platform.kind !== 'web' || offline) return;
    let live = true;
    void session.api.get<{ providers: Array<{ id: string }> }>(`/v1/auth/outside${country ? `?country=${country}` : ''}`).then((r) => {
      if (live && r.ok) setOutside(r.data.providers.map((p) => p.id));
    });
    return () => {
      live = false;
    };
  }, [platform.kind, offline, country, session.api]);

  // Approve on another device / QR: the new device asks every 2 seconds until approved, declined or expired.
  const deviceId = step.kind === 'device' ? step.id : undefined;
  useEffect(() => {
    if (step.kind !== 'device' || !step.id || !step.poll || step.status !== 'waiting') return;
    let live = true;
    const t = setInterval(async () => {
      const r = await session.api.post<SignedInData & { status?: string }>('/v1/auth/approve/poll', { id: step.id, poll: step.poll, deviceName: platform.deviceName(), cookie: platform.kind === 'web', shared });
      if (!live) return;
      if (r.ok && r.data.userId) {
        clearInterval(t);
        return void finish(r.data, step.mode === 'qr' ? 'qr' : 'other-device');
      }
      if (r.ok && (r.data.status === 'declined' || r.data.status === 'expired')) {
        clearInterval(t);
        setStep({ ...step, status: r.data.status });
      }
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, step.kind === 'device' ? step.status : null]);

  const failed = (res: { kind: string; code?: string; message: string | null }) => {
    if (res.kind === 'offline') return setNotice({ tone: 'warning', text: w.t('signIn.needsConnection') });
    if (res.code === 'rateLimited') return setNotice({ tone: 'warning', text: res.message ?? w.t('signIn.tooMany') });
    setNotice({ tone: 'error', text: res.message ?? w.t('common.somethingWrong') });
  };

  async function sendCode(again = false) {
    const v = value.trim();
    if (channel === 'email' && !EMAIL.test(v)) return setFieldError(w.t('signIn.emailInvalid'));
    if (channel === 'phone' && v.replace(/\D/g, '').length < 6) return setFieldError(w.t('signIn.phoneInvalid'));
    setFieldError(undefined);
    setBusy('code');
    const res = await session.api.post<{ codeId: string; last2: string | null }>('/v1/auth/code/start', { channel, to: v, shared, ...(country ? { country } : {}) });
    setBusy(null);
    if (res.ok) {
      setNotice(again ? { tone: 'success', text: w.t('code.sentAgain') } : null);
      setCode('');
      return setStep({ kind: 'code', channel, codeId: res.data.codeId, to: v, last2: res.data.last2 });
    }
    if (res.field === 'to') return setFieldError(res.message ?? w.t('signIn.phoneInvalid'));
    failed(res);
  }

  async function sendByUsername() {
    const v = identifier.trim();
    if (!v) return setFieldError(w.t('signIn.usernameMissing'));
    setFieldError(undefined);
    setBusy('username');
    const res = await session.api.post<{ codeId: string; channel: Channel }>('/v1/auth/username/start', { username: v, shared });
    setBusy(null);
    if (res.ok) return setStep({ kind: 'code', channel: res.data.channel, codeId: res.data.codeId, to: v, last2: null, viaUsername: true });
    failed(res);
  }

  async function finishCode() {
    if (step.kind !== 'code') return;
    if (code.replace(/\D/g, '').length !== 6) return setFieldError(w.t('code.sixDigits'));
    setFieldError(undefined);
    setBusy('finish');
    const res = await session.api.post<SignedInData>('/v1/auth/code/finish', { codeId: step.codeId, code, deviceName: platform.deviceName(), cookie: platform.kind === 'web', shared, trust: trust() });
    setBusy(null);
    if (res.ok) return finish(res.data, step.viaUsername ? 'username' : step.channel);
    // The app's own words, so the message is in the person's language (the API answers in English).
    if (res.field === 'code') return setFieldError(w.t('code.wrong'));
    failed(res);
  }

  async function signInWithPassword() {
    if (!identifier.trim() || !password) return setFieldError(w.t('password.bothNeeded'));
    setFieldError(undefined);
    setBusy('password');
    const res = await session.api.post<SignedInData>('/v1/auth/password', { identifier, password, deviceName: platform.deviceName(), cookie: platform.kind === 'web', shared, trust: trust() });
    setBusy(null);
    if (res.ok) return finish(res.data, 'password');
    setPassword('');
    if (res.kind === 'signed-out') return setFieldError(w.t('password.noMatch'));
    failed(res);
  }

  /** The two-step check (2FA): a code from the authenticator app, or a backup code. */
  async function finishTwoStep() {
    if (step.kind !== 'two-step') return;
    if (code.replace(/[\s-]/g, '').length < 6) return setFieldError(w.t('twoStep.codeMissing'));
    setFieldError(undefined);
    setBusy('two-step');
    const res = await session.api.post<SignedInData>('/v1/auth/two-step', { ticket: step.ticket, code, cookie: platform.kind === 'web' });
    setBusy(null);
    if (res.ok) return finish(res.data, step.way);
    if (res.field === 'code') return setFieldError(w.t('twoStep.wrong'));
    if (res.code === 'invalid') {
      reset();
      return setNotice({ tone: 'warning', text: w.t('twoStep.expired') });
    }
    failed(res);
  }

  async function twoStepKey() {
    if (step.kind !== 'two-step') return;
    setBusy('security-key');
    setNotice(null);
    try {
      const o = await session.api.post<{ challengeId: string; options: Parameters<typeof requestOptionsFromJSON>[0] }>('/v1/auth/two-step/key/options', { ticket: step.ticket });
      if (!o.ok) return failed(o);
      const cred = (await navigator.credentials.get({ publicKey: requestOptionsFromJSON(o.data.options) })) as PublicKeyCredential | null;
      if (!cred) throw new Error('cancelled');
      const res = await session.api.post<SignedInData>('/v1/auth/two-step/key/finish', { ticket: step.ticket, challengeId: o.data.challengeId, response: assertionToJSON(cred), cookie: platform.kind === 'web' });
      if (res.ok) return finish(res.data, step.way);
      failed(res);
    } catch {
      setNotice({ tone: 'warning', text: w.t('twoStep.keyCancelled') });
    } finally {
      setBusy(null);
    }
  }

  async function startDevice(mode: 'other' | 'qr') {
    if (mode === 'other' && !identifier.trim()) return setFieldError(w.t('device.whoMissing'));
    setFieldError(undefined);
    setBusy('device');
    const res = await session.api.post<{ id: string; poll: string; code: string; qrUrl: string }>('/v1/auth/approve/start', { ...(mode === 'other' ? { identifier } : {}), deviceName: platform.deviceName() });
    setBusy(null);
    if (res.ok) return setStep({ kind: 'device', mode, id: res.data.id, poll: res.data.poll, code: res.data.code, qrUrl: res.data.qrUrl, status: 'waiting' });
    failed(res);
  }

  async function passkey() {
    setBusy('passkey');
    setNotice(null);
    try {
      const opts = await session.api.post<{ challengeId: string; options: Parameters<typeof requestOptionsFromJSON>[0] }>('/v1/auth/passkey/options');
      if (!opts.ok) throw new Error(opts.kind);
      const cred = (await navigator.credentials.get({ publicKey: requestOptionsFromJSON(opts.data.options) })) as PublicKeyCredential | null;
      if (!cred) throw new Error('cancelled');
      const res = await session.api.post<SignedInData>('/v1/auth/passkey/finish', { challengeId: opts.data.challengeId, response: assertionToJSON(cred), deviceName: platform.deviceName(), cookie: true, shared });
      if (!res.ok) throw new Error('failed');
      await finish(res.data, 'passkey');
    } catch (e) {
      const m = e instanceof Error ? e.message : '';
      setNotice({ tone: 'warning', text: m === 'offline' ? w.t('signIn.needsConnection') : m === 'failed' ? w.t('signIn.passkeyFailed') : w.t('signIn.passkeyCancelled') });
    } finally {
      setBusy(null);
    }
  }

  async function outsideStart(p: string) {
    setBusy(p);
    const res = await session.api.post<{ url: string }>(`/v1/auth/outside/${p}/start`, { deviceName: platform.deviceName(), shared, trust: trust(), ...(country ? { country } : {}) });
    if (res.ok) {
      if (!shared) app.rememberSignIn(p);
      return platform.location.open(res.data.url);
    }
    setBusy(null);
    setNotice({ tone: 'warning', text: res.kind === 'offline' ? w.t('signIn.needsConnection') : w.t('outside.not-available') });
  }

  if (step.kind === 'finishing') {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background.main, justifyContent: 'center' }}>
        <Waiting label={w.t('signIn.finishing')} longerLabel={w.t('common.takingLonger')} />
      </View>
    );
  }

  const back = { label: w.t('common.backTo', { screen: w.t('signIn.title') }), onPress: () => reset() };
  /** A step on its own page, with Back to the sign-in page. */
  const stepPage = (title: string, testID: string, body: ReactNode) => (
    <View style={{ flex: 1 }}>
      <TopBar title={title} back={back} />
      <Page testID={testID}>
        <Padded>
          <View style={{ width: '100%', maxWidth: SIGNIN_MAX, alignSelf: 'center', gap: space.lg }}>
            {offline ? <Banner tone="info" icon="offline" message={w.t('signIn.needsConnection')} /> : null}
            {notice ? <Banner tone={notice.tone} icon={notice.tone === 'success' ? 'check' : 'safety'} message={notice.text} testID="signin-notice" /> : null}
            {body}
          </View>
        </Padded>
      </Page>
    </View>
  );

  // Crisis help needs no account: it is one tap from the sign-in page and works offline.
  if (step.kind === 'help') {
    return (
      <View style={{ flex: 1 }}>
        <TopBar title={w.t('help.title')} back={back} />
        <Page testID="signin-help">
          <GetHelpContent onChooseCountry={() => setStep({ kind: 'language' })} />
        </Page>
      </View>
    );
  }
  // Rights holders may not have an account: notices are open from the sign-in page (G6).
  if (step.kind === 'legal') {
    return (
      <View style={{ flex: 1 }}>
        <TopBar title={w.t('legal.title')} back={back} />
        <Page testID="signin-legal">
          <Padded>
            <LegalNoticeForm />
          </Padded>
        </Page>
      </View>
    );
  }
  if (step.kind === 'language') {
    return (
      <View style={{ flex: 1 }}>
        <TopBar title={w.t('signIn.languageAndCountry')} back={back} />
        <Page testID="signin-language">
          <LanguageCountry />
        </Page>
      </View>
    );
  }
  if (step.kind === 'recover') {
    return (
      <View style={{ flex: 1 }}>
        <TopBar title={w.t('recover.title')} back={back} />
        <Recover shared={shared} onSignedIn={(d) => void finish(d, 'recovery')} onOtherDevice={() => reset({ kind: 'device', mode: 'other' })} />
      </View>
    );
  }

  if (step.kind === 'two-step') {
    const keyHere = step.keys && platform.kind === 'web' && passkeysSupported();
    const keyButton = (
      <Button fullWidth icon="lock" variant={step.app ? 'secondary' : 'primary'} label={w.t('twoStep.useKey')} loading={busy === 'security-key'} disabled={offline} onPress={() => void twoStepKey()} testID="two-step-key" />
    );
    return stepPage(
      w.t('twoStep.title'),
      'signin-two-step',
      <>
        <Text variant="body.primary">{w.t(step.app ? 'twoStep.bodyApp' : 'twoStep.bodyKey')}</Text>
        {/* With only a key, the key leads and a backup code is the fallback; with the app, the code leads. */}
        {keyHere && !step.app ? keyButton : null}
        <TextField
          label={w.t(step.app ? 'twoStep.codeLabel' : 'twoStep.backupLabel')}
          hint={w.t(step.app ? 'twoStep.codeHint' : 'twoStep.backupHint')}
          error={fieldError}
          value={code}
          onChangeText={setCode}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          maxLength={24}
          onSubmitEditing={() => void finishTwoStep()}
          testID="two-step-code"
        />
        <Button fullWidth variant={step.app || !keyHere ? 'primary' : 'secondary'} label={w.t('code.continue')} loading={busy === 'two-step'} disabled={offline} onPress={() => void finishTwoStep()} testID="two-step-continue" />
        {keyHere && step.app ? keyButton : null}
        {shared ? null : <Text variant="body.secondary" tone="secondary">{w.t('twoStep.trustNote')}</Text>}
        <Button fullWidth variant="ghost" label={w.t('recover.cantSignIn')} onPress={() => reset({ kind: 'recover' })} testID="two-step-recover" />
      </>,
    );
  }

  if (step.kind === 'code') {
    const where = step.viaUsername ? w.t('code.sentToAccount') : step.channel === 'email' ? w.t('code.sentToEmail', { email: step.to }) : w.t('code.sentToPhone', { last2: step.last2 ?? '' });
    return stepPage(
      w.t('code.title'),
      'signin-code',
      <>
        <Text variant="body.primary">{where}</Text>
        <TextField
          label={w.t('code.label')}
          hint={step.channel === 'email' ? w.t('code.hintEmail') : w.t('code.hintPhone')}
          error={fieldError}
          value={code}
          onChangeText={setCode}
          inputMode="numeric"
          keyboardType="number-pad"
          autoComplete="one-time-code"
          maxLength={7}
          onSubmitEditing={() => void finishCode()}
          testID="code"
        />
        <Button fullWidth label={w.t('code.continue')} loading={busy === 'finish'} disabled={offline} onPress={() => void finishCode()} testID="code-continue" />
        {!step.viaUsername ? <Button fullWidth variant="secondary" label={w.t('code.sendAgain')} loading={busy === 'code'} disabled={offline} onPress={() => void sendCode(true)} testID="code-again" /> : null}
        <Button fullWidth variant="ghost" label={step.channel === 'email' ? w.t('signIn.differentEmail') : w.t('signIn.differentPhone')} onPress={() => reset()} />
      </>,
    );
  }

  if (step.kind === 'password') {
    return stepPage(
      w.t('password.signInTitle'),
      'signin-password',
      <>
        <AccountField label={w.t('password.who')} hint={w.t('password.whoHint')} value={identifier} onChangeText={setIdentifier} testID="password-who" />
        <TextField label={w.t('password.label')} error={fieldError} value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" onSubmitEditing={() => void signInWithPassword()} testID="password" />
        <Button fullWidth label={w.t('password.signIn')} loading={busy === 'password'} disabled={offline} onPress={() => void signInWithPassword()} testID="password-continue" />
        <Button fullWidth variant="ghost" label={w.t('recover.cantSignIn')} onPress={() => reset({ kind: 'recover' })} testID="cant-sign-in" />
      </>,
    );
  }

  if (step.kind === 'username') {
    return stepPage(
      w.t('signIn.withUsername'),
      'signin-username',
      <>
        <HandleField label={w.t('signIn.username')} hint={w.t('signIn.usernameHint')} status={fieldError ? { state: 'problem', message: fieldError } : { state: 'idle' }} value={identifier} onChangeText={setIdentifier} onSubmitEditing={() => void sendByUsername()} testID="username" />
        <Button fullWidth label={w.t('signIn.withUsername')} onPress={() => void sendByUsername()} loading={busy === 'username'} disabled={offline} testID="continue-username" />
      </>,
    );
  }

  if (step.kind === 'device') {
    if (!step.id) {
      // Approve on another device: who is signing in, so the request reaches their devices.
      return stepPage(
        w.t('device.title'),
        'signin-device',
        <>
          <Text variant="body.primary">{w.t('device.intro')}</Text>
          <AccountField label={w.t('password.who')} hint={w.t('device.whoHint')} error={fieldError} value={identifier} onChangeText={setIdentifier} onSubmitEditing={() => void startDevice('other')} testID="device-who" />
          <Button fullWidth label={w.t('device.ask')} loading={busy === 'device'} disabled={offline} onPress={() => void startDevice('other')} testID="device-ask" />
        </>,
      );
    }
    const ended = step.status === 'declined' || step.status === 'expired';
    return stepPage(
      step.mode === 'qr' ? w.t('qr.title') : w.t('device.title'),
      'signin-device-wait',
      <>
        <Text variant="body.primary">{step.mode === 'qr' ? w.t('qr.howTo') : w.t('device.howTo')}</Text>
        {step.mode === 'qr' && step.qrUrl && !ended ? <QrCode value={step.qrUrl} label={w.t('qr.label')} /> : null}
        {!ended ? (
          <View style={{ gap: space.xs, alignItems: 'center' }} accessibilityLabel={w.t('device.codeLabel', { code: (step.code ?? '').split('').join(' ') })}>
            <Text variant="label.control" tone="secondary">{w.t('device.codeIs')}</Text>
            <Text variant="display.hero" testID="device-code">{`${step.code?.slice(0, 3)} ${step.code?.slice(3)}`}</Text>
          </View>
        ) : null}
        {ended ? (
          <Banner tone="warning" icon="safety" message={step.status === 'declined' ? w.t('device.declined') : w.t('device.expired')} />
        ) : (
          <Waiting label={w.t('device.waiting')} longerLabel={w.t('device.waitingLonger')} />
        )}
        {ended ? <Button fullWidth label={w.t('device.again')} onPress={() => void startDevice(step.mode)} loading={busy === 'device'} /> : null}
      </>,
    );
  }

  const showPasskey = platform.kind === 'web' && passkeysSupported();
  const last = (id: string) => (app.lastSignIn === id || (id === 'email' && app.lastSignIn === 'email-link') ? <Text variant="meta.timestamp" tone="secondary" align="center">{w.t('signIn.lastUsed')}</Text> : null);
  const dial = (() => {
    try {
      return country ? `+${getCountryCallingCode(country.toUpperCase() as never)}` : null;
    } catch {
      return null;
    }
  })();

  return (
    <Page testID="signin">
      <Padded>
        <View style={{ width: '100%', maxWidth: SIGNIN_MAX, alignSelf: 'center', gap: space.md }}>
          <View style={{ gap: space.xs, paddingTop: space.xl, paddingBottom: space.lg }}>
            <View style={{ paddingBottom: space.lg }}>
              <Logo surface="splash" height={space.xxxl} />
            </View>
            <Text variant="heading.screen" accessibilityRole="header">{w.t('signIn.title')}</Text>
            <Text variant="body.primary" tone="secondary">{w.t('app.tagline')}</Text>
          </View>
          {offline ? <Banner tone="info" icon="offline" message={w.t('signIn.needsConnection')} testID="signin-offline" /> : null}
          {notice ? <Banner tone={notice.tone} icon={notice.tone === 'success' ? 'check' : 'safety'} message={notice.text} testID="signin-notice" /> : null}
          <View style={{ gap: control.groupGap }}>
            <Text variant={control.label} aria-hidden>{w.t('signIn.phoneQuestion')}</Text>
            <Choice
              label={w.t('signIn.phoneQuestion')}
              flush
              value={phone}
              onChange={setPhone}
              testID="signin-phone"
              options={[
                { value: 'own', label: w.t('signIn.phoneOwn'), hint: w.t('signIn.phoneOwnHint') },
                { value: 'shared', label: w.t('signIn.phoneShared'), hint: w.t('signIn.phoneSharedHint') },
              ]}
            />
          </View>

          {/* Email or phone number, each with a 6-digit code (owner, 2026-12-03). */}
          <View style={{ gap: control.groupGap }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }} accessibilityRole="radiogroup" accessibilityLabel={w.t('signIn.startWith')}>
              <Button size="sm" variant={channel === 'email' ? 'primary' : 'secondary'} icon={channel === 'email' ? 'check' : undefined} selected={channel === 'email'} label={w.t('signIn.email')} onPress={() => { setChannel('email'); setValue(''); setFieldError(undefined); }} testID="channel-email" />
              <Button size="sm" variant={channel === 'phone' ? 'primary' : 'secondary'} icon={channel === 'phone' ? 'check' : undefined} selected={channel === 'phone'} label={w.t('signIn.phoneNumber')} onPress={() => { setChannel('phone'); setValue(dial ? `${dial} ` : ''); setFieldError(undefined); }} testID="channel-phone" />
            </View>
            {channel === 'email' ? (
              <TextField label={w.t('signIn.email')} hint={w.t('signIn.emailHint')} error={fieldError} value={value} onChangeText={setValue} keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} inputMode="email" onSubmitEditing={() => void sendCode()} testID="email" />
            ) : (
              <TextField label={w.t('signIn.phoneNumber')} hint={dial ? w.t('signIn.phoneHintDial', { dial }) : w.t('signIn.phoneHint')} error={fieldError} value={value} onChangeText={setValue} keyboardType="phone-pad" autoComplete="tel" inputMode="tel" onSubmitEditing={() => void sendCode()} testID="phone" />
            )}
            <View style={{ gap: space.xs }}>
              <Button fullWidth label={channel === 'email' ? w.t('signIn.withEmail') : w.t('signIn.withPhone')} onPress={() => void sendCode()} loading={busy === 'code'} disabled={offline || (busy !== null && busy !== 'code')} testID={channel === 'email' ? 'continue-email' : 'continue-phone'} />
              {last(channel)}
            </View>
          </View>

          {showPasskey ? (
            <View style={{ gap: space.xs }}>
              <Button fullWidth label={w.t('signIn.withPasskey')} variant="secondary" icon="lock" loading={busy === 'passkey'} disabled={offline} onPress={() => void passkey()} testID="continue-passkey" />
              {last('passkey')}
            </View>
          ) : null}
          <Button fullWidth variant="secondary" label={w.t('device.title')} disabled={offline} onPress={() => reset({ kind: 'device', mode: 'other' })} testID="continue-other-device" />
          {platform.kind === 'web' ? <Button fullWidth variant="secondary" label={w.t('qr.title')} loading={busy === 'device'} disabled={offline} onPress={() => void startDevice('qr')} testID="continue-qr" /> : null}
          <Button fullWidth variant="ghost" label={w.t('signIn.withPassword')} onPress={() => reset({ kind: 'password' })} testID="continue-password" />
          <Button fullWidth variant="ghost" label={w.t('signIn.useUsername')} onPress={() => reset({ kind: 'username' })} testID="continue-username-start" />

          {outside.length ? (
            <>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }} accessibilityRole="none">
                <View style={{ flex: 1, height: borderWidth.hairline, backgroundColor: colors.border.default }} />
                <Text variant="body.secondary" tone="secondary">{w.t('signIn.or')}</Text>
                <View style={{ flex: 1, height: borderWidth.hairline, backgroundColor: colors.border.default }} />
              </View>
              {(['google', 'microsoft', 'apple'] as const)
                .filter((p) => outside.includes(p))
                .map((p) => (
                  <View key={p} style={{ gap: space.xs }}>
                    <Button fullWidth label={w.t(OUTSIDE_KEYS[p]!)} variant="secondary" loading={busy === p} disabled={offline} onPress={() => void outsideStart(p)} testID={`continue-${p}`} />
                    {last(p)}
                  </View>
                ))}
            </>
          ) : null}

          <Button fullWidth variant="ghost" label={w.t('recover.cantSignIn')} onPress={() => reset({ kind: 'recover' })} testID="cant-sign-in" />
          <Text variant="body.secondary" tone="secondary">{w.t('signIn.adults')}</Text>
        </View>
      </Padded>
      <View style={{ width: '100%', maxWidth: SIGNIN_MAX + space.lg * 2, alignSelf: 'center', borderTopWidth: borderWidth.hairline, borderTopColor: colors.border.subtle, marginTop: space.md }}>
        <Row
          icon="translate"
          title={w.t('signIn.languageAndCountry')}
          detail={[languageLabel(app.lang), country ? w.country(country) : null].filter(Boolean).join(' · ')}
          onPress={() => setStep({ kind: 'language' })}
          testID="signin-language-row"
        />
        <Row icon="safety" title={w.t('help.needHelp')} detail={w.t('help.forYouOrSomeone')} onPress={() => setStep({ kind: 'help' })} testID="signin-help-row" />
        <Row icon="report" title={w.t('signIn.legalRow')} detail={w.t('signIn.legalRowHint')} onPress={() => setStep({ kind: 'legal' })} testID="signin-legal-row" />
      </View>
      <Footer />
    </Page>
  );
}
