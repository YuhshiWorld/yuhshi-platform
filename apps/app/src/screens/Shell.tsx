/**
 * The signed-in app: five tabs with a history each, Back that always has somewhere to go, the Android
 * back button, and on the web an address for every screen (reload, share and the browser's Back all work).
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { BackHandler, Platform as RNPlatform, View } from 'react-native';
import { useTheme } from '@yuhshi/ui';
import { space } from '@yuhshi/tokens';
import type { WordKey } from '@yuhshi/i18n';
import { useApp } from '../context';
import { back as goBack, current, initialNav, keepsPlace, navForPath, open, placeToReturn, screen, screenForPath, switchTab, TABS, type NavState, type Tab } from '../nav';
import { JumpTo, useJumpKeys } from '../components/JumpTo';
import { EditorHost } from '../create/host';
import { StageHost } from '../stage';
import { VideoEditorHost } from '../create/video/host';
import { ConnectionBanner, Padded, TabBar, TopBar, useWide } from '../components/Chrome';
import { TabHome } from './TabHome';
import { Profile } from './Profile';
import { NotFound } from './NotFound';
import { Page } from '../components/Chrome';
import { Waiting } from '@yuhshi/ui';
import { onConfirmSetUp } from '../components/Confirm';

// Screens beyond the tab homes load when first opened, so the first screen downloads less (route budget, L16).
// The Yuhshi and World tabs carry the photo and voice tools, so they load only when opened.
const YuhshiHome = lazy(() => import('./Yuhshi').then((m) => ({ default: m.YuhshiHome })));
const WorldHome = lazy(() => import('./Yuhshi').then((m) => ({ default: m.WorldHome })));
const DiscoverHome = lazy(() => import('./Discover').then((m) => ({ default: m.DiscoverHome })));
const PostVideo = lazy(() => import('./Discover').then((m) => ({ default: m.PostVideo })));
const MyVideos = lazy(() => import('./Discover').then((m) => ({ default: m.MyVideos })));
const VideoSettings = lazy(() => import('./Discover').then((m) => ({ default: m.VideoSettings })));
const Settings = lazy(() => import('./Settings').then((m) => ({ default: m.Settings })));
const Display = lazy(() => import('./Display').then((m) => ({ default: m.Display })));
const Security = lazy(() => import('./Security').then((m) => ({ default: m.Security })));
const SafetyHub = lazy(() => import('./Safety').then((m) => ({ default: m.Safety })));
const ReportSomeone = lazy(() => import('./Safety').then((m) => ({ default: m.ReportSomeone })));
const BlockedPeople = lazy(() => import('./Safety').then((m) => ({ default: m.BlockedPeople })));
const MyReports = lazy(() => import('./Safety').then((m) => ({ default: m.MyReports })));
const DecisionsAboutMe = lazy(() => import('./Safety').then((m) => ({ default: m.DecisionsAboutMe })));
const GetHelpNow = lazy(() => import('./Help').then((m) => ({ default: m.GetHelpNow })));
const AgeCheck = lazy(() => import('./Help').then((m) => ({ default: m.AgeCheck })));
const PictureScreen = lazy(() => import('./Picture').then((m) => ({ default: m.PictureScreen })));
const LegalNoticeScreen = lazy(() => import('./Legal').then((m) => ({ default: m.LegalNoticeScreen })));
const CoverScreen = lazy(() => import('./Picture').then((m) => ({ default: m.CoverScreen })));
const AvatarMaker = lazy(() => import('./Picture').then((m) => ({ default: m.AvatarMaker })));
const Storage = lazy(() => import('./Storage').then((m) => ({ default: m.Storage })));
const SignOut = lazy(() => import('./SignOut').then((m) => ({ default: m.SignOut })));
const LanguageCountry = lazy(() => import('./LanguageCountry').then((m) => ({ default: m.LanguageCountry })));
const Names = lazy(() => import('./Names').then((m) => ({ default: m.Names })));
const Username = lazy(() => import('./Username').then((m) => ({ default: m.Username })));

export interface Navigate {
  open(id: string): void;
  back(): void;
  /** Goes to another tab's home, e.g. "Start a Yuhshi" at the end of a video set. */
  switchTo(tab: Tab): void;
}

