import type { Credentials } from './types.ts';

/** Minimal credential provider. Callers can implement a vault/pass backend. */
export interface CredentialProvider {
  get(ref: string): Promise<Credentials>;
}

export function envCredentials(prefix = 'SOCIAL_MEDIUM'): CredentialProvider {
  return {
    async get(ref) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && key.startsWith(`${prefix}_${ref}_`)) {
          out[key.slice(`${prefix}_${ref}_`.length).toLowerCase()] = value;
        }
      }
      return out;
    },
  };
}
