import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

/** A stored passkey: only its public half ever reaches Yuhshi. */
export interface StoredPasskey {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports: string[];
}

/**
 * Passkeys (WebAuthn), Master Blueprint L4 and L17. Wrapped so tests can stand in for a phone;
 * production uses @simplewebauthn/server. User verification (face, fingerprint or PIN) is required.
 */
export interface WebAuthn {
  /** `securityKey`: a key for the two-step check (2FA), kept on the key itself, never a way in alone. */
  registrationOptions(input: { userId: string; userName: string; displayName: string; exclude: StoredPasskey[]; securityKey?: boolean }): Promise<{ challenge: string; options: unknown }>;
  verifyRegistration(input: { response: unknown; expectedChallenge: string; securityKey?: boolean }): Promise<StoredPasskey | null>;
  /** `allow`: only these credentials (the account's security keys during the two-step check). */
  authenticationOptions(input?: { allow?: StoredPasskey[] }): Promise<{ challenge: string; options: unknown }>;
  verifyAuthentication(input: { response: unknown; expectedChallenge: string; passkey: StoredPasskey; securityKey?: boolean }): Promise<{ newCounter: number } | null>;
}

const b64u = {
  encode: (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  decode: (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};

export function realWebAuthn(config: { rpId: string; rpName: string; origins: string[] }): WebAuthn {
  return {
    async registrationOptions({ userId, userName, displayName, exclude, securityKey }) {
      const options = await generateRegistrationOptions({
        rpName: config.rpName,
        rpID: config.rpId,
        userID: new TextEncoder().encode(userId),
        userName,
        userDisplayName: displayName,
        attestationType: 'none',
        excludeCredentials: exclude.map((p) => ({ id: p.id, transports: p.transports as never })),
        authenticatorSelection: securityKey
          ? { authenticatorAttachment: 'cross-platform', residentKey: 'discouraged', userVerification: 'preferred' }
          : { residentKey: 'required', userVerification: 'required' },
      });
      return { challenge: options.challenge, options };
    },
    async verifyRegistration({ response, expectedChallenge, securityKey }) {
      try {
        const result = await verifyRegistrationResponse({
          response: response as never,
          expectedChallenge,
          expectedOrigin: config.origins,
          expectedRPID: config.rpId,
          requireUserVerification: !securityKey,
        });
        if (!result.verified || !result.registrationInfo) return null;
        const c = result.registrationInfo.credential;
        return { id: c.id, publicKey: b64u.encode(c.publicKey), counter: c.counter, transports: (c.transports ?? []) as string[] };
      } catch {
        return null;
      }
    },
    async authenticationOptions(input) {
      const allow = input?.allow ?? [];
      const options = await generateAuthenticationOptions({
        rpID: config.rpId,
        userVerification: allow.length ? 'preferred' : 'required',
        allowCredentials: allow.map((p) => ({ id: p.id, transports: p.transports as never })),
      });
      return { challenge: options.challenge, options };
    },
    async verifyAuthentication({ response, expectedChallenge, passkey, securityKey }) {
      try {
        const result = await verifyAuthenticationResponse({
          response: response as never,
          expectedChallenge,
          expectedOrigin: config.origins,
          expectedRPID: config.rpId,
          credential: { id: passkey.id, publicKey: b64u.decode(passkey.publicKey), counter: passkey.counter, transports: passkey.transports as never },
          requireUserVerification: !securityKey,
        });
        return result.verified ? { newCounter: result.authenticationInfo.newCounter } : null;
      } catch {
        return null;
      }
    },
  };
}
