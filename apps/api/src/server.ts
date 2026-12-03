import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { API_VERSION, apiError, errorCodes, type ApiError, type ErrorCode } from '@yuhshi/contracts';
import type { Db } from '@yuhshi/db';
import { MemoryFileStore, MemoryVault, type Fetch, type FileStore, type Providers, type SecretVault } from '@yuhshi/providers';
import { identityModule } from './modules/identity';
import { platformModule } from './modules/platform';
import { safetyModule } from './modules/safety';
import { syncModule } from './modules/sync';
import { usernamesModule } from './modules/usernames';
import { ageModule } from './modules/age';
import { givingModule } from './modules/giving';
import { photosModule } from './modules/photos';
import { picturesModule } from './modules/pictures';
import { namesModule } from './modules/names';
import { connectionsModule } from './modules/connections';
import { passkeysModule } from './modules/passkeys';
import { securityModule } from './modules/security';
import { twoStepModule } from './modules/two-step';
import { recoveryModule } from './modules/recovery';
import { TextUnavailable } from './modules/security';
import { outsideModule } from './modules/outside';
import { expireMedia, mediaModule } from './modules/media';
import { rescanPhotos } from './modules/photos';
import { caseTimers, casesModule } from './modules/cases';
import { exchangesModule, expireExchanges, pairExchanges } from './modules/exchanges';
import { checkVideos } from './modules/videos';
import { checkVideoPosts, postsModule } from './modules/posts';

/** Scheduled work the API runs (hourly in production; tests call it directly). */
export interface YuhshiJobs {
  expireMedia(): Promise<{ removed: number; bytes: number }>;
  /** Pictures still Checking because the scan service did not answer are scanned again (every minute). */
  rescanPhotos(): Promise<{ scanned: number; waiting: number }>;
  /** Counter-notice waits, withheld photos and case keeping periods (hourly). */
  caseTimers(): Promise<{ restored: number; deleted: number }>;
  /** Pairs people who both asked for a Yuhshi, oldest first (every minute). */
  pairExchanges(): Promise<{ paired: number }>;
  /** Ends requests and exchanges past their time and removes turn words after 90 days (hourly). */
  expireExchanges(): Promise<{ ended: number; wordsRemoved: number }>;
  /** Video turns still Checking: frames sampled and scanned (every few seconds). */
  checkVideos(): Promise<{ checked: number; waiting: number }>;
  checkVideoPosts(): Promise<{ checked: number; waiting: number }>;
}

declare module 'fastify' {
  interface FastifyInstance {
    jobs: YuhshiJobs;
  }
}
import type { HttpFetch } from './oidc';
import { realWebAuthn, type WebAuthn } from './webauthn';

export interface AppOptions {
  db: Db;
  providers: Providers;
  /** Where people open links from emails, e.g. https://yuhshi.com */
  siteOrigin: string;
  now?: () => Date;
  logger?: boolean;
  /** Where partner keys are kept (Google Secret Manager in production). */
  vault?: SecretVault;
  /** Owner accounts that can open the private side before any staff exist. */
  ownerUserIds?: string[];
  /** For "Test connection" calls to partners. */
  fetch?: Fetch;
  /** Passkeys; production uses @simplewebauthn/server for yuhshi.com. */
  webauthn?: WebAuthn;
  /** Which partner keys this server uses from the vault: test (sandbox) or live. */
  environment?: 'test' | 'live';
  /** Full HTTP for sign-in partners (Google, Microsoft, Apple); tests pass a fake. */
  httpFetch?: HttpFetch;
  /** Media file storage (Cloudflare R2 in production). */
  files?: FileStore;
}

export interface AppContext extends Required<Omit<AppOptions, 'logger'>> {}

/** Sends a plain-words error (contracts api.ts) with the right status code. */
export function fail(reply: FastifyReply, code: ErrorCode, message: string, extra: { field?: string; retryAfter?: number } = {}) {
  const body: ApiError = apiError(code, message, extra);
  return reply.status(errorCodes[code].status).send(body);
}

/**
 * The Yuhshi API: one modular monolith (Technical Architecture). Each module registers its
 * own routes; modules talk through the event log, never through each other's tables.
 */
export async function buildServer(opts: AppOptions): Promise<FastifyInstance> {
  // Logs keep only the path: sign-in codes, states and tokens in query strings never reach a log (L21, G5).
  const app = Fastify({
    logger: opts.logger ? { serializers: { req: (r: { method: string; url: string }) => ({ method: r.method, path: r.url.split('?')[0] }) } } : false,
    bodyLimit: 256 * 1024,
  });
  const ctx: AppContext = {
    db: opts.db,
    providers: opts.providers,
    siteOrigin: opts.siteOrigin,
    now: opts.now ?? (() => new Date()),
    vault: opts.vault ?? new MemoryVault(),
    ownerUserIds: opts.ownerUserIds ?? [],
    fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
    environment: opts.environment ?? 'test',
    httpFetch: opts.httpFetch ?? ((url, init) => fetch(url, init)),
    files: opts.files ?? new MemoryFileStore(),
    webauthn:
      opts.webauthn ??
      (() => {
        const host = new URL(opts.siteOrigin).hostname;
        return realWebAuthn({ rpId: host, rpName: 'Yuhshi', origins: [opts.siteOrigin, `https://app.${host}`] });
      })(),
  };

  app.addHook('onSend', async (_req, reply) => {
    reply.header('Yuhshi-Api-Version', API_VERSION);
    reply.header('Cache-Control', 'no-store');
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err.validation || err.statusCode === 400) return fail(reply, 'invalid', 'Something in the request is not right. Check it and try again.');
    if (err.statusCode === 413) return fail(reply, 'invalid', 'That is too large to send in one go.');
    if (err.name === 'TextUnavailable' || err instanceof TextUnavailable) {
      app.log.warn({ cause: String((err as TextUnavailable).cause) }, 'text message not sent');
      return fail(reply, 'unavailable', "We couldn't send a text message to that number right now. Use your email instead, or try again later.");
    }
    app.log.error(err);
    return fail(reply, 'internal', 'Something went wrong on our side. Please try again.');
  });
  app.setNotFoundHandler((_req, reply) => fail(reply, 'notFound', 'There is nothing here.'));

  await app.register(platformModule(ctx));
  await app.register(identityModule(ctx));
  await app.register(passkeysModule(ctx));
  await app.register(securityModule(ctx));
  await app.register(twoStepModule(ctx));
  await app.register(recoveryModule(ctx));
  await app.register(outsideModule(ctx));
  await app.register(mediaModule(ctx));
  await app.register(usernamesModule(ctx));
  await app.register(ageModule(ctx));
  await app.register(namesModule(ctx));
  await app.register(syncModule(ctx));
  await app.register(connectionsModule(ctx));
  await app.register(safetyModule(ctx));
  await app.register(givingModule(ctx));
  await app.register(photosModule(ctx));
  await app.register(picturesModule(ctx));
  await app.register(casesModule(ctx));
  await app.register(exchangesModule(ctx));
  await app.register(postsModule(ctx));
  app.decorate('jobs', { expireMedia: () => expireMedia(ctx), rescanPhotos: () => rescanPhotos(ctx), caseTimers: () => caseTimers(ctx), pairExchanges: () => pairExchanges(ctx), expireExchanges: () => expireExchanges(ctx), checkVideos: () => checkVideos(ctx), checkVideoPosts: () => checkVideoPosts(ctx) } satisfies YuhshiJobs);
  return app;
}
