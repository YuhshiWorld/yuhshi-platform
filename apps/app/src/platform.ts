/**
 * What the app needs from the device, web version (app.yuhshi.com). Phones and Lite use
 * platform.native.ts with the same shape; Metro picks the right file for each platform.
 *
 * Everything kept here is listed in registers/storage.v1.json (L15): yuh_lang, yuh_country, yuh_prefs and
 * yuh_last_signin in local storage, yuhshi.db in IndexedDB. The web session is the __Host- cookie, which
 * script cannot read, so the web never holds a session token.
 */
import type { ConnectionMode } from '@yuhshi/contracts';
import { connectionMode, IdbStore, MemoryStore, type LocalStore } from '@yuhshi/sync';

export type PrefName = 'yuh_lang' | 'yuh_country' | 'yuh_prefs' | 'yuh_last_signin' | 'yuh_last_place' | 'yuh_recovery_wait' | 'yuh_trusted_device';

export interface Platform {
  kind: 'web' | 'native';
  /** Small settings kept on the device (local storage on the web, SQLite key-value on phones). */
  prefs: { get(name: PrefName): string | null; set(name: PrefName, value: string): void; remove(name: PrefName): void };
  /** The session token on phones (secure store, yuh_session). Always null on the web, which uses the cookie. */
  session: { get(): Promise<string | null>; set(token: string): Promise<void>; clear(): Promise<void> };
  openStore(): Promise<LocalStore>;
  /** '' on the web (same origin: app.yuhshi.com/v1/...); the full address on phones. */
  apiBase: string;
  fetch: typeof fetch;
  preferredLanguages(): string[];
  /** The device's region, used only to suggest a country before the person chooses one. */
  region(): string | null;
  /** Phones with little memory or data saver on: Lite mode when set to Automatic (L9). */
  lowMemory(): boolean;
  connection(): ConnectionMode;
  /** On mobile data (or the phone's data saver): videos follow the Data Saver rules (L28). Unknown counts as not. */
  meteredData(): boolean;
  onConnectionChange(cb: () => void): () => void;
  deviceName(): string;
  /** Applies the language to the page (lang and dir) or, on phones, to the native layout direction. Returns true when a restart is needed. */
  applyLanguage(lang: string, dir: 'ltr' | 'rtl'): boolean;
  restart(): void;
  passkeysSupported(): boolean;
  /** Address bar (web only): screens get real addresses so links, Back and reload all work. */
  location: {
    path(): string;
    push(path: string): void;
    replace(path: string): void;
    onPop(cb: () => void): () => void;
    /** Reads and removes "#token=…" or "#confirm=…" so a sign-in link can't be reused from history. */
    takeHash(): Record<string, string>;
    /** Reads and removes "?outside=…" left by the outside sign-in return. */
    takeQuery(name: string): string | null;
    open(url: string): void;
  };
  /** Search engines must never index signed-in screens. */
  noindex(): void;
  /** The browser tab's title (page head); nothing on phones. */
  setTitle(title: string): void;
}

const ls = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

interface NavigatorWithMemory extends Navigator {
  deviceMemory?: number;
  connection?: { saveData?: boolean; effectiveType?: string; type?: string; addEventListener?: (e: string, cb: () => void) => void; removeEventListener?: (e: string, cb: () => void) => void };
}

export const platform: Platform = {
  kind: 'web',
  prefs: {
    get: (name) => ls()?.getItem(name) ?? null,
    set: (name, value) => {
      try {
        ls()?.setItem(name, value);
      } catch {
        // Storage full or blocked: the setting lasts for this visit only.
      }
    },
    remove: (name) => {
      try {
        ls()?.removeItem(name);
      } catch {
        // Nothing to remove.
      }
    },
  },
  session: { get: async () => null, set: async () => {}, clear: async () => {} },
  async openStore() {
    try {
      return await IdbStore.open();
    } catch {
      // Private browsing without IndexedDB: work for this visit only, and say so in Storage.
      return new MemoryStore();
    }
  },
  apiBase: '',
  fetch: (...args) => fetch(...args),
  preferredLanguages: () => (typeof navigator === 'undefined' ? [] : [...(navigator.languages ?? [navigator.language])]),
  region: () => {
    try {
      return new Intl.Locale(navigator.language).maximize().region ?? null;
    } catch {
      return null;
    }
  },
  lowMemory: () => {
    if (typeof navigator === 'undefined') return false;
    const n = navigator as NavigatorWithMemory;
    return (n.deviceMemory !== undefined && n.deviceMemory <= 1) || n.connection?.saveData === true;
  },
  connection: () => connectionMode(),
  meteredData: () => {
    if (typeof navigator === 'undefined') return false;
    const c = (navigator as NavigatorWithMemory).connection;
    return c?.type === 'cellular' || c?.saveData === true;
  },
  onConnectionChange(cb) {
    if (typeof window === 'undefined') return () => {};
    const c = (navigator as NavigatorWithMemory).connection;
    window.addEventListener('online', cb);
    window.addEventListener('offline', cb);
    c?.addEventListener?.('change', cb);
    return () => {
      window.removeEventListener('online', cb);
      window.removeEventListener('offline', cb);
      c?.removeEventListener?.('change', cb);
    };
  },
  deviceName: () => {
    if (typeof navigator === 'undefined') return 'Web browser';
    const ua = navigator.userAgent;
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Web browser';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
    return os ? `${browser} on ${os}` : browser;
  },
  applyLanguage(lang, dir) {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
      document.documentElement.dir = dir;
    }
    return false;
  },
  restart: () => window.location.reload(),
  passkeysSupported: () => typeof window !== 'undefined' && 'PublicKeyCredential' in window,
  location: {
    path: () => (typeof window === 'undefined' ? '/' : window.location.pathname),
    push: (path) => window.history.pushState(null, '', path),
    replace: (path) => window.history.replaceState(null, '', path),
    onPop(cb) {
      window.addEventListener('popstate', cb);
      return () => window.removeEventListener('popstate', cb);
    },
    takeHash() {
      if (typeof window === 'undefined' || !window.location.hash) return {};
      const out = Object.fromEntries(new URLSearchParams(window.location.hash.slice(1)));
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      return out;
    },
    takeQuery(name) {
      if (typeof window === 'undefined') return null;
      const url = new URL(window.location.href);
      const v = url.searchParams.get(name);
      if (v === null) return null;
      url.searchParams.delete(name);
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      return v;
    },
    open: (url) => window.location.assign(url),
  },
  setTitle(title) {
    if (typeof document !== 'undefined') document.title = title;
  },
  noindex() {
    if (typeof document === 'undefined' || document.querySelector('meta[name="robots"]')) return;
    const m = document.createElement('meta');
    m.name = 'robots';
    m.content = 'noindex, nofollow';
    document.head.appendChild(m);
  },
};
