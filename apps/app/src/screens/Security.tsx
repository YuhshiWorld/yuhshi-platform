/**
 * Security in Settings: the checkup and the Sign-Up and Sign-In Framework parts (SecurityCheckup), your devices
 * (sign out of one or all), ways in (Google, Microsoft, Apple, connected only by signing in with them) and passkeys.
 * the two-step check (2FA). Removing a way in goes through "Confirm it's you". Needs a connection; says so when there is none.
 */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { space } from '@yuhshi/tokens';
import type { WordKey } from '@yuhshi/i18n';
import { Banner, Button, Row, Skeleton, Text, Waiting } from '@yuhshi/ui';
import { useApp } from '../context';
import { Padded, Page, Section } from '../components/Chrome';
import { attestationToJSON, creationOptionsFromJSON, passkeysSupported } from '../webauthn';
import { withConfirm } from '../components/Confirm';
import { SecurityCheckup } from './SecurityCheckup';
import { TwoStep } from './TwoStep';

interface Device { id: string; deviceName: string; method: string; signedInAt: string; current: boolean }
interface Connected { provider: string; addedAt: string }
interface Passkey { id: string; name: string; addedAt: string }
interface Loaded { devices: Device[]; connected: Connected[]; passkeys: Passkey[]; available: string[] }

const PROVIDERS = ['google', 'microsoft', 'apple'] as const;
const PROVIDER_NAMES: Record<string, string> = { google: 'Google', microsoft: 'Microsoft', apple: 'Apple' };

