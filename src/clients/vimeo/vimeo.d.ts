/**
 * Minimal ambient declarations for `@vimeo/vimeo` 3.0.3, which ships no
 * TypeScript types. Only the surface used by the adapter is declared.
 */
declare module '@vimeo/vimeo' {
  export interface VimeoRequestOptions {
    path: string;
    method?: string;
    hostname?: string;
    port?: number;
    query?: Record<string, unknown>;
    headers?: Record<string, string>;
    body?: unknown;
  }

  export interface VimeoRequestResult {
    statusCode?: number;
    body?: unknown;
    headers?: Record<string, string | string[] | undefined>;
  }

  export class Vimeo {
    constructor(clientId: string, clientSecret: string, accessToken?: string);
    request(options: string | VimeoRequestOptions): Promise<VimeoRequestResult>;
    upload(file: string, params?: Record<string, unknown>): Promise<string>;
    setAccessToken(accessToken: string): void;
  }
}