const TITLE_KEYS: Record<string, WordKey> = {
  'tab.world': 'tabs.world',
  'tab.discover': 'tabs.discover',
  'tab.yuhshi': 'tabs.yuhshi',
  'tab.phrasebook': 'tabs.phrasebook',
  'tab.profile': 'tabs.profile',
  'discover.post': 'video.post',
  'discover.mine': 'video.mine',
  settings: 'settings.title',
  'settings.video': 'video.settings',
  'settings.language': 'settings.language',
  'settings.display': 'settings.appearance',
  'settings.security': 'settings.security',
  'settings.storage': 'settings.storage',
  'settings.safety': 'safety.title',
  'settings.safety.report': 'safety.report',
  'settings.safety.blocked': 'safety.blocked',
  'settings.safety.reports': 'safety.myReports',
  'settings.safety.decisions': 'safety.decisions',
  'settings.safety.legal': 'legal.title',
  'settings.safety.help': 'help.title',
  'settings.age-check': 'age.title',
  'settings.sign-out': 'signOut.title',
  'profile.names': 'names.title',
  'profile.username': 'username.title',
  'profile.picture': 'picture.title',
  'profile.avatar': 'avatar.title',
  'profile.cover': 'cover.title',
};

function body(id: string, nav: Navigate): ReactNode {
  switch (id) {
    case 'tab.world':
      return <WorldHome nav={nav} />;
    case 'tab.yuhshi':
      return <YuhshiHome nav={nav} />;
    case 'tab.discover':
      return <DiscoverHome nav={nav} />;
    case 'discover.post':
      return <PostVideo nav={nav} />;
    case 'discover.mine':
      return <MyVideos nav={nav} />;
    case 'settings.video':
      return <VideoSettings />;
    case 'tab.phrasebook':
      return <TabHome tab={id.slice(4) as Exclude<Tab, 'profile'>} />;
    case 'tab.profile':
      return <Profile nav={nav} />;
    case 'settings':
      return <Settings nav={nav} />;
    case 'settings.language':
      return (
        <Page testID="screen-settings.language">
          <LanguageCountry />
        </Page>
      );
    case 'settings.display':
      return <Display />;
    case 'settings.security':
      return <Security />;
    case 'settings.storage':
      return <Storage />;
    case 'settings.safety':
      return <SafetyHub nav={nav} />;
    case 'settings.safety.report':
      return <ReportSomeone nav={nav} />;
    case 'settings.safety.blocked':
      return <BlockedPeople />;
    case 'settings.safety.reports':
      return <MyReports />;
    case 'settings.safety.decisions':
      return <DecisionsAboutMe />;
    case 'settings.safety.legal':
      return <LegalNoticeScreen />;
    case 'settings.safety.help':
      return <GetHelpNow nav={nav} />;
    case 'settings.age-check':
      return <AgeCheck />;
    case 'settings.sign-out':
      return <SignOut nav={nav} />;
    case 'profile.names':
      return <Names nav={nav} />;
    case 'profile.username':
      return <Username nav={nav} />;
    case 'profile.picture':
      return <PictureScreen nav={nav} />;
    case 'profile.avatar':
      return <AvatarMaker nav={nav} />;
    case 'profile.cover':
      return <CoverScreen />;
    default:
      return null;
  }
}

