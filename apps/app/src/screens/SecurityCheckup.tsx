/**
 * Settings › Security, the parts from the Sign-Up and Sign-In Framework: the checkup (each fix one tap away, never
 * red or scary), email and phone, password, recovery code and backup codes, Passport Friends, sign-in requests from
 * another device or a QR code, recoveries in progress (stop one), recent sign-ins for 90 days, and "Someone else got
 * into my account". Sensitive changes go through "Confirm it's you"; stopping a recovery and pausing never do.
 */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import type { WordKey } from '@yuhshi/i18n';
import { space } from '@yuhshi/tokens';
import { Banner, Button, Check, Row, Text, TextField } from '@yuhshi/ui';
import type { ApiResult } from '../api';
import { useApp } from '../context';
import { Padded, Section } from '../components/Chrome';
import { withConfirm } from '../components/Confirm';

export interface SecurityState {
  email: { masked: string } | null;
  phone: { last2: string | null } | null;
  password: { set: boolean; setAt: string | null };
  passkeys: number;
  recoveryCodes: { set: boolean; backupLeft: number };
  passportFriends: number;
  restrictedUntil: string | null;
  moneyReady: boolean;
  missing: Array<'email' | 'phone'>;
  reminder: { card: boolean; notify: boolean };
  fixes: string[];
  recentSignIns: Array<{ id: string; deviceName: string; method: string; at: string; active: boolean; current: boolean }>;
}
interface Approval { id: string; deviceName: string; askedAt: string }
interface RecoveryInProgress { id: string; method: string; status: string; askedAt: string; readyAt: string | null }
interface Ask { id: string; person: { displayName: string | null; username: string | null }; approvedByYou: boolean }
interface Friend { userId: string; displayName: string | null; username: string | null }

