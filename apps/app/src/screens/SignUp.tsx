/**
 * The sign-up steps after the first code (Sign-Up and Sign-In Framework, steps 1 and 5 to 13): language and country,
 * birth date (checked, never stored), real name, username, display name, "Keep your account safe" (the other contact,
 * or Do later), a passkey or a password, the recovery code and backup codes, then agree and create. Each step saves
 * as it goes, so closing the app never loses what was done.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { checkDisplayName, checkRealName, checkUsername } from '@yuhshi/contracts';
import type { WordKey } from '@yuhshi/i18n';
import { space } from '@yuhshi/tokens';
import { Banner, Button, Check, HandleField, Logo, Text, TextField, type HandleStatus } from '@yuhshi/ui';
import { useApp } from '../context';
import { Padded, Page, TopBar } from '../components/Chrome';
import { LanguageCountry } from './LanguageCountry';
import { attestationToJSON, creationOptionsFromJSON, passkeysSupported } from '../webauthn';

const STEPS = ['language', 'birth', 'realName', 'username', 'displayName', 'safe', 'way', 'codes', 'agree'] as const;
type StepId = (typeof STEPS)[number];
const MAX = 440;

export function SignUp() {
  const { w, session, snap, platform } = useApp();
  const offline = snap.connection === 'offline';
  const [at, setAt] = useState(0);
  const step: StepId = STEPS[at]!;
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [realName, setRealName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [handle, setHandle] = useState<HandleStatus>({ state: 'idle' });
  const asked = useRef(0);
  const [hasEmail, setHasEmail] = useState(true);
  const [contact, setContact] = useState('');
  const [contactCode, setContactCode] = useState<{ id: string; value: string } | null>(null);
  const [contactDone, setContactDone] = useState(false);
  const [password, setPassword] = useState('');
  const [wayDone, setWayDone] = useState(false);
  const [codes, setCodes] = useState<{ recoveryCode: string; backupCodes: string[] } | null>(null);
  const [saved, setSaved] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [under18, setUnder18] = useState(false);

  useEffect(() => {
    platform.setTitle(`${w.t('signUp.title')} · Yuhshi`);
    void session.api.get<{ email: unknown; phone: unknown }>('/v1/me/security').then((r) => {
      if (r.ok) setHasEmail(Boolean(r.data.email));
    });
  }, [platform, session, w]);

  // The username is checked as it is typed, with the same rules as the server.
  useEffect(() => {
    if (step !== 'username') return;
    if (!username) return setHandle({ state: 'idle' });
    const local = checkUsername(username);
    if (!local.ok) return setHandle({ state: 'problem', message: w.t(`handle.reason.${local.reason}` as WordKey) });
    setHandle({ state: 'checking', message: w.t('username.checking') });
    const n = ++asked.current;
    const t = setTimeout(async () => {
      const r = await session.api.get<{ free: boolean; reason?: string; suggestions?: string[]; username?: string }>(`/v1/usernames/check?name=${encodeURIComponent(username)}`);
      if (n !== asked.current || !r.ok) return;
      if (r.data.free) return setHandle({ state: 'free', message: w.t('username.free', { username: r.data.username ?? username }) });
      setHandle({ state: 'problem', message: w.t(`handle.reason.${r.data.reason ?? 'notAllowed'}` as WordKey), suggestions: r.data.suggestions ?? [] });
    }, 400);
    return () => clearTimeout(t);
  }, [username, step, session, w]);

  // The recovery code and backup codes are made when that step opens, and shown this once.
  useEffect(() => {
    if (step !== 'codes' || codes) return;
    void session.api.post<{ recoveryCode: string; backupCodes: string[] }>('/v1/me/recovery-codes').then((r) => {
      if (r.ok) setCodes({ recoveryCode: r.data.recoveryCode, backupCodes: r.data.backupCodes });
      else setError(r.kind === 'offline' ? w.t('signIn.needsConnection') : (r.message ?? w.t('common.somethingWrong')));
    });
  }, [step, codes, session, w]);

  const next = () => {
    setError(undefined);
    setAt((n) => Math.min(n + 1, STEPS.length - 1));
  };
  const failed = (r: { kind: string; message: string | null }) => setError(r.kind === 'offline' ? w.t('signIn.needsConnection') : (r.message ?? w.t('common.somethingWrong')));

  async function birth() {
    const d = Number(day);
    const m = Number(month);
    const y = Number(year);
    if (!d || !m || !y || d > 31 || m > 12 || y < 1900) return setError(w.t('signUp.birthInvalid'));
    setBusy(true);
    const r = await session.api.post<{ adult: boolean }>('/v1/me/signup/birth-date', { date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` });
    setBusy(false);
    if (r.ok) return next();
    if (r.status === 403) return setUnder18(true);
    failed(r);
  }

  async function saveNames(after: () => void) {
    setBusy(true);
    const r = await session.api.post('/v1/me/names', { realName, displayName: displayName || realName.split(/\s+/)[0] });
    setBusy(false);
    if (r.ok) return after();
    failed(r);
  }

  async function sendContactCode() {
    setBusy(true);
    const r = await session.api.post<{ codeId: string }>('/v1/me/contacts/start', { channel: hasEmail ? 'phone' : 'email', to: contact });
    setBusy(false);
    if (r.ok) return setContactCode({ id: r.data.codeId, value: '' });
    failed(r);
  }
  async function confirmContact() {
    if (!contactCode) return;
    setBusy(true);
    const r = await session.api.post('/v1/me/contacts/finish', { codeId: contactCode.id, code: contactCode.value });
    setBusy(false);
    if (r.ok) {
      setContactDone(true);
      return next();
    }
    failed(r);
  }
  async function doLater() {
    await session.api.post('/v1/me/contacts/later');
    next();
  }

  async function addPasskey() {
    setBusy(true);
    setError(undefined);
    try {
      const o = await session.api.post<{ challengeId: string; options: Parameters<typeof creationOptionsFromJSON>[0] }>('/v1/passkeys/register/options');
      if (!o.ok) return failed(o);
      const cred = (await navigator.credentials.create({ publicKey: creationOptionsFromJSON(o.data.options) })) as PublicKeyCredential | null;
      if (!cred) return;
      const r = await session.api.post('/v1/passkeys/register/verify', { challengeId: o.data.challengeId, response: attestationToJSON(cred), name: platform.deviceName() });
      if (!r.ok) return failed(r);
      setWayDone(true);
      next();
    } catch {
      setError(w.t('signIn.passkeyCancelled'));
    } finally {
      setBusy(false);
    }
  }
  async function savePassword() {
    setBusy(true);
    const r = await session.api.put('/v1/me/password', { password });
    setBusy(false);
    if (r.ok) {
      setWayDone(true);
      setPassword('');
      return next();
    }
    failed(r);
  }

  async function create() {
    setBusy(true);
    const r = await session.api.post('/v1/me/signup/finish', { agreed: true });
    setBusy(false);
    if (r.ok) {
      // The address changes first: the tabs open on the address they find, and /welcome is not one of theirs.
      platform.location.replace('/world');
      await session.refreshMe();
      return;
    }
    failed(r);
  }

  if (under18) {
    return (
      <Page testID="signup-under18">
        <Padded>
          <View style={{ width: '100%', maxWidth: MAX, alignSelf: 'center', gap: space.lg, paddingTop: space.xl }}>
            <Text variant="heading.screen" accessibilityRole="header">{w.t('signUp.adultsTitle')}</Text>
            <Text variant="body.primary">{w.t('signUp.adultsBody')}</Text>
            <Button label={w.t('common.close')} onPress={() => void session.ended()} />
          </View>
        </Padded>
      </Page>
    );
  }

  const titles: Record<StepId, WordKey> = {
    language: 'signIn.languageAndCountry',
    birth: 'signUp.birthTitle',
    realName: 'names.realName',
    username: 'username.label',
    displayName: 'names.displayName',
    safe: 'safe.title',
    way: 'signUp.wayTitle',
    codes: 'codes.title',
    agree: 'signUp.agreeTitle',
  };
  const frame = (body: ReactNode) => (
    <View style={{ flex: 1 }}>
      <TopBar title={w.t('signUp.title')} back={at > 0 ? { label: w.t('common.back'), onPress: () => { setError(undefined); setAt(at - 1); } } : undefined} />
      <Page testID={`signup-${step}`}>
        <Padded>
          <View style={{ width: '100%', maxWidth: MAX, alignSelf: 'center', gap: space.lg }}>
            {at === 0 ? <Logo surface="splash" height={space.xxl} /> : null}
            <Text variant="meta.footnote" tone="secondary">{w.t('signUp.stepOf', { n: String(at + 1), total: String(STEPS.length) })}</Text>
            <Text variant="heading.screen" accessibilityRole="header">{w.t(titles[step])}</Text>
            {offline ? <Banner tone="info" icon="offline" message={w.t('signIn.needsConnection')} /> : null}
            {error ? <Banner tone="warning" icon="failed" message={error} testID="signup-error" /> : null}
            {body}
          </View>
        </Padded>
      </Page>
    </View>
  );
  const go = (label: WordKey, onPress: () => void, disabled = false, testID = 'signup-next') => <Button fullWidth label={w.t(label)} loading={busy} disabled={offline || disabled} onPress={onPress} testID={testID} />;

  switch (step) {
    case 'language':
      return frame(
        <>
          <Text variant="body.secondary" tone="secondary">{w.t('signUp.languageIntro')}</Text>
          <LanguageCountry />
          {go('common.continue', next)}
        </>,
      );
    case 'birth':
      return frame(
        <>
          <Text variant="body.secondary" tone="secondary">{w.t('signUp.birthIntro')}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
            <View style={{ flexGrow: 1, flexBasis: 72 }}>
              <TextField label={w.t('signUp.day')} value={day} onChangeText={setDay} inputMode="numeric" keyboardType="number-pad" autoComplete="birthdate-day" maxLength={2} testID="birth-day" />
            </View>
            <View style={{ flexGrow: 1, flexBasis: 72 }}>
              <TextField label={w.t('signUp.month')} value={month} onChangeText={setMonth} inputMode="numeric" keyboardType="number-pad" autoComplete="birthdate-month" maxLength={2} testID="birth-month" />
            </View>
            <View style={{ flexGrow: 2, flexBasis: 96 }}>
              <TextField label={w.t('signUp.year')} value={year} onChangeText={setYear} inputMode="numeric" keyboardType="number-pad" autoComplete="birthdate-year" maxLength={4} onSubmitEditing={() => void birth()} testID="birth-year" />
            </View>
          </View>
          {go('common.continue', () => void birth())}
        </>,
      );
    case 'realName':
      return frame(
        <>
          <TextField label={w.t('names.realName')} hint={w.t('names.realNameHint')} value={realName} onChangeText={setRealName} autoComplete="name" testID="real-name" />
          {go('common.continue', () => {
            const c = checkRealName(realName);
            return c.ok ? next() : setError(w.t(`names.reason.${c.reason}` as WordKey));
          })}
        </>,
      );
    case 'username':
      return frame(
        <>
          <HandleField label={w.t('username.label')} hint={w.t('username.hint')} value={username} onChangeText={setUsername} status={handle} suggestionsLabel={w.t('username.suggestions')} testID="signup-username" />
          {go(
            'common.continue',
            () =>
              void (async () => {
                setBusy(true);
                const r = await session.api.post('/v1/usernames', { username });
                setBusy(false);
                if (r.ok) return next();
                failed(r);
              })(),
            handle.state !== 'free',
          )}
        </>,
      );
    case 'displayName':
      return frame(
        <>
          <TextField label={w.t('names.displayName')} hint={w.t('names.displayNameHint')} value={displayName} onChangeText={setDisplayName} autoComplete="nickname" testID="display-name" />
          {go('common.continue', () => {
            const c = checkDisplayName(displayName);
            return c.ok ? void saveNames(next) : setError(w.t(`names.reason.${c.reason}` as WordKey));
          })}
        </>,
      );
    case 'safe':
      return frame(
        <>
          <Text variant="body.primary">{hasEmail ? w.t('safe.addPhone') : w.t('safe.addEmail')}</Text>
          {contactDone ? <Banner tone="success" icon="check" message={w.t('safe.added')} /> : null}
          {!contactCode ? (
            <>
              {hasEmail ? (
                <TextField label={w.t('signIn.phoneNumber')} hint={w.t('signIn.phoneHint')} value={contact} onChangeText={setContact} inputMode="tel" keyboardType="phone-pad" autoComplete="tel" testID="safe-contact" />
              ) : (
                <TextField label={w.t('signIn.email')} hint={w.t('safe.emailHint')} value={contact} onChangeText={setContact} inputMode="email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" testID="safe-contact" />
              )}
              {go('safe.sendCode', () => void sendContactCode(), !contact.trim(), 'safe-send')}
            </>
          ) : (
            <>
              <TextField label={w.t('code.label')} hint={w.t('code.hintGeneric')} value={contactCode.value} onChangeText={(v) => setContactCode({ ...contactCode, value: v })} inputMode="numeric" autoComplete="one-time-code" onSubmitEditing={() => void confirmContact()} testID="safe-code" />
              {go('code.continue', () => void confirmContact(), false, 'safe-confirm')}
            </>
          )}
          <Button fullWidth variant="ghost" label={w.t('safe.later')} onPress={() => void doLater()} testID="safe-later" />
          <Text variant="body.secondary" tone="secondary">{w.t('safe.laterHint')}</Text>
        </>,
      );
    case 'way':
      return frame(
        <>
          <Text variant="body.secondary" tone="secondary">{w.t('signUp.wayIntro')}</Text>
          {wayDone ? <Banner tone="success" icon="check" message={w.t('signUp.wayDone')} /> : null}
          {platform.kind === 'web' && passkeysSupported() ? <Button fullWidth variant="secondary" icon="lock" label={w.t('signUp.createPasskey')} loading={busy} onPress={() => void addPasskey()} testID="signup-passkey" /> : null}
          <TextField label={w.t('password.new')} hint={w.t('password.rules')} value={password} onChangeText={setPassword} secureTextEntry autoComplete="new-password" onSubmitEditing={() => void savePassword()} testID="signup-password" />
          {go('password.save', () => void savePassword(), password.length === 0, 'signup-password-save')}
          {wayDone ? go('common.continue', next) : null}
        </>,
      );
    case 'codes':
      return frame(
        <>
          <Text variant="body.primary">{w.t('codes.intro')}</Text>
          {codes ? (
            <View style={{ gap: space.md }} testID="signup-codes">
              <Text variant="label.control">{w.t('codes.recovery')}</Text>
              <Text variant="data.value" selectable>{codes.recoveryCode}</Text>
              <Text variant="label.control">{w.t('codes.backup')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                {codes.backupCodes.map((c) => (
                  <Text key={c} variant="data.value" selectable style={{ minWidth: 120 }}>
                    {c}
                  </Text>
                ))}
              </View>
              {platform.kind === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? (
                <Button
                  variant="secondary"
                  label={w.t('codes.copy')}
                  onPress={() => void navigator.clipboard.writeText([`Yuhshi recovery code: ${codes.recoveryCode}`, 'Backup codes:', ...codes.backupCodes].join('\n')).catch(() => undefined)}
                  testID="codes-copy"
                />
              ) : null}
            </View>
          ) : null}
          <Check label={w.t('codes.saved')} checked={saved} onChange={setSaved} testID="codes-saved" />
          {go('common.continue', next, !codes || !saved)}
        </>,
      );
    case 'agree':
      return frame(
        <>
          <Text variant="body.primary">{w.t('signUp.agreeIntro')}</Text>
          <Check label={w.t('signUp.agree')} checked={agreed} onChange={setAgreed} testID="signup-agree" />
          {go('signUp.create', () => void create(), !agreed, 'signup-create')}
        </>,
      );
  }
}
