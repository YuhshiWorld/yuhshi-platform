/**
 * Settings › Security › Two-step check (2FA) (owner, 2026-12-03): an authenticator app (a 6-digit code that changes
 * every 30 seconds) or a security key, never a text message. Once on, a sign-in on a device that has not passed the
 * check asks for it; a passkey does not, because it is already two steps. Setting up, changing or removing it goes
 * through "Confirm it's you". Backup codes work instead when the phone or key is lost.
 */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { space } from '@yuhshi/tokens';
import { Banner, Button, Row, Text, TextField } from '@yuhshi/ui';
import type { ApiResult } from '../api';
import { useApp } from '../context';
import { Padded, Section } from '../components/Chrome';
import { QrCode } from '../components/QrCode';
import { withConfirm } from '../components/Confirm';
import { attestationToJSON, creationOptionsFromJSON, passkeysSupported } from '../webauthn';

interface Key { id: string; name: string; createdAt: string; lastUsedAt: string | null }
interface TwoStepState { app: { on: boolean; since: string | null }; keys: Key[]; backupCodesLeft: number }

/** The key typed by hand, in groups of four so it is easy to copy. */
export const groupKey = (secret: string) => secret.replace(/(.{4})/g, '$1 ').trim();

export function TwoStep({ onChanged }: { onChanged?: () => void }) {
  const { w, session, platform } = useApp();
  const [state, setState] = useState<TwoStepState | null>(null);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const keysHere = platform.kind === 'web' && passkeysSupported();

  const load = useCallback(async () => {
    const r = await session.api.get<TwoStepState>('/v1/me/two-step');
    if (r.ok) setState(r.data);
  }, [session]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(key: string, run: () => Promise<ApiResult<unknown> | void>, done?: string) {
    setBusy(key);
    setNotice(null);
    const r = await run();
    setBusy(null);
    if (r && !r.ok && r.code === 'confirmNeeded') return;
    if (r && !r.ok) return setNotice({ tone: 'warning', text: r.kind === 'offline' ? w.t('common.unreachable') : (r.message ?? w.t('common.somethingWrong')) });
    if (r && done) setNotice({ tone: 'success', text: done });
    await load();
    onChanged?.();
  }

  async function startApp() {
    setBusy('app');
    setNotice(null);
    const r = await withConfirm(() => session.api.post<{ secret: string; uri: string }>('/v1/me/two-step/app/start'));
    setBusy(null);
    if (r.ok) {
      setCode('');
      setFieldError(undefined);
      return setSetup(r.data);
    }
    if (r.code !== 'confirmNeeded') setNotice({ tone: 'warning', text: r.kind === 'offline' ? w.t('common.unreachable') : (r.message ?? w.t('common.somethingWrong')) });
  }

  async function finishApp() {
    if (code.replace(/\D/g, '').length !== 6) return setFieldError(w.t('code.sixDigits'));
    setFieldError(undefined);
    setBusy('finish');
    const r = await session.api.post('/v1/me/two-step/app/finish', { code });
    setBusy(null);
    if (!r.ok) {
      if (r.field === 'code') return setFieldError(w.t('twoStep.setupWrong'));
      return setNotice({ tone: 'warning', text: r.kind === 'offline' ? w.t('common.unreachable') : (r.message ?? w.t('common.somethingWrong')) });
    }
    setSetup(null);
    setNotice({ tone: 'success', text: w.t('twoStep.appOn') });
    await load();
    onChanged?.();
  }

  async function addKey() {
    await act(
      'key',
      async () => {
        const o = await withConfirm(() => session.api.post<{ challengeId: string; options: Parameters<typeof creationOptionsFromJSON>[0] }>('/v1/me/two-step/key/options'));
        if (!o.ok) return o;
        try {
          const cred = (await navigator.credentials.create({ publicKey: creationOptionsFromJSON(o.data.options) })) as PublicKeyCredential | null;
          if (!cred) return;
          return await session.api.post('/v1/me/two-step/key/finish', { challengeId: o.data.challengeId, response: attestationToJSON(cred), name: w.t('twoStep.keyName') });
        } catch {
          return;
        }
      },
      w.t('twoStep.keyAdded'),
    );
  }

  const forgetHere = () => platform.prefs.remove('yuh_trusted_device');
  const on = Boolean(state && (state.app.on || state.keys.length));

  return (
    <Section title={w.t('twoStep.section')} hint={w.t('twoStep.sectionHint')}>
      <View testID="two-step-section">
        {notice ? (
          <Padded>
            <Banner tone={notice.tone === 'success' ? 'success' : 'warning'} icon={notice.tone === 'success' ? 'check' : 'failed'} message={notice.text} testID="two-step-notice" />
          </Padded>
        ) : null}
        {!state ? (
          <Padded>
            <Text variant="body.secondary" tone="secondary">{w.t('common.loading')}</Text>
          </Padded>
        ) : setup ? (
          <Padded>
            <View style={{ gap: space.md, paddingVertical: space.md }} testID="two-step-setup">
              <Text variant="body.primary">{w.t('twoStep.scan')}</Text>
              <View style={{ alignItems: 'center' }}>
                <QrCode value={setup.uri} label={w.t('twoStep.qrLabel')} />
              </View>
              <Text variant="body.secondary" tone="secondary">{w.t('twoStep.typeKey')}</Text>
              {/* Letters and numbers for the app: always read left to right, in every language. */}
              <Text variant="body.primary" selectable style={{ writingDirection: 'ltr', textAlign: 'left' }} testID="two-step-secret">
                {groupKey(setup.secret)}
              </Text>
              <TextField
                label={w.t('twoStep.codeLabel')}
                hint={w.t('twoStep.setupHint')}
                error={fieldError}
                value={code}
                onChangeText={setCode}
                inputMode="numeric"
                keyboardType="number-pad"
                autoComplete="one-time-code"
                maxLength={7}
                onSubmitEditing={() => void finishApp()}
                testID="two-step-setup-code"
              />
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                <Button label={w.t('twoStep.turnOn')} loading={busy === 'finish'} onPress={() => void finishApp()} testID="two-step-turn-on" />
                <Button variant="ghost" label={w.t('common.cancel')} onPress={() => setSetup(null)} />
              </View>
            </View>
          </Padded>
        ) : (
          <>
            <Row
              title={w.t('twoStep.app')}
              detail={state.app.on && state.app.since ? w.t('twoStep.onSince', { date: w.date(state.app.since) }) : w.t('twoStep.appHint')}
              trailing={
                state.app.on ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    label={w.t('common.remove')}
                    accessibilityHint={w.t('twoStep.removeApp')}
                    loading={busy === 'app-off'}
                    onPress={() =>
                      void act('app-off', async () => {
                        const r = await withConfirm(() => session.api.del('/v1/me/two-step/app'));
                        if (r.ok && !state.keys.length) forgetHere();
                        return r;
                      }, w.t('twoStep.appOff'))
                    }
                    testID="two-step-app-remove"
                  />
                ) : (
                  <Button size="sm" variant="secondary" label={w.t('twoStep.setUp')} loading={busy === 'app'} onPress={() => void startApp()} testID="two-step-app-start" />
                )
              }
            />
            {state.keys.map((k) => (
              <Row
                key={k.id}
                title={k.name}
                detail={w.t('twoStep.keyAddedOn', { date: w.date(k.createdAt) })}
                trailing={
                  <Button
                    size="sm"
                    variant="ghost"
                    label={w.t('common.remove')}
                    accessibilityHint={w.t('twoStep.removeKey', { name: k.name })}
                    loading={busy === k.id}
                    onPress={() =>
                      void act(k.id, async () => {
                        const r = await withConfirm(() => session.api.del(`/v1/me/two-step/key/${encodeURIComponent(k.id)}`));
                        if (r.ok && !state.app.on && state.keys.length === 1) forgetHere();
                        return r;
                      })
                    }
                  />
                }
              />
            ))}
            <Padded>
              <View style={{ gap: space.md, paddingTop: space.md }}>
                {keysHere ? <Button variant="secondary" icon="add" label={w.t('twoStep.addKey')} loading={busy === 'key'} onPress={() => void addKey()} testID="two-step-add-key" /> : null}
                <Text variant="body.secondary" tone="secondary">{on ? w.t('twoStep.backupNote', { n: String(state.backupCodesLeft) }) : w.t('twoStep.offNote')}</Text>
              </View>
            </Padded>
          </>
        )}
      </View>
    </Section>
  );
}