export function SecurityCheckup({ onChanged }: { onChanged?: () => void }) {
  const { w, session, platform } = useApp();
  const [s, setS] = useState<SecurityState | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [recoveries, setRecoveries] = useState<RecoveryInProgress[]>([]);
  const [asks, setAsks] = useState<Ask[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning' | 'info'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<null | 'email' | 'phone' | 'password' | 'friends' | 'pause'>(null);
  const [contact, setContact] = useState('');
  const [contactCode, setContactCode] = useState<{ id: string; value: string } | null>(null);
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<{ recoveryCode: string; backupCodes: string[] } | null>(null);
  const [friends, setFriends] = useState<Friend[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [approveCode, setApproveCode] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const [a, b, c, d] = await Promise.all([
      session.api.get<SecurityState>('/v1/me/security'),
      session.api.get<{ approvals: Approval[] }>('/v1/me/approvals'),
      session.api.get<{ requests: RecoveryInProgress[] }>('/v1/me/recovery'),
      session.api.get<{ asks: Ask[] }>('/v1/me/recovery-asks'),
    ]);
    if (a.ok) setS(a.data);
    if (b.ok) setApprovals(b.data.approvals);
    if (c.ok) setRecoveries(c.data.requests);
    if (d.ok) setAsks(d.data.asks);
  }, [session]);
  useEffect(() => {
    void load();
  }, [load]);

  // A QR code scanned with this phone's camera opens here with the request and its code.
  useEffect(() => {
    const hash = platform.location.takeHash();
    if (hash.approve && hash.code) setApproveCode((x) => ({ ...x, [hash.approve!]: hash.code! }));
  }, [platform]);

  const said = (r: ApiResult<unknown>, ok: WordKey) => {
    if (r.ok) setNotice({ tone: 'success', text: w.t(ok) });
    else if (r.code !== 'confirmNeeded') setNotice({ tone: 'warning', text: r.kind === 'offline' ? w.t('signIn.needsConnection') : (r.message ?? w.t('common.somethingWrong')) });
    return r.ok;
  };
  async function act(key: string, run: () => Promise<ApiResult<unknown>>, ok: WordKey) {
    setBusy(key);
    setNotice(null);
    const r = await run();
    setBusy(null);
    if (said(r, ok)) {
      setOpen(null);
      await load();
      onChanged?.();
    }
    return r;
  }

  if (!s) return null;
  const restricted = s.restrictedUntil ? w.t('security.restricted', { time: w.date(s.restrictedUntil) }) : null;
  const fixWords: Record<string, WordKey> = {
    'add-email': 'security.fix.add-email',
    'add-phone': 'security.fix.add-phone',
    'add-passkey': 'security.fix.add-passkey',
    'add-two-step': 'security.fix.add-two-step',
    'new-recovery-codes': 'security.fix.new-recovery-codes',
    'choose-passport-friends': 'security.fix.choose-passport-friends',
  };
  const startFix = (f: string) => {
    if (f === 'add-email') return setOpen('email');
    if (f === 'add-phone') return setOpen('phone');
    if (f === 'new-recovery-codes') return void newCodes();
    if (f === 'choose-passport-friends') return void openFriends();
    if (f === 'add-two-step') return setNotice({ tone: 'info', text: w.t('security.fix.twoStepBelow') });
    setNotice({ tone: 'info', text: w.t('security.fix.passkeyBelow') });
  };

  async function sendContact(channel: 'email' | 'phone') {
    const r = await act(`send-${channel}`, () => withConfirm(() => session.api.post<{ codeId: string }>('/v1/me/contacts/start', { channel, to: contact })), 'safe.codeSent');
    if (r.ok) {
      setOpen(channel);
      setContactCode({ id: (r.data as { codeId: string }).codeId, value: '' });
    }
  }
  async function confirmContact() {
    if (!contactCode) return;
    const r = await act('contact-code', () => session.api.post('/v1/me/contacts/finish', { codeId: contactCode.id, code: contactCode.value }), 'safe.added');
    if (r.ok) {
      setContact('');
      setContactCode(null);
    }
  }
  async function newCodes() {
    setBusy('codes');
    const r = await withConfirm(() => session.api.post<{ recoveryCode: string; backupCodes: string[] }>('/v1/me/recovery-codes'));
    setBusy(null);
    if (said(r, 'codes.made') && r.ok) {
      setCodes(r.data);
      await load();
    }
  }
  async function openFriends() {
    setOpen('friends');
    const [f, mine] = await Promise.all([session.api.get<{ friends: Friend[] }>('/v1/friends'), session.api.get<{ friends: Friend[] }>('/v1/me/recovery-friends')]);
    setFriends(f.ok ? f.data.friends : []);
    setChosen(mine.ok ? mine.data.friends.map((x) => x.userId) : []);
  }

  const contactForm = (channel: 'email' | 'phone') => (
    <Padded>
      <View style={{ gap: space.md, paddingBlock: space.md }}>
        {!contactCode ? (
          <>
            {channel === 'email' ? (
              <TextField label={w.t('signIn.email')} hint={w.t('safe.emailHint')} value={contact} onChangeText={setContact} inputMode="email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" testID="security-contact" />
            ) : (
              <TextField label={w.t('signIn.phoneNumber')} hint={w.t('signIn.phoneHint')} value={contact} onChangeText={setContact} inputMode="tel" keyboardType="phone-pad" autoComplete="tel" testID="security-contact" />
            )}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
              <Button label={w.t('safe.sendCode')} loading={busy === `send-${channel}`} disabled={!contact.trim()} onPress={() => void sendContact(channel)} testID="security-contact-send" />
              <Button variant="ghost" label={w.t('common.cancel')} onPress={() => setOpen(null)} />
            </View>
          </>
        ) : (
          <>
            <TextField label={w.t('code.label')} hint={w.t('code.hintGeneric')} value={contactCode.value} onChangeText={(v) => setContactCode({ ...contactCode, value: v })} inputMode="numeric" autoComplete="one-time-code" onSubmitEditing={() => void confirmContact()} testID="security-contact-code" />
            <Button label={w.t('code.continue')} loading={busy === 'contact-code'} onPress={() => void confirmContact()} testID="security-contact-confirm" />
          </>
        )}
      </View>
    </Padded>
  );

  return (
    <>
      {notice ? (
        <Padded>
          <Banner tone={notice.tone} icon={notice.tone === 'success' ? 'check' : notice.tone === 'info' ? 'safety' : 'failed'} message={notice.text} testID="security-notice" />
        </Padded>
      ) : null}
      {restricted ? (
        <Padded>
          <Banner tone="info" icon="safety" message={restricted} testID="security-restricted" />
        </Padded>
      ) : null}

      {recoveries.length ? (
        <Section title={w.t('security.recoveries')} hint={w.t('security.recoveriesHint')}>
          {recoveries.map((r) => (
            <Row
              key={r.id}
              title={w.t(`recover.way.${r.method === 'backup-code' || r.method === 'recovery-code' ? 'code' : r.method}` as WordKey)}
              detail={w.t('security.recoveryAsked', { date: w.date(r.askedAt) })}
              trailing={<Button size="sm" variant="destructive" label={w.t('security.stopRecovery')} loading={busy === r.id} onPress={() => void act(r.id, () => session.api.post(`/v1/me/recovery/${r.id}/stop`), 'security.recoveryStopped')} testID={`stop-${r.id}`} />}
            />
          ))}
        </Section>
      ) : null}

      {approvals.length || Object.keys(approveCode).length ? (
        <Section title={w.t('security.requests')} hint={w.t('security.requestsHint')}>
          {[...approvals, ...Object.keys(approveCode).filter((id) => !approvals.some((a) => a.id === id)).map((id) => ({ id, deviceName: w.t('security.qrDevice'), askedAt: new Date().toISOString() }))].map((a) => (
            <Padded key={a.id}>
              <View style={{ gap: space.md, paddingBlock: space.md }}>
                <Text variant="body.primary">{w.t('security.requestFrom', { device: a.deviceName })}</Text>
                <TextField label={w.t('security.requestCode')} hint={w.t('security.requestCodeHint')} value={approveCode[a.id] ?? ''} onChangeText={(v) => setApproveCode((x) => ({ ...x, [a.id]: v }))} inputMode="numeric" testID={`approve-code-${a.id}`} />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                  <Button
                    label={w.t('security.approve')}
                    loading={busy === `approve-${a.id}`}
                    onPress={() => void act(`approve-${a.id}`, () => withConfirm(() => session.api.post(`/v1/me/approvals/${a.id}`, { code: approveCode[a.id] ?? '', via: approvals.some((x) => x.id === a.id) ? 'device' : 'qr' })), 'security.approved')}
                    testID={`approve-${a.id}`}
                  />
                  <Button variant="ghost" label={w.t('security.decline')} onPress={() => void act(`decline-${a.id}`, () => session.api.post(`/v1/me/approvals/${a.id}`, { decision: 'decline' }), 'security.declined')} testID={`decline-${a.id}`} />
                </View>
              </View>
            </Padded>
          ))}
        </Section>
      ) : null}

      {asks.length ? (
        <Section title={w.t('security.friendAsks')} hint={w.t('security.friendAsksHint')}>
          {asks.map((a) => (
            <Row
              key={a.id}
              title={a.person.displayName ?? `@${a.person.username}`}
              detail={a.approvedByYou ? w.t('security.youApproved') : w.t('security.friendAskDetail')}
              trailing={
                a.approvedByYou ? null : (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
                    <Button size="sm" label={w.t('security.approve')} loading={busy === `ask-${a.id}`} onPress={() => void act(`ask-${a.id}`, () => withConfirm(() => session.api.post(`/v1/me/recovery-asks/${a.id}`, { decision: 'approve' })), 'security.approved')} />
                    <Button size="sm" variant="ghost" label={w.t('security.notThem')} onPress={() => void act(`not-${a.id}`, () => session.api.post(`/v1/me/recovery-asks/${a.id}`, { decision: 'not-them' }), 'security.declined')} />
                  </View>
                )
              }
            />
          ))}
        </Section>
      ) : null}

      <Section title={w.t('security.checkup')} hint={s.fixes.length ? w.t('security.checkupHint') : w.t('security.checkupAllGood')}>
        {s.fixes.map((f) => (
          <Row key={f} icon="safety" title={w.t(fixWords[f] ?? 'security.checkup')} onPress={() => startFix(f)} testID={`fix-${f}`} />
        ))}
      </Section>

      <Section title={w.t('security.contacts')} hint={w.t('security.contactsHint')}>
        <Row title={s.email ? w.t('security.emailIs', { email: s.email.masked }) : w.t('security.noEmail')} trailing={<Button size="sm" variant="ghost" label={s.email ? w.t('security.change') : w.t('security.add')} onPress={() => { setContact(''); setContactCode(null); setOpen(open === 'email' ? null : 'email'); }} testID="contact-email" />} />
        {open === 'email' ? contactForm('email') : null}
        <Row title={s.phone ? w.t('security.phoneIs', { last2: s.phone.last2 ?? '' }) : w.t('security.noPhone')} trailing={<Button size="sm" variant="ghost" label={s.phone ? w.t('security.change') : w.t('security.add')} onPress={() => { setContact(''); setContactCode(null); setOpen(open === 'phone' ? null : 'phone'); }} testID="contact-phone" />} />
        {open === 'phone' ? contactForm('phone') : null}
        {!s.moneyReady ? (
          <Padded>
            <Text variant="body.secondary" tone="secondary">{w.t('security.moneyNeedsBoth')}</Text>
          </Padded>
        ) : null}
      </Section>

      <Section title={w.t('password.label')} hint={w.t('password.sectionHint')}>
        <Row title={s.password.set ? w.t('password.isSet', { date: s.password.setAt ? w.date(s.password.setAt) : '' }) : w.t('password.notSet')} trailing={<Button size="sm" variant="ghost" label={s.password.set ? w.t('security.change') : w.t('security.add')} onPress={() => setOpen(open === 'password' ? null : 'password')} testID="password-toggle" />} />
        {open === 'password' ? (
          <Padded>
            <View style={{ gap: space.md, paddingBlock: space.md }}>
              <TextField label={w.t('password.new')} hint={w.t('password.rules')} value={password} onChangeText={setPassword} secureTextEntry autoComplete="new-password" testID="security-password" />
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                <Button label={w.t('password.save')} loading={busy === 'password'} disabled={!password} onPress={() => void act('password', () => withConfirm(() => session.api.put('/v1/me/password', { password })), 'password.saved').then((r) => r.ok && setPassword(''))} testID="security-password-save" />
                {s.password.set ? <Button variant="ghost" label={w.t('password.remove')} loading={busy === 'password-remove'} onPress={() => void act('password-remove', () => withConfirm(() => session.api.del('/v1/me/password')), 'password.removed')} /> : null}
              </View>
            </View>
          </Padded>
        ) : null}
      </Section>

      <Section title={w.t('codes.title')} hint={w.t('codes.sectionHint')}>
        <Row title={s.recoveryCodes.set ? w.t('codes.left', { count: String(s.recoveryCodes.backupLeft) }) : w.t('codes.none')} trailing={<Button size="sm" variant="ghost" label={w.t('codes.makeNew')} loading={busy === 'codes'} onPress={() => void newCodes()} testID="codes-new" />} />
        {codes ? (
          <Padded>
            <View style={{ gap: space.md, paddingBlock: space.md }} testID="security-codes">
              <Text variant="body.secondary">{w.t('codes.intro')}</Text>
              <Text variant="label.control">{w.t('codes.recovery')}</Text>
              <Text variant="data.value" selectable>{codes.recoveryCode}</Text>
              <Text variant="label.control">{w.t('codes.backup')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                {codes.backupCodes.map((c) => (
                  <Text key={c} variant="data.value" selectable>
                    {c}
                  </Text>
                ))}
              </View>
              <Button variant="secondary" label={w.t('codes.done')} onPress={() => setCodes(null)} />
            </View>
          </Padded>
        ) : null}
      </Section>

      <Section title={w.t('friends.title')} hint={w.t('friends.hint')}>
        <Row title={s.passportFriends ? w.t('friends.chosen', { count: String(s.passportFriends) }) : w.t('friends.none')} trailing={<Button size="sm" variant="ghost" label={w.t('friends.choose')} onPress={() => void (open === 'friends' ? setOpen(null) : openFriends())} testID="friends-choose" />} />
        {open === 'friends' && friends ? (
          <Padded>
            <View style={{ gap: space.sm, paddingBlock: space.md }}>
              {friends.length < 3 ? <Text variant="body.secondary" tone="secondary">{w.t('friends.needThree')}</Text> : null}
              {friends.map((f) => (
                <Check
                  key={f.userId}
                  label={f.displayName ? `${f.displayName} · @${f.username ?? ''}` : `@${f.username ?? ''}`}
                  checked={chosen.includes(f.userId)}
                  onChange={(on) => setChosen((c) => (on ? [...c, f.userId].slice(-3) : c.filter((x) => x !== f.userId)))}
                  testID={`friend-${f.userId}`}
                />
              ))}
              <Button label={w.t('friends.save')} disabled={chosen.length !== 3} loading={busy === 'friends'} onPress={() => void act('friends', () => withConfirm(() => session.api.put('/v1/me/recovery-friends', { friendIds: chosen })), 'friends.saved')} testID="friends-save" />
            </View>
          </Padded>
        ) : null}
      </Section>

      <Section title={w.t('security.recent')} hint={w.t('security.recentHint')}>
        {s.recentSignIns.map((r) => (
          <Row
            key={r.id}
            title={r.current ? `${r.deviceName} · ${w.t('security.thisDevice')}` : r.deviceName}
            detail={`${w.t(`security.method.${r.method}` as WordKey)} · ${w.date(r.at)} · ${r.active ? w.t('security.stillSignedIn') : w.t('security.ended')}`}
          />
        ))}
      </Section>

      <Section title={w.t('security.someoneElse')} hint={w.t('security.someoneElseHint')}>
        <Padded>
          {open === 'pause' ? (
            <View style={{ gap: space.md, paddingBlock: space.md }}>
              <Text variant="body.secondary">{w.t('security.pauseConfirm')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.md }}>
                <Button
                  variant="destructive"
                  label={w.t('security.pause')}
                  loading={busy === 'pause'}
                  onPress={() =>
                    void (async () => {
                      setBusy('pause');
                      const r = await session.api.post('/v1/me/freeze');
                      setBusy(null);
                      if (r.ok) await session.ended();
                      else said(r, 'security.pause');
                    })()
                  }
                  testID="pause-confirm"
                />
                <Button variant="ghost" label={w.t('common.cancel')} onPress={() => setOpen(null)} />
              </View>
            </View>
          ) : (
            <View style={{ paddingBlock: space.md }}>
              <Button variant="secondary" label={w.t('security.someoneElse')} onPress={() => setOpen('pause')} testID="pause" />
            </View>
          )}
        </Padded>
      </Section>
    </>
  );
}
