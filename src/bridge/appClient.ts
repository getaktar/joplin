import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

import type { HttpClient } from '../s3/client.ts';

/**
 * The Aktar app's local API on this computer (Mac 0.18.0 / Windows 0.11.0
 * and later), the same one the CLI and the Raycast extension use. Aktar
 * keeps the storage keys; this only sends files to it on 127.0.0.1.
 *
 * The local API turns away anything that looks like a web page (an Origin
 * header), so the HTTP client handed in has to send requests the way a
 * program does, not the way a browser page does.
 */

export const DEFAULT_PORT = 47913;
const HELLO_PREFIX = 'aktar-hello-v1:';
const REQUEST_TIMEOUT_MS = 30_000;

export interface AppConnection {
  port: number;
  token: string;
}

export interface AppStatus {
  app: string;
  version: string;
  apiVersion: number;
  defaultDestinationId: string | null;
}

export interface AppDestination {
  id: string;
  name: string;
  /**
   * "s3", "webdav", "sftp", "http" (a Custom Uploader), and from Mac 0.28.0 /
   * desktop 0.22.0 "ftp", "scp", "github", "immich", "pcloud" and "local" (a
   * folder). Older apps leave it out: "s3".
   */
  kind?: string;
  /** The preset: "nextcloud" for a WebDAV kind, "ftps" for an FTP one... */
  provider: string;
  providerName: string;
  bucket: string;
  publicBaseURL: string;
  isDefault: boolean;
  /** A custom uploader set up from the app's list ("imgur"); null otherwise. */
  uploadProvider?: string | null;
}

export interface AppUpload {
  id: string;
  filename: string;
  objectKey: string;
  url: string;
  destinationId: string;
  size: number;
}

export type AppErrorKind = 'notRunning' | 'unauthorized' | 'unverified' | 'failed';

export class AppError extends Error {
  readonly kind: AppErrorKind;
  readonly status?: number;

  constructor(kind: AppErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'AppError';
    this.kind = kind;
    this.status = status;
  }
}

/**
 * The id the app knows a token by: the first 16 lowercase hex characters of
 * SHA-256 over the token's UTF-8 bytes. Sent as `client=` in /v1/hello, so an
 * app with a token per client proves itself with this one; older apps
 * ignore it and answer with their only token.
 */
export function tokenId(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token))).slice(0, 16);
}

/** The proof the app has to give: HMAC-SHA256 of the nonce, keyed with the token. */
export function helloProof(token: string, nonce: string): string {
  return bytesToHex(hmac(sha256, utf8ToBytes(token), utf8ToBytes(`${HELLO_PREFIX}${nonce}`)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A refused connection, in the words Node, Chromium and node-fetch use for it. */
function isConnectionRefused(error: unknown): boolean {
  const describe = (e: unknown) => `${(e as { code?: unknown })?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`;
  const text = `${describe(error)} ${describe((error as { cause?: unknown })?.cause)}`;
  return /ECONNREFUSED|ERR_CONNECTION_REFUSED|connection refused|Failed to fetch/i.test(text);
}

export class AppClient {
  readonly connection: AppConnection;
  private readonly http: HttpClient;
  private verified: Promise<void> | null = null;

  constructor(connection: AppConnection, http: HttpClient) {
    this.connection = connection;
    this.http = http;
  }

  /**
   * The app proves it has the token before the token is sent, so a program
   * squatting the port while Aktar isn't running never gets it, or a file.
   */
  verify(): Promise<void> {
    if (!this.verified) {
      const check = this.hello();
      this.verified = check;
      check.catch(() => {
        if (this.verified === check) this.verified = null;
      });
    }
    return this.verified;
  }

  private async hello(): Promise<void> {
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    let reply: { app?: unknown; proof?: unknown };
    try {
      reply = await this.request('GET', 'hello', { query: { nonce, client: tokenId(this.connection.token) }, anonymous: true });
    } catch (error) {
      if (error instanceof AppError && error.kind !== 'notRunning' && error.status !== undefined) {
        throw new AppError('unverified', 'This Aktar is too old to connect. Update to Aktar for Mac 0.18.0 or Windows 0.11.0 or later.', error.status);
      }
      throw error;
    }
    const proof = typeof reply.proof === 'string' ? reply.proof.toLowerCase() : '';
    if (reply.app !== 'Aktar' || !/^[0-9a-f]{64}$/.test(proof) || !constantTimeEqual(proof, helloProof(this.connection.token, nonce))) {
      throw new AppError('unverified', `The app on port ${this.connection.port} couldn't prove it's Aktar, so nothing was sent. Connect to the Aktar app again.`);
    }
  }

  status(): Promise<AppStatus> {
    return this.request('GET', 'status');
  }

  async destinations(): Promise<AppDestination[]> {
    return (await this.request<{ destinations: AppDestination[] }>('GET', 'destinations')).destinations ?? [];
  }

  /**
   * Uploads the way a file dropped on Aktar would go: named by the
   * destination's own path template, with its image processing, short links
   * and hooks, and listed in Aktar's history.
   */
  async upload(destinationId: string, filename: string, data: Uint8Array): Promise<AppUpload> {
    const reply = await this.request<{ upload: AppUpload }>('POST', 'uploads', {
      query: { destinationId, filename },
      body: data,
      timeoutMs: 0,
    });
    return reply.upload;
  }

  private async request<T>(
    method: string,
    route: string,
    options: { query?: Record<string, string | number | undefined>; body?: Uint8Array; anonymous?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    if (!options.anonymous) await this.verify();
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) search.set(key, String(value));
    const query = search.toString();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!options.anonymous) headers.Authorization = `Bearer ${this.connection.token}`;
    let body: ArrayBuffer | undefined;
    if (options.body) {
      body = options.body.slice().buffer as ArrayBuffer;
      headers['Content-Type'] = 'application/octet-stream';
    }

    const url = `http://127.0.0.1:${this.connection.port}/v1/${route}${query ? `?${query}` : ''}`;
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout =
      timeoutMs > 0
        ? new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AppError('failed', 'Aktar took too long to answer.')), timeoutMs);
          })
        : null;
    let response;
    try {
      const sent = this.http({ url, method, headers, body });
      response = await (timeout ? Promise.race([sent, timeout]) : sent);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isConnectionRefused(error)) throw new AppError('notRunning', 'Aktar isn’t running, or its local API is off.');
      throw new AppError('failed', error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }

    let payload: unknown = {};
    try {
      payload = response.text ? JSON.parse(response.text) : {};
    } catch {
      payload = {};
    }
    const status = response.status;
    if (status >= 200 && status < 300) return payload as T;
    const message = (payload as { error?: string }).error ?? `Aktar answered HTTP ${status}.`;
    throw new AppError(status === 401 ? 'unauthorized' : 'failed', message, status);
  }
}