export function Shell() {
  const { w, platform, setHidden, hidden } = useApp();
  const { colors } = useTheme();
  const wide = useWide();
  const [notFound, setNotFound] = useState(() => platform.kind === 'web' && !screenForPath(platform.location.path()));
  const [state, setState] = useState<NavState>(() => {
    // Continue where you left off: only when Yuhshi opens at its start, never over a link or typed address.
    const path = platform.location.path();
    const atStart = path === '/' || path === '/world' || path.startsWith('/signin');
    return (atStart ? placeToReturn(platform.prefs.get('yuh_last_place'), Date.now()) : null) ?? navForPath(path) ?? initialNav();
  });
  const [jumping, setJumping] = useState(false);
  // While the photo editor is open, it is the whole screen: the tabs step aside so nothing behind it can be reached.
  const [editingPhoto, setEditingPhoto] = useState(false);
  const [editingVideo, setEditingVideo] = useState(false);
  const [staged, setStaged] = useState(false);
  const editing = editingPhoto || editingVideo || staged;
  const openJump = useCallback(() => setJumping(true), []);
  useJumpKeys(openJump);
  const visited = useRef(new Set<Tab>([state.tab]));
  // Back inside the app replaces the address instead of adding one, so the browser's Back stays honest.
  const replaceNext = useRef(false);
  visited.current.add(state.tab);

  // Keep the address bar in step with the screen (web).
  const here = current(state);
  // Page head: the browser tab says which screen this is (signed-in screens are never indexed).
  useEffect(() => {
    platform.setTitle(notFound ? `${w.t('notFound.title')} · Yuhshi` : `${w.t(TITLE_KEYS[here]!)} · Yuhshi`);
  }, [here, notFound, platform, w, hidden]);
  useEffect(() => {
    if (notFound) return;
    const path = screen(here).path;
    if (platform.location.path() !== path) {
      if (replaceNext.current) platform.location.replace(path);
      else platform.location.push(path);
    }
    replaceNext.current = false;
  }, [here, notFound, platform]);

  // Keep the place for a short while (registers/navigation.v1.json "continue"; storage item yuh_last_place).
  useEffect(() => {
    if (notFound) return;
    if (keepsPlace(here)) platform.prefs.set('yuh_last_place', JSON.stringify({ path: screen(here).path, at: Date.now() }));
    else platform.prefs.remove('yuh_last_place');
  }, [here, notFound, platform]);

  // The browser's Back and Forward.
  useEffect(
    () =>
      platform.location.onPop(() => {
        const path = platform.location.path();
        const s = screenForPath(path);
        if (!s?.tab) return setNotFound(true);
        setNotFound(false);
        setState((old) => open({ ...old, tab: s.tab! }, s.id));
      }),
    [platform],
  );

  const nav: Navigate = {
    open: (id) => setState((old) => open(old, id)),
    back: () => {
      replaceNext.current = true;
      setState((old) => goBack(old) ?? old);
    },
    switchTo: (t) => chooseTab(t),
  };

  // "Set up in Security" from the Confirm it's you sheet.
  useEffect(() => {
    onConfirmSetUp(() => setState((old) => open(old, 'settings.security')));
    return () => onConfirmSetUp(null);
  }, []);

  // Android's back button: one step up the tab's history; at a tab home the system takes over.
  const onHardwareBack = useCallback(() => {
    const prev = goBack(state);
    if (!prev) return false;
    replaceNext.current = true;
    setState(prev);
    return true;
  }, [state]);
  useEffect(() => {
    if (RNPlatform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', onHardwareBack);
    return () => sub.remove();
  }, [onHardwareBack]);

  const chooseTab = (t: Tab) => {
    setNotFound(false);
    setState((old) => switchTab(old, t));
  };

  function frame(tab: Tab) {
    const stack = state.stacks[tab];
    const id = stack[stack.length - 1]!;
    const parentId = stack.length > 1 ? stack[stack.length - 2]! : null;
    const title = w.t(TITLE_KEYS[id]!);
    const backTo = parentId ? w.t('common.backTo', { screen: w.t(TITLE_KEYS[parentId]!) }) : null;
    const visible = tab === state.tab && !notFound;
    return (
      // Each tab keeps its top screen alive, so switching back restores scroll and choices.
      <View key={tab} style={{ flex: 1, display: visible ? 'flex' : 'none' }} aria-hidden={!visible} testID={visible ? `screen-${id}` : undefined}>
        <TopBar
          title={title}
          back={backTo ? { label: backTo, onPress: nav.back } : undefined}
          onSync={() => nav.open('settings.storage')}
          onQuickHide={() => setHidden(true)}
          crumbs={stack.map((sid, i) => ({
            label: w.t(TITLE_KEYS[sid]!),
            ...(i < stack.length - 1
              ? {
                  onPress: () => {
                    replaceNext.current = true;
                    setState((old) => ({ ...old, stacks: { ...old.stacks, [tab]: stack.slice(0, i + 1) } }));
                  },
                }
              : {}),
          }))}
        />
        <ConnectionBannerSlot />
        <View style={{ flex: 1 }}>
          <Suspense fallback={<LoadingScreen />}>{body(id, nav)}</Suspense>
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, flexDirection: wide ? 'row' : 'column-reverse', backgroundColor: colors.background.main }}>
      {editing ? null : <TabBar tabs={TABS} active={state.tab} onChoose={chooseTab} />}
      <View style={{ flex: 1 }} accessibilityRole="main" role="main" aria-hidden={staged}>
        {notFound ? <NotFound onHome={() => chooseTab('world')} onBack={() => { setNotFound(false); }} /> : null}
        {TABS.filter((t) => visited.current.has(t)).map(frame)}
        {jumping ? (
          <JumpTo
            titles={TITLE_KEYS}
            onClose={() => setJumping(false)}
            onGo={(id) => {
              setJumping(false);
              setNotFound(false);
              const s = screen(id);
              if (s.tab) setState((old) => open({ ...old, tab: s.tab! }, id));
            }}
          />
        ) : null}
      </View>
      {/* The photo and video editors cover the whole app, tab bar included, until Done or Cancel. */}
      <StageHost onOpen={setStaged} />
      <EditorHost onOpen={setEditingPhoto} />
      <VideoEditorHost onOpen={setEditingVideo} />
    </View>
  );
}

function LoadingScreen() {
  const { w } = useApp();
  return <Waiting label={w.t('common.loading')} longerLabel={w.t('common.takingLonger')} />;
}

function ConnectionBannerSlot() {
  const { snap } = useApp();
  if (snap.connection === 'online') return null;
  return (
    <View style={{ paddingTop: space.md }}>
      <Padded>
        <ConnectionBanner />
      </Padded>
    </View>
  );
}
