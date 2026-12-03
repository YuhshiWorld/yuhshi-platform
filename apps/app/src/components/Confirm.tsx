/**
 * "Confirm it's you" (Sign-Up and Sign-In Framework; owner, 2026-12-03): before a critical change, the person proves
 * it is them with one of three choices, always all shown: a passkey, their password, or the two-step check (2FA). A
 * choice not set up yet says so, with "Set up in Security", instead of disappearing. A code by email or text is offered
 * only while none of the three is set up (decision (a)). Any screen calls `withConfirm(action)`: when Yuhshi answers
 * "confirmNeeded", this sheet opens, and the action runs again once confirmed. Never used for Report, Block, Leave,
 * Quick hide or Get help now.
 */
import { useEffect, useState } from 'react';
import { Modal, ScrollView, View } from 'react-native';
import { cinema, parts, space } from '@yuhshi/tokens';
import { Banner, Button, Choice, Text, TextField, useTheme, useSpacing } from '@yuhshi/ui';
import type { ApiResult } from '../api';
import { useApp } from '../context';
import { assertionToJSON, passkeysSupported, requestOptionsFromJSON } from '../webauthn';

type Ask = { resolve: (ok: boolean) => void };
type Way = 'passkey' | 'password' | 'two-step';
type Picked = Way | null;
/** The same comfortable column as the sign-in page. */
const SHEET_MAX = 440;
let listener: ((ask: Ask) => void) | null = null;
let setUp: (() => void) | null = null;

/** Opens the sheet and resolves true once the person has confirmed, false if they close it. */
export function askConfirm(): Promise<boolean> {
  return new Promise((resolve) => (listener ? listener({ resolve }) : resolve(false)));
}

/** Where "Set up in Security" goes: the shell opens Settings › Security. */
export function onConfirmSetUp(open: (() => void) | null) {
  setUp = open;
}

/** Runs an action; if Yuhshi asks for "Confirm it's you", asks the person, then runs it once more. */
export async function withConfirm<T>(run: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  const first = await run();
  if (first.ok || first.code !== 'confirmNeeded') return first;
  return (await askConfirm()) ? run() : first;
}

export interface ConfirmWays {
  password: boolean;
  passkeys: number;
  twoStep: { app: boolean; keys: number };
  email: boolean;
  phone: { last2: string | null } | null;
}

interface SecurityAnswer {
  password: { set: boolean };
  passkeys: number;
  twoStep?: { app: boolean; keys: number };
  email: unknown;
  phone: { last2: string | null } | null;
}

/** The first choice that is set up and works on this device; none when nothing is set up (then a code confirms). */
export function firstWay(ways: ConfirmWays, passkeyHere: boolean): Picked {
  if (ways.passkeys && passkeyHere) return 'passkey';
  if (ways.password) return 'password';
  if (ways.twoStep.app || ways.twoStep.keys) return 'two-step';
  if (ways.passkeys) return 'passkey';
  return null;
}

export const noneSetUp = (ways: ConfirmWays) => !ways.password && !ways.passkeys && !ways.twoStep.app && !ways.twoStep.keys;

/** A security key's answer to a challenge (WebAuthn), or null when the person cancels. */
export async function securityKeyAnswer(options: Parameters<typeof requestOptionsFromJSON>[0]): Promise<Record<string, unknown> | null> {
  const cred = (await navigator.credentials.get({ publicKey: requestOptionsFromJSON(options) })) as PublicKeyCredential | null;
  return cred ? assertionToJSON(cred) : null;
}