export function Security() {
  const { w, session, snap, platform, country } = useApp();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const offline = snap.connection === 'offline';

  const load = useCallback(async () => {
    setError(null);
    const [d, c, p, a] = await Promise.all([
      session.api.get<{ sessions: Device[] }>('/v1/sessions'),
      session.api.get<{ connected: Connected[] }>('/v1/me/outside'),
      session.api.get<{ passkeys: Passkey[] }>('/v1/passkeys'),
      session.api.get<{ providers: Array<{ id: string }> }>(`/v1/auth/outside${country ? `?country=${country}` : ''}`),
    ]);
    if (!d.ok) {
      if (d.kind === 'signed-out') return void session.ended();
      return setError(d.kind === 'offline' ? w.t('common.unreachable') : w.t('common.somethingWrong'));
    }
    setData({ devices: d.data.sessions, connected: c.ok ? c.data.connected : [], passkeys: p.ok ? p.data.passkeys : [], available: a.ok ? a.data.providers.map((x) => x.id) : [] });
  }, [session, country, w]);

  useEffect(() => {
    if (!offline) void load();
  }, [load, offline]);

  async function act(key: string, run: () => Promise<{ ok: boolean; kind?: string; code?: string; message?: string | null } | void>) {
    setBusy(key);
    setNotice(null);
    const r = await run();
    setBusy(null);
    // Closing "Confirm it's you" changes nothing and needs no message.
    if (r && !r.ok && r.code === 'confirmNeeded') return;
    if (r && !r.ok) setNotice(r.kind === 'offline' ? w.t('common.unreachable') : (r.message ?? w.t('common.somethingWrong')));
    else await load();
  }

  async function addPasskey() {
    await act('passkey', async () => {
      const o = await session.api.post<{ challengeId: string; options: Parameters<typeof creationOptionsFromJSON>[0] }>('/v1/passkeys/register/options');
      if (!o.ok) return o;
      try {
        const cred = (await navigator.credentials.create({ publicKey: creationOptionsFromJSON(o.data.options) })) as PublicKeyCredential | null;
        if (!cred) return;
        return await session.api.post('/v1/passkeys/register/verify', { challengeId: o.data.challengeId, response: attestationToJSON(cred), name: platform.deviceName() });
      } catch {
        // Cancelled in the browser's own window: nothing changed.
        return;
      }
    });
  }

  if (offline) {
    return (
      <Page testID="security">
        <Padded>
          <Banner tone="info" icon="offline" message={w.t('signIn.needsConnection')} />
        </Padded>
      </Page>
    );
  }
  if (error) {
    return (
      <Page testID="security">
        <Padded>
          <Banner tone="warning" icon="failed" message={error} action={{ label: w.t('common.tryAgain'), onPress: () => void load() }} />
        </Padded>
      </Page>
    );
  }
  if (!data) {
    return (
      <Page testID="security">
        <Skeleton shape="list" rows={4} />
        <Waiting label={w.t('common.loading')} longerLabel={w.t('common.takingLonger')} />
      </Page>
    );
  }

  const linked = new Set(data.connected.map((c) => c.provider));
  return (
    <Page testID="security">
      <SecurityCheckup onChanged={() => void load()} />
      {notice ? (
        <Padded>
          <Banner tone="warning" icon="failed" message={notice} />
        </Padded>
      ) : null}

      <TwoStep onChanged={() => void load()} />

      <Section title={w.t('security.devices')}>
        {data.devices.map((d) => (
          <Row
            key={d.id}
            title={d.current ? `${d.deviceName} · ${w.t('security.thisDevice')}` : d.deviceName}
            detail={`${w.t(`security.method.${d.method}` as WordKey)} · ${w.t('security.signedInAt', { date: w.date(d.signedInAt) })}`}
            trailing={
              d.current ? null : (
                <Button size="sm" variant="ghost" label={w.t('signOut.confirm')} accessibilityHint={w.t('security.signOutDevice', { device: d.deviceName })} loading={busy === d.id} onPress={() => void act(d.id, () => session.api.del(`/v1/sessions/${d.id}`))} />
              )
            }
          />
        ))}
        <Padded>
          {confirmAll ? (
            <View style={{ gap: space.md, paddingTop: space.md }}>
              <Text variant="body.secondary">{w.t('security.signOutEverywhereConfirm')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                <Button
                  variant="destructive"
                  label={w.t('security.signOutEverywhere')}
                  loading={busy === 'all'}
                  onPress={() =>
                    void act('all', async () => {
                      // From a device signed in under 24 hours ago, "Confirm it's you" first.
                      const r = await withConfirm(() => session.api.post('/v1/auth/signout-everywhere'));
                      if (r.ok) await session.ended();
                      return r;
                    })
                  }
                  testID="confirm-signout-everywhere"
                />
                <Button variant="ghost" label={w.t('common.cancel')} onPress={() => setConfirmAll(false)} />
              </View>
            </View>
          ) : (
            <View style={{ paddingTop: space.md }}>
              <Button variant="secondary" label={w.t('security.signOutEverywhere')} onPress={() => setConfirmAll(true)} testID="signout-everywhere" />
            </View>
          )}
        </Padded>
      </Section>

      <Section title={w.t('security.connected')} hint={w.t('security.connectedHint')}>
        {PROVIDERS.filter((p) => linked.has(p) || data.available.includes(p)).map((p) => {
          const name = PROVIDER_NAMES[p]!;
          const on = linked.has(p);
          return (
            <Row
              key={p}
              title={on ? w.t('security.isConnected', { provider: name }) : w.t('security.notConnected', { provider: name })}
              trailing={
                on ? (
                  <Button size="sm" variant="ghost" label={w.t('security.disconnect', { provider: name })} loading={busy === p} onPress={() => void act(p, () => withConfirm(() => session.api.del(`/v1/me/outside/${p}`)))} />
                ) : platform.kind === 'web' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    label={w.t('security.connect', { provider: name })}
                    loading={busy === p}
                    onPress={() =>
                      void act(p, async () => {
                        const r = await session.api.post<{ url: string }>(`/v1/me/outside/${p}/start`, { next: '/settings/security' });
                        if (r.ok) platform.location.open(r.data.url);
                        return r;
                      })
                    }
                  />
                ) : null
              }
            />
          );
        })}
        {platform.kind !== 'web' ? (
          <Padded>
            <Text variant="body.secondary" tone="secondary">{w.t('security.webOnly')}</Text>
          </Padded>
        ) : null}
      </Section>

      <Section title={w.t('security.passkeys')} hint={w.t('security.passkeysHint')}>
        {data.passkeys.length ? (
          data.passkeys.map((k) => (
            <Row
              key={k.id}
              title={k.name}
              detail={w.date(k.addedAt)}
              trailing={<Button size="sm" variant="ghost" label={w.t('common.remove')} accessibilityHint={w.t('security.removePasskey', { name: k.name })} loading={busy === k.id} onPress={() => void act(k.id, () => withConfirm(() => session.api.del(`/v1/passkeys/${encodeURIComponent(k.id)}`)))} />}
            />
          ))
        ) : (
          <Padded>
            <Text variant="body.secondary" tone="secondary">{w.t('security.noPasskeys')}</Text>
          </Padded>
        )}
        {platform.kind === 'web' && passkeysSupported() ? (
          <Padded>
            <View style={{ paddingTop: space.md }}>
              <Button variant="secondary" icon="add" label={w.t('security.addPasskey')} loading={busy === 'passkey'} onPress={() => void addPasskey()} />
            </View>
          </Padded>
        ) : null}
      </Section>
    </Page>
  );
}
