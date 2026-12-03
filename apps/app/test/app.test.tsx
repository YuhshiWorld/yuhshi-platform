import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { navigation } from '@yuhshi/registers';
import { App } from '../src/App';
import { back, chainTo, initialNav, keepsPlace, navForPath, open, placeToReturn, screenForPath, switchTab, TABS, current } from '../src/nav';
import { liteOn, readSettings, DEFAULT_PREFS } from '../src/settings';
import { fakeApi, fakeDevice } from './fakes';
import { caseNumber } from '../src/screens/Legal';

afterEach(cleanup);

describe('navigation (L16)', () => {
  it('has the five tabs, and every app screen has an address that leads back to its tab home', () => {
    expect(TABS).toEqual(['world', 'discover', 'yuhshi', 'phrasebook', 'profile']);
    const paths = navigation.screens.filter((s) => 'path' in s).map((s) => (s as { path: string }).path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(chainTo('settings.security')).toEqual(['tab.profile', 'settings', 'settings.security']);
  });

  it('opens a deep link with its parent chain, so Back always has somewhere to go', () => {
    const s = navForPath('/settings/storage')!;
    expect(s.tab).toBe('profile');
    expect(s.stacks.profile).toEqual(['tab.profile', 'settings', 'settings.storage']);
    const up = back(s)!;
    expect(current(up)).toBe('settings');
    expect(back(back(up)!)).toBeNull();
  });

  it('keeps each tab where you left it, and the active tab again goes to its top', () => {
    let s = open(initialNav(), 'settings.display');
    s = switchTab(s, 'world');
    expect(current(s)).toBe('tab.world');
    s = switchTab(s, 'profile');
    expect(current(s)).toBe('settings.display');
    s = switchTab(s, 'profile');
    expect(current(s)).toBe('tab.profile');
  });

  it('continues where you left off for 30 minutes, never on safety, help or age-check screens', () => {
    const now = Date.parse('2026-12-02T10:00:00Z');
    const saved = (path: string, minutesAgo: number) => JSON.stringify({ path, at: now - minutesAgo * 60_000 });
    expect(current(placeToReturn(saved('/settings/display', 10), now)!)).toBe('settings.display');
    expect(placeToReturn(saved('/settings/display', 31), now)).toBeNull();
    expect(placeToReturn(saved('/settings/safety/report', 1), now)).toBeNull();
    expect(placeToReturn(saved('/settings/age-check', 1), now)).toBeNull();
    expect(placeToReturn('not json', now)).toBeNull();
    expect(keepsPlace('settings.safety.help')).toBe(false);
    expect(keepsPlace('profile.cover')).toBe(true);
  });

  it('never shows a blank page for an unknown address', () => {
    expect(screenForPath('/nope')).toBeNull();
    expect(screenForPath('/')?.id).toBe('tab.world');
    expect(screenForPath('/settings/')?.id).toBe('settings');
  });
});

describe('device settings', () => {
  it('reads language and country before the first screen; the currency follows the country, never the language', () => {
    const d = fakeDevice(fakeApi(), { languages: ['ar-EG'], region: 'BR' });
    const s = readSettings(d);
    expect(s.lang).toBe('ar');
    expect(s.country).toBe('BR');
    const chosen = readSettings(fakeDevice(fakeApi(), { prefs: { yuh_lang: 'en', yuh_country: 'NG' }, languages: ['ar'] }));
    expect(chosen).toMatchObject({ lang: 'en', country: 'NG' });
  });

  it('turns Lite on when chosen, or automatically on low-memory phones', () => {
    expect(liteOn({ ...DEFAULT_PREFS, lite: 'auto' }, true)).toBe(true);
    expect(liteOn({ ...DEFAULT_PREFS, lite: 'auto' }, false)).toBe(false);
    expect(liteOn({ ...DEFAULT_PREFS, lite: 'off' }, true)).toBe(false);
    expect(liteOn({ ...DEFAULT_PREFS, lite: 'on' }, false)).toBe(true);
  });
});

async function signedInApp(path = '/world') {
  const api = fakeApi();
  api.signedIn = true;
  const device = fakeDevice(api, { path, prefs: { yuh_lang: 'en', yuh_country: 'NG' } });
  render(<App platform={device} />);
  await screen.findByTestId('tab-bar');
  return { api, device };
}

describe('the app (W3)', () => {
  it('signs in with a 6-digit email code and lands on the five tabs', async () => {
    const api = fakeApi();
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en' } });
    render(<App platform={device} />);
    const email = await screen.findByRole('textbox', { name: 'Email' });
    expect(screen.getAllByText('The world, person to person.').length).toBeGreaterThan(0);
    fireEvent.change(email, { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with email' }));
    expect(await screen.findByText('Enter an email address like name@example.com.')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'ama@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with email' }));
    const code = await screen.findByRole('textbox', { name: '6-digit code' });
    expect(screen.getByText(/We sent a 6-digit code and a link to ama@example.com/)).toBeTruthy();
    fireEvent.change(code, { target: { value: '12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Enter the 6 digits from the code.')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '6-digit code' }), { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText("That code isn't right. Check it and try again.")).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    for (const t of ['World', 'Discover', 'Yuhshi', 'Phrasebook', 'Profile']) expect(screen.getByRole('tab', { name: t })).toBeTruthy();
    expect(api.calls.filter((c) => c.path === '/v1/auth/code/finish').at(-1)?.body).toMatchObject({ codeId: 'cod_1', code: '123456', cookie: true, deviceName: 'Test browser' });
    await waitFor(() => expect(device.prefsMap.get('yuh_last_signin')).toBe('email'));
  });

  it('opens the link from the email as well as the code', async () => {
    const api = fakeApi();
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en' } });

    // The link opens the app again with #token=…
    device.hash = { token: 'good' };
    device.pathNow = '/signin';
    render(<App platform={device} />);
    await screen.findByTestId('tab-bar');
    for (const t of ['World', 'Discover', 'Yuhshi', 'Phrasebook', 'Profile']) expect(screen.getByRole('tab', { name: t })).toBeTruthy();
    expect(device.pathNow).toBe('/world');
    expect(api.calls.find((c) => c.path === '/v1/auth/email/finish')?.body).toMatchObject({ token: 'good', cookie: true, deviceName: 'Test browser' });
  });

  it('on a shared phone, asks for a short session and remembers nothing (W4)', async () => {
    const api = fakeApi();
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en' } });
    render(<App platform={device} />);
    fireEvent.click(await screen.findByRole('radio', { name: /A shared phone/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'ama@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with email' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    expect(api.calls.find((c) => c.path === '/v1/auth/code/start')?.body).toMatchObject({ channel: 'email', to: 'ama@example.com', shared: true });
    expect(api.calls.find((c) => c.path === '/v1/auth/code/finish')?.body).toMatchObject({ shared: true });
    expect(device.prefsMap.get('yuh_last_signin')).toBeUndefined();
  });

  it('signs in with a phone number and a text code, starting with the country code', async () => {
    const api = fakeApi();
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en', yuh_country: 'NG' } });
    render(<App platform={device} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Phone number' }));
    const phone = screen.getByRole('textbox', { name: 'Phone number' }) as HTMLInputElement;
    expect(phone.value).toBe('+234 ');
    expect(screen.getByText(/Your country code is \+234/)).toBeTruthy();
    fireEvent.change(phone, { target: { value: '+234 801 234 5678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with phone number' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    expect(screen.getByText(/ending 78/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    expect(api.calls.find((c) => c.path === '/v1/auth/code/start')?.body).toMatchObject({ channel: 'phone', to: '+234 801 234 5678' });
    await waitFor(() => expect(device.prefsMap.get('yuh_last_signin')).toBe('phone'));
  });

  it("gets back in with a backup code from Can't sign in?", async () => {
    const api = fakeApi();
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en' } });
    render(<App platform={device} />);
    fireEvent.click((await screen.findAllByRole('button', { name: "Can't sign in?" }))[0]!);
    await screen.findByTestId('recover');
    fireEvent.click(screen.getByRole('radio', { name: /A backup code or my recovery code/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Email, phone number or username' }), { target: { value: 'ama' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Backup or recovery code' }), { target: { value: 'ABCD-EFGH' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    expect(api.calls.find((c) => c.path === '/v1/recover/code')?.body).toMatchObject({ identifier: 'ama', code: 'ABCD-EFGH' });
  });

  it('sends a new account to set up first, before the tabs', async () => {
    const api = fakeApi();
    api.newAccount = true;
    api.signedIn = true;
    const device = fakeDevice(api, { path: '/world', prefs: { yuh_lang: 'en', yuh_country: 'NG' } });
    render(<App platform={device} />);
    expect(await screen.findByText('Set up your account')).toBeTruthy();
    expect(screen.queryByTestId('tab-bar')).toBeNull();
  });

  it('Security: the checkup adds a phone with a code, and money waits for both contacts', async () => {
    const { api } = await signedInApp('/settings/security');
    expect(await screen.findByText(/Buying, gifts and payouts need both/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('fix-add-phone'));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Phone number' }), { target: { value: '+234 801 234 5678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send a code' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Added and confirmed.')).toBeTruthy();
    await screen.findByText('Phone: number ending 78');
    expect(screen.queryByText(/Buying, gifts and payouts need both/)).toBeNull();
    expect(api.calls.find((c) => c.path === '/v1/me/contacts/start')?.body).toMatchObject({ channel: 'phone' });
  });

  it("Security: a scanned QR code opens the request, and approving asks Confirm it's you", async () => {
    const api = fakeApi();
    api.signedIn = true;
    const device = fakeDevice(api, { path: '/settings/security', prefs: { yuh_lang: 'en', yuh_country: 'NG' } });
    device.hash = { approve: 'apr_1', code: '482913' };
    api.security = { ...api.security, password: { set: true, setAt: '2026-12-01T10:00:00.000Z' } };
    render(<App platform={device} />);
    const code = (await screen.findByRole('textbox', { name: 'Code shown on that device' })) as HTMLInputElement;
    expect(code.value).toBe('482913');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText("Confirm it's you")).toBeTruthy();
    fireEvent.change(await screen.findByTestId('confirm-password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Approved.')).toBeTruthy();
    const sent = api.calls.filter((c) => c.path === '/v1/me/approvals/apr_1');
    expect(sent.at(-1)?.body).toMatchObject({ code: '482913', via: 'qr' });
    expect(sent).toHaveLength(2);
  });

  it('asks for the two-step check (2FA) after the code, then trusts this device for next time', async () => {
    const api = fakeApi();
    api.twoStepOn = true;
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en' } });
    render(<App platform={device} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Email' }), { target: { value: 'ama@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with email' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const second = await screen.findByRole('textbox', { name: 'Code from your authenticator app' });
    expect(screen.getByText("We won't ask again on this device for 30 days.")).toBeTruthy();
    fireEvent.change(second, { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/Codes change every 30 seconds/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Code from your authenticator app' }), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    expect(device.prefsMap.get('yuh_trusted_device')).toBe('trusted-1');
    expect(api.calls.filter((c) => c.path === '/v1/auth/two-step').at(-1)?.body).toMatchObject({ ticket: 'tsk_1', code: '654321' });
  });

  it('sends the trusted-device note, but never from a shared phone', async () => {
    const api = fakeApi();
    api.twoStepOn = true;
    const device = fakeDevice(api, { prefs: { yuh_lang: 'en', yuh_trusted_device: 'trusted-1' } });
    render(<App platform={device} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Email' }), { target: { value: 'ama@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with email' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '6-digit code' }), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByTestId('tab-bar');
    expect(api.calls.filter((c) => c.path === '/v1/auth/code/finish').at(-1)?.body).toMatchObject({ trust: 'trusted-1' });
  });

  it("Confirm it's you always shows passkey, password and 2FA, and a code only while none is set up", async () => {
    const { api } = await signedInApp('/settings/security');
    fireEvent.click(await screen.findByTestId('two-step-app-start'));
    await screen.findByTestId('confirm-sheet');
    for (const name of ['Passkey', 'Password', 'Two-step check (2FA)']) expect(screen.getByRole('radio', { name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}\\. Not set up yet$`) })).toBeTruthy();
    expect(screen.getByTestId('confirm-codes')).toBeTruthy();
    // Nothing is ticked while nothing is set up; tapping one says how to set it up.
    expect(screen.getAllByRole('radio').every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    fireEvent.click(screen.getByTestId('confirm-way-two-step'));
    expect(await screen.findByTestId('confirm-two-step-none-go')).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByTestId('confirm-cancel')));
    expect(screen.queryByTestId('confirm-sheet')).toBeNull();
    // With a password set, the code goes away and the password is the first choice.
    api.security = { ...api.security, password: { set: true, setAt: '2026-12-01T10:00:00.000Z' } };
    fireEvent.click(await screen.findByTestId('two-step-app-start'));
    await screen.findByTestId('confirm-password');
    expect(screen.queryByTestId('confirm-codes')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Password' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.change(screen.getByTestId('confirm-password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    // Then the authenticator app is set up with its QR code, or the key typed by hand.
    expect(await screen.findByTestId('two-step-setup')).toBeTruthy();
    expect(screen.getByTestId('two-step-secret').textContent).toBe('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
    fireEvent.change(screen.getByRole('textbox', { name: 'Code from your authenticator app' }), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('The two-step check is on.')).toBeTruthy();
    expect(screen.getByText(/^On since .*2026$/)).toBeTruthy();
  });

  it('Security: "Someone else got into my account" signs out everywhere after one more tap', async () => {
    const { api } = await signedInApp('/settings/security');
    fireEvent.click(await screen.findByTestId('pause'));
    expect(api.frozen).toBe(false);
    await act(async () => fireEvent.click(screen.getByTestId('pause-confirm')));
    await screen.findByRole('textbox', { name: 'Email' });
    expect(api.frozen).toBe(true);
  });

  it('shows the keep-your-account-safe card on the profile, and Remind me in 90 days hides it', async () => {
    const api = fakeApi();
    api.signedIn = true;
    api.security = { ...api.security, reminder: { card: true, notify: false } };
    const device = fakeDevice(api, { path: '/profile', prefs: { yuh_lang: 'en', yuh_country: 'NG' } });
    render(<App platform={device} />);
    await screen.findByTestId('safe-reminder-card');
    fireEvent.click(screen.getByTestId('safe-snooze'));
    expect(screen.queryByTestId('safe-reminder-card')).toBeNull();
    expect(api.calls.find((c) => c.path === '/v1/me/security/reminder')?.body).toEqual({ what: 'snooze' });
  });

  it('gives case numbers places to wrap without changing them', () => {
    const n = caseNumber('cas_01JDX4Q2M8N5P6R7S8T9V0W1Y2');
    expect(n.replace(/\u200B/g, '')).toBe('cas_01JDX4Q2M8N5P6R7S8T9V0W1Y2');
    expect(n.split('\u200B').every((p) => p.length <= 7)).toBe(true);
  });

  it('opens where you left off, and Ctrl+K jumps to any screen by name (L16)', async () => {
    const api = fakeApi();
    api.signedIn = true;
    const device = fakeDevice(api, { path: '/', prefs: { yuh_lang: 'en', yuh_country: 'NG', yuh_last_place: JSON.stringify({ path: '/settings/display', at: Date.now() - 60_000 }) } });
    render(<App platform={device} />);
    await screen.findByTestId('screen-settings.display');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.change(await screen.findByLabelText('Screen name'), { target: { value: 'secur' } });
    fireEvent.click(await screen.findByTestId('jump-settings.security'));
    await screen.findByTestId('screen-settings.security');
    expect(screen.queryByTestId('jump')).toBeNull();
    expect(JSON.parse(device.prefsMap.get('yuh_last_place')!).path).toBe('/settings/security');
  });

  it('says plainly when a sign-in link has expired', async () => {
    const device = fakeDevice(fakeApi(), { path: '/signin' });
    device.hash = { token: 'old' };
    render(<App platform={device} />);
    expect(await screen.findByText('This sign-in link has expired or was already used. Ask for a new one.')).toBeTruthy();
  });

  it('shows outside sign-in results in plain words, and Google, Microsoft and Apple only where available', async () => {
    const api = fakeApi();
    api.outsideProviders = ['google'];
    const device = fakeDevice(api, { path: '/signin' });
    device.query = { outside: 'email-taken' };
    render(<App platform={device} />);
    expect(await screen.findByText(/This email already has a Yuhshi account/)).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue with Apple' })).toBeNull();
    expect(screen.getByText('or')).toBeTruthy();
  });

  it('opens signed in with no connection and keeps work on the device', async () => {
    const { device } = await signedInApp();
    cleanup();
    device.setConnection('offline');
    render(<App platform={device} />);
    await screen.findByTestId('tab-bar');
    expect(screen.getByTestId('banner-offline')).toBeTruthy();
  });

  it('shows each tab honestly: what will appear, and that the country is not open yet', async () => {
    await signedInApp();
    expect(await screen.findByText('Your passport to 195 countries')).toBeTruthy();
    expect(screen.getByText('Not open in Nigeria yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Phrasebook' }));
    expect(await screen.findByText('Your phrasebook')).toBeTruthy();
  });

  it('goes to Settings and back, with Back saying where it goes and the address following', async () => {
    const { device } = await signedInApp();
    fireEvent.click(screen.getByRole('tab', { name: 'Profile' }));
    fireEvent.click(await screen.findByRole('link', { name: /Settings/ }));
    fireEvent.click(await screen.findByRole('link', { name: /Storage/ }));
    await screen.findByText('Storage on this device');
    expect(device.pathNow).toBe('/settings/storage');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Settings' }));
    await waitFor(() => expect(device.pathNow).toBe('/settings'));
  });

  it('lists devices in Security and signs another one out', async () => {
    const { api } = await signedInApp('/settings/security');
    expect(await screen.findByText('Pixel 8')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(api.calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/ses_2')).toBe(true));
  });

  it('reports someone by username with a reason, hidden at once, saved first and sent', async () => {
    const { api } = await signedInApp('/settings/safety/report');
    fireEvent.click(await screen.findByRole('button', { name: 'Send report' }));
    expect(await screen.findByText('Add their username.')).toBeTruthy();
    expect(screen.getByText("Choose what's happening.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Who are you reporting?'), { target: { value: '@kofi.b' } });
    fireEvent.click(screen.getByTestId('report-why'));
    fireEvent.click(await screen.findByRole('radio', { name: /Someone may hurt themselves/ }));
    // The reasons sheet closes on a choice and the form shows the chosen reason.
    await waitFor(() => expect(screen.queryByTestId('report-reasons')).toBeNull());
    expect(screen.getByText('We look at this first, day and night.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByTestId('report-sent')).toBeTruthy();
    await waitFor(() => expect(api.ops.some((o) => o.type === 'report.filed')).toBe(true));
    const sent = api.calls.find((c) => c.path === '/v1/ops')!.body as { ops: Array<{ payload: Record<string, unknown> }> };
    expect(sent.ops[0]!.payload).toMatchObject({ subjectKind: 'person', username: 'kofi.b', reason: 'self-harm', alsoBlock: true });
  });

  it('lists blocked people and unblocks after a plain confirmation', async () => {
    const { api } = await signedInApp('/settings/safety/blocked');
    fireEvent.click(await screen.findByRole('button', { name: 'Unblock' }));
    expect(screen.getByText(/Unblock Kofi\? They'll be able to find and contact you again/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-unblock-usr_01JD3Z8K7Q2M4N5P6R7S8T9V0X'));
    await waitFor(() => expect(api.ops.some((o) => o.type === 'block.removed')).toBe(true));
    expect(await screen.findByText(/You haven't blocked anyone/)).toBeTruthy();
  });

  it('shows what happened to my reports and decisions about me, each with an appeal', async () => {
    const { api } = await signedInApp('/settings/safety/reports');
    expect(await screen.findByText(/We limited what they can do/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Appeal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send appeal' }));
    expect(await screen.findByText('Appeal sent. A different reviewer will look again.')).toBeTruthy();
    await waitFor(() => expect(api.ops.some((o) => o.type === 'appeal.filed')).toBe(true));
  });

  it('switches to Arabic, reading right to left, and back', async () => {
    const { device } = await signedInApp('/settings/language');
    fireEvent.click(await screen.findByRole('radio', { name: /العربية/ }));
    await waitFor(() => expect(device.langApplied.at(-1)).toEqual({ lang: 'ar', dir: 'rtl' }));
    expect(await screen.findByRole('tab', { name: 'العالم' })).toBeTruthy();
    expect(document.querySelector('[dir="rtl"]')).toBeTruthy();
  });

  it('never signs out over waiting work without a choice, and seals it when kept', async () => {
    const { api, device } = await signedInApp();
    await waitFor(() => expect(api.calls.some((c) => c.path === '/v1/me/lock-key')).toBe(true));
    device.setConnection('offline');
    const { Outbox } = await import('@yuhshi/sync');
    const box = new Outbox(device.store, { ownerId: api.user.userId, lite: false });
    await box.add({ type: 'phrase.saved', subject: 'phr_01JD3Z8K7Q2M4N5P6R7S8T9V0W', priority: 'essential', payload: { text: 'Akwaaba' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Profile' }));
    fireEvent.click(await screen.findByRole('link', { name: /Settings/ }));
    fireEvent.click(await screen.findByRole('link', { name: /Sign out/ }));
    const confirm = await screen.findByTestId('confirm-sign-out');
    await screen.findByText('1 change waiting');
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: /Keep it locked/ }));
    // On the web, signing out needs Yuhshi to remove the cookie: offline, nothing is touched.
    await act(async () => fireEvent.click(screen.getByTestId('confirm-sign-out')));
    expect(await screen.findByText(/Signing out needs a connection here/)).toBeTruthy();
    expect(JSON.stringify(await device.store.all('outbox'))).toContain('Akwaaba');
    // A phone signs out on the device itself, and seals the kept work with the key it already has.
    device.kind = 'native';
    await act(async () => fireEvent.click(screen.getByTestId('confirm-sign-out')));
    await screen.findByRole('textbox', { name: 'Email' });
    const raw = JSON.stringify(await device.store.all('outbox'));
    expect(raw).not.toContain('Akwaaba');
    expect(raw).toContain('"locked":true');
  });

  it('Quick hide covers Yuhshi at once with a neutral screen and clears nothing', async () => {
    const { device } = await signedInApp('/settings');
    fireEvent.click(screen.getByRole('button', { name: 'Quick hide' }));
    expect(screen.getByTestId('neutral-screen')).toBeTruthy();
    expect(device.title).toBe('New tab');
    expect(screen.queryByText('Yuhshi')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('link', { name: /Storage and privacy choices/ });
    await waitFor(() => expect(device.title).toBe('Settings · Yuhshi'));
    // Esc twice from a keyboard.
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('neutral-screen')).toBeTruthy();
    expect(device.prefsMap.get('yuh_country')).toBe('NG');
  });

  it('sets the names people see, checked on the device first', async () => {
    const { api } = await signedInApp('/profile/names');
    const display = await screen.findByLabelText('Name people see');
    fireEvent.change(display, { target: { value: 'call me +234 801 234 5678' } });
    fireEvent.change(screen.getByLabelText('Your real name'), { target: { value: 'Ama Mensah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save names' }));
    expect(await screen.findByText('Names cannot hold email addresses, web addresses or phone numbers.')).toBeTruthy();
    expect(api.calls.some((c) => c.method === 'POST' && c.path === '/v1/me/names')).toBe(false);
    fireEvent.change(display, { target: { value: 'Ama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save names' }));
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  it('chooses a username in the one handle box, with suggestions when it is taken', async () => {
    const { api } = await signedInApp('/profile/username');
    const box = await screen.findByLabelText('Your username');
    fireEvent.change(box, { target: { value: 'a' } });
    expect(await screen.findByText('Use at least 3 characters.')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'taken' } });
    expect(await screen.findByText('That username is taken. Try one of these.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '@taken_ng' }));
    await waitFor(() => expect(screen.getByTestId('handle-status').textContent).toBe('@taken_ng is free.'));
    fireEvent.click(screen.getByRole('button', { name: 'Use this username' }));
    expect(await screen.findByText('Your username is @taken_ng.')).toBeTruthy();
    expect(api.user.username).toBe('taken_ng');
  });

  it('clears my settings only, never waiting work or drafts, and links to what is kept', async () => {
    const { device, api } = await signedInApp('/settings/storage');
    const { Outbox } = await import('@yuhshi/sync');
    device.setConnection('offline');
    await new Outbox(device.store, { ownerId: api.user.userId, lite: false }).add({ type: 'phrase.saved', subject: 'phr_01JD3Z8K7Q2M4N5P6R7S8T9V0W', priority: 'essential' });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear my settings' }));
    fireEvent.click(screen.getByTestId('confirm-clear-settings'));
    expect(await screen.findByText('Your settings on this device are cleared.')).toBeTruthy();
    expect(device.prefsMap.has('yuh_country')).toBe(false);
    expect(device.prefsMap.has('yuh_lang')).toBe(false);
    expect(await device.store.all('outbox')).toHaveLength(1);
    expect(screen.getByText('What Yuhshi keeps and why')).toBeTruthy();
  });

  it('shows the footer with the live legal pages and the company line', async () => {
    await signedInApp('/settings');
    const footer = await screen.findByTestId('footer');
    expect(footer.textContent).toContain('Cookies');
    expect(footer.textContent).toContain('Privacy choices');
    expect(footer.textContent).toContain('CruxOmni Group');
    expect(footer.textContent).toContain('The world, person to person.');
  });
});