export function ConfirmHost() {
  const { w, session, platform } = useApp();
  const { colors } = useTheme();
  const sp = useSpacing();
  const [ask, setAsk] = useState<Ask | null>(null);
  const [ways, setWays] = useState<ConfirmWays | null>(null);
  const [way, setWay] = useState<Picked>(null);
  const [password, setPassword] = useState('');
  const [twoStepCode, setTwoStepCode] = useState('');
  const [code, setCode] = useState<{ id: string; channel: 'email' | 'phone'; value: string } | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const passkeyHere = platform.kind === 'web' && passkeysSupported();

  useEffect(() => {
    listener = (a) => {
      setAsk(a);
      setPassword('');
      setTwoStepCode('');
      setCode(null);
      setError(undefined);
      setWays(null);
      void session.api.get<SecurityAnswer>('/v1/me/security').then((r) => {
        if (!r.ok) return;
        const found: ConfirmWays = {
          password: r.data.password.set,
          passkeys: r.data.passkeys,
          twoStep: r.data.twoStep ?? { app: false, keys: 0 },
          email: Boolean(r.data.email),
          phone: r.data.phone,
        };
        setWays(found);
        setWay(firstWay(found, passkeyHere));
      });
    };
    return () => {
      listener = null;
    };
  }, [session, passkeyHere]);

  if (!ask) return null;
  const done = (ok: boolean) => {
    ask.resolve(ok);
    setAsk(null);
  };
  const failed = (r: ApiResult<unknown>) => setError(r.ok ? undefined : r.kind === 'offline' ? w.t('signIn.needsConnection') : (r.message ?? w.t('common.somethingWrong')));

  async function post(key: string, path: string, body?: unknown) {
    setBusy(key);
    const r = await session.api.post(path, body);
    setBusy(null);
    if (r.ok) return done(true);
    failed(r);
  }
  async function sendCode(channel: 'email' | 'phone') {
    setBusy(channel);
    const r = await session.api.post<{ codeId: string }>('/v1/auth/confirm/code/start', { channel });
    setBusy(null);
    if (r.ok) {
      setError(undefined);
      return setCode({ id: r.data.codeId, channel, value: '' });
    }
    failed(r);
  }
  /** A passkey or a security key: the same steps, with different addresses. */
  async function withKey(key: 'passkey' | 'security-key', base: string) {
    setBusy(key);
    try {
      const o = await session.api.post<{ challengeId: string; options: Parameters<typeof requestOptionsFromJSON>[0] }>(`${base}/options`);
      if (!o.ok) return failed(o);
      const response = await securityKeyAnswer(o.data.options);
      if (!response) return;
      const r = await session.api.post(`${base}/finish`, { challengeId: o.data.challengeId, response });
      if (r.ok) return done(true);
      failed(r);
    } catch {
      setError(w.t(key === 'passkey' ? 'signIn.passkeyCancelled' : 'twoStep.keyCancelled'));
    } finally {
      setBusy(null);
    }
  }

  const goSetUp = () => {
    done(false);
    setUp?.();
  };
  const notSetUp = (hint: string, testID: string) => (
    <View style={{ gap: space.md }} testID={testID}>
      <Text variant="body.secondary" tone="secondary">{hint}</Text>
      {setUp ? <Button variant="secondary" icon="settings" label={w.t('confirm.setUp')} onPress={goSetUp} testID={`${testID}-go`} /> : null}
    </View>
  );

  const hasTwoStep = Boolean(ways && (ways.twoStep.app || ways.twoStep.keys));
  const options = ways
    ? ([
        { value: 'passkey', label: w.t('confirm.choice.passkey'), hint: ways.passkeys ? (passkeyHere ? undefined : w.t('confirm.passkeyNotHere')) : w.t('confirm.notSetUp') },
        { value: 'password', label: w.t('confirm.choice.password'), hint: ways.password ? undefined : w.t('confirm.notSetUp') },
        { value: 'two-step', label: w.t('confirm.choice.twoStep'), hint: hasTwoStep ? undefined : w.t('confirm.notSetUp') },
      ] as const)
    : [];

  function panel() {
    if (!ways || !way) return null;
    if (way === 'passkey') {
      if (!ways.passkeys) return notSetUp(w.t('confirm.passkeyNone'), 'confirm-passkey-none');
      if (!passkeyHere) return <Text variant="body.secondary" tone="secondary" testID="confirm-passkey-elsewhere">{w.t('confirm.passkeyNotHereBody')}</Text>;
      return <Button icon="lock" label={w.t('confirm.passkey')} loading={busy === 'passkey'} onPress={() => void withKey('passkey', '/v1/auth/confirm/passkey')} testID="confirm-passkey" />;
    }
    if (way === 'password') {
      if (!ways.password) return notSetUp(w.t('confirm.passwordNone'), 'confirm-password-none');
      return (
        <View style={{ gap: space.md }}>
          <TextField label={w.t('password.label')} value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" onSubmitEditing={() => void post('password', '/v1/auth/confirm/password', { password })} testID="confirm-password" />
          <Button label={w.t('confirm.confirm')} loading={busy === 'password'} onPress={() => void post('password', '/v1/auth/confirm/password', { password })} testID="confirm-password-go" />
        </View>
      );
    }
    if (!hasTwoStep) return notSetUp(w.t('confirm.twoStepNone'), 'confirm-two-step-none');
    return (
      <View style={{ gap: space.md }}>
        {ways.twoStep.app ? (
          <>
            <TextField
              label={w.t('twoStep.codeLabel')}
              hint={w.t('twoStep.codeHint')}
              value={twoStepCode}
              onChangeText={setTwoStepCode}
              autoComplete="one-time-code"
              onSubmitEditing={() => void post('two-step', '/v1/auth/confirm/two-step', { code: twoStepCode })}
              testID="confirm-two-step-code"
            />
            <Button label={w.t('confirm.confirm')} loading={busy === 'two-step'} onPress={() => void post('two-step', '/v1/auth/confirm/two-step', { code: twoStepCode })} testID="confirm-two-step-go" />
          </>
        ) : null}
        {ways.twoStep.keys && passkeyHere ? (
          <Button variant={ways.twoStep.app ? 'secondary' : 'primary'} icon="lock" label={w.t('twoStep.useKey')} loading={busy === 'security-key'} onPress={() => void withKey('security-key', '/v1/auth/confirm/two-step/key')} testID="confirm-security-key" />
        ) : null}
      </View>
    );
  }

  return (
    <Modal transparent animationType="fade" visible onRequestClose={() => done(false)}>
      <View style={{ flex: 1, backgroundColor: cinema.veil, justifyContent: 'center', padding: sp.edge }}>
        <View role="dialog" aria-modal aria-label={w.t('confirm.title')} accessibilityViewIsModal style={{ width: '100%', maxWidth: SHEET_MAX, alignSelf: 'center', backgroundColor: colors.background.card, borderRadius: parts.card.radius, maxHeight: '90%' }} testID="confirm-sheet">
          <ScrollView contentContainerStyle={{ padding: sp.cardPadding ?? parts.card.padding, gap: space.md }}>
            <Text variant="heading.section" accessibilityRole="header">{w.t('confirm.title')}</Text>
            <Text variant="body.secondary" tone="secondary">{w.t('confirm.body')}</Text>
            {error ? <Banner tone="warning" icon="failed" message={error} testID="confirm-error" /> : null}
            {!ways ? <Text variant="body.secondary" tone="secondary">{w.t('common.loading')}</Text> : null}
            {code ? (
              <View style={{ gap: space.md }}>
                <TextField
                  label={w.t('code.label')}
                  hint={code.channel === 'email' ? w.t('confirm.codeSentEmail') : w.t('confirm.codeSentPhone', { last2: ways?.phone?.last2 ?? '' })}
                  value={code.value}
                  onChangeText={(v) => setCode({ ...code, value: v })}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  onSubmitEditing={() => void post('code', '/v1/auth/confirm/code/finish', { codeId: code.id, code: code.value })}
                  testID="confirm-code"
                />
                <Button label={w.t('confirm.confirm')} loading={busy === 'code'} onPress={() => void post('code', '/v1/auth/confirm/code/finish', { codeId: code.id, code: code.value })} testID="confirm-code-go" />
              </View>
            ) : ways ? (
              <>
                <Choice
                  label={w.t('confirm.chooseWay')}
                  options={options}
                  value={way}
                  onChange={(v) => {
                    setWay(v);
                    setError(undefined);
                  }}
                  flush
                  testID="confirm-way"
                />
                {panel()}
                {noneSetUp(ways) ? (
                  <View style={{ gap: space.sm }} testID="confirm-codes">
                    <Text variant="body.secondary" tone="secondary">{w.t('confirm.codeUntilSetUp')}</Text>
                    {ways.email ? <Button variant="secondary" label={w.t('confirm.codeByEmail')} loading={busy === 'email'} onPress={() => void sendCode('email')} testID="confirm-email" /> : null}
                    {ways.phone ? <Button variant="secondary" label={w.t('confirm.codeByText', { last2: ways.phone.last2 ?? '' })} loading={busy === 'phone'} onPress={() => void sendCode('phone')} testID="confirm-phone" /> : null}
                  </View>
                ) : null}
              </>
            ) : null}
            <Button variant="ghost" label={w.t('common.cancel')} onPress={() => done(false)} testID="confirm-cancel" />
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
