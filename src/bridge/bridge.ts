import { t } from '../core/i18n.ts';
import { DEFAULT_KEY_TEMPLATE } from '../core/objectKey.ts';
import { PROVIDER_PRESETS, type DestinationConfig, type ProviderPreset } from '../core/types.ts';
import type { HttpClient } from '../s3/client.ts';
import type { DestinationStore, StoreBackend } from '../store/destinations.ts';
import { AppClient, AppError, DEFAULT_PORT, type AppDestination, type AppUpload } from './appClient.ts';

const TOKEN_SECRET = 'app-token';
const PORT_KEY = 'appPort';
/** A check younger than this is trusted before an upload. */
const FRESH_MS = 30_000;

export type BridgeState =
  | { kind: 'off' }
  | { kind: 'checking' }
  | { kind: 'connected'; version: string; destinations: AppDestination[] }
  | { kind: 'notRunning' }
  | { kind: 'error'; message: string };

/**
 * What an app destination that isn't S3 is called, or null for S3 (and for
 * a kind this version doesn't know): its preset when that says more (FTPS,
 * Nextcloud, Imgur), else its kind.
 */
export function appKindName(kind: string | undefined, provider?: string): string | null {
  switch (provider) {
    case 'ftps':
      return 'FTPS';
    case 'nextcloud':
      return 'Nextcloud';
    case 'imgur':
      return 'Imgur';
  }
  switch (kind) {
    case 'http':
      return t('Custom Uploader');
    case 'webdav':
      return 'WebDAV';
    case 'sftp':
      return 'SFTP';
    case 'ftp':
      return 'FTP';
    case 'scp':
      return 'SCP';
    case 'github':
      return 'GitHub';
    case 'immich':
      return 'Immich';
    case 'pcloud':
      return 'pCloud';
    case 'local':
      return t('Folder');
    default:
      return null;
  }
}

/** Only the token formats the apps hand out: hex, 32 to 128 characters (the Default token), or `akt_` and 43 base64url characters (a token of its own). */
export function isAppToken(text: string): boolean {
  return /^(?:[0-9a-f]{32,128}|akt_[A-Za-z0-9_-]{43})$/i.test(text.trim());
}

export function validPort(value: unknown): number {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

/**
 * The connection to the Aktar app on this computer (Mac 0.18.0 / Windows
 * 0.11.0 and later), through its local API on 127.0.0.1. When it's there,
 * its destinations are used through it: the plugin never sees the storage
 * keys, and uploads show up in Aktar's history and run its hooks.
 *
 * Connecting takes the token from Aktar's Settings > Integrations.
 */
export class AppBridge {
  state: BridgeState = { kind: 'off' };
  private client: AppClient | null = null;
  private checkedAt = 0;
  private hasToken = false;
  private port = DEFAULT_PORT;
  private readonly listeners = new Set<() => void>();
  private readonly backend: StoreBackend;
  private readonly store: DestinationStore;
  private readonly http: HttpClient;

  constructor(backend: StoreBackend, store: DestinationStore, http: HttpClient) {
    this.backend = backend;
    this.store = store;
    this.http = http;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(state: BridgeState): void {
    const changed = JSON.stringify(state) !== JSON.stringify(this.state);
    this.state = state;
    if (changed) for (const listener of this.listeners) listener();
  }

  /** A token is saved (known without reading it). */
  get configured(): boolean {
    return this.hasToken;
  }

  get currentPort(): number {
    return this.port;
  }

  /** Saves a connection and checks it. */
  async save(token: string, port: number = DEFAULT_PORT): Promise<BridgeState> {
    await this.backend.writeSecret(TOKEN_SECRET, token.trim());
    await this.backend.write(PORT_KEY, String(validPort(port)));
    this.client = null;
    return this.refresh();
  }

  async disconnect(): Promise<void> {
    await this.backend.writeSecret(TOKEN_SECRET, null);
    this.hasToken = false;
    this.client = null;
    this.set({ kind: 'off' });
    // The app's destinations can't be used without it, unless their keys are here too.
    await this.store.save(this.store.all().filter((d) => !d.fromApp || this.store.hasKeys(d.id)));
  }

  /** Checks again unless a check just succeeded. */
  async ensureFresh(): Promise<BridgeState> {
    if (this.state.kind === 'connected' && Date.now() - this.checkedAt < FRESH_MS) return this.state;
    return this.refresh();
  }

  async refresh(): Promise<BridgeState> {
    const token = await this.backend.readSecret(TOKEN_SECRET);
    this.port = validPort(await this.backend.read(PORT_KEY));
    this.hasToken = Boolean(token);
    if (!token) {
      this.client = null;
      this.set({ kind: 'off' });
      return this.state;
    }
    if (!this.client || this.client.connection.token !== token || this.client.connection.port !== this.port) {
      this.client = new AppClient({ token, port: this.port }, this.http);
    }
    if (this.state.kind !== 'connected') this.set({ kind: 'checking' });
    try {
      const [status, destinations] = await Promise.all([this.client.status(), this.client.destinations()]);
      this.checkedAt = Date.now();
      this.set({ kind: 'connected', version: status.version, destinations });
      await this.adopt(destinations, status.defaultDestinationId);
    } catch (error) {
      if (error instanceof AppError && error.kind === 'notRunning') this.set({ kind: 'notRunning' });
      else this.set({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
    return this.state;
  }

  /**
   * The app's destinations become the plugin's, under the same IDs a
   * transfer code would give, so the same bucket is one destination whether
   * it's used through the app or with keys on this computer.
   */
  private async adopt(destinations: AppDestination[], defaultId: string | null): Promise<void> {
    const current = this.store.all().map((d) => ({ ...d }));
    let changed = false;
    for (const app of destinations) {
      const id = app.id.toUpperCase();
      const existing = current.find((d) => d.id.toUpperCase() === id);
      const appKind = app.kind && app.kind !== 's3' ? app.kind : undefined;
      // The preset (or the custom uploader's provider), for the name: FTPS, Nextcloud, Imgur.
      const appProvider = appKind ? app.uploadProvider || app.provider || undefined : undefined;
      if (existing) {
        if (existing.name !== app.name || existing.bucket !== app.bucket || existing.publicBaseURL !== app.publicBaseURL || !existing.fromApp || existing.appKind !== appKind || existing.appProvider !== appProvider) {
          Object.assign(existing, { name: app.name, bucket: app.bucket, publicBaseURL: app.publicBaseURL, fromApp: true, appKind, appProvider });
          changed = true;
        }
        continue;
      }
      const preset: ProviderPreset = (PROVIDER_PRESETS as readonly string[]).includes(app.provider) ? (app.provider as ProviderPreset) : 'customS3';
      const destination: DestinationConfig = {
        id,
        name: app.name,
        preset,
        endpoint: '',
        region: 'auto',
        bucket: app.bucket,
        publicBaseURL: app.publicBaseURL,
        objectPathTemplate: DEFAULT_KEY_TEMPLATE,
        forcePathStyle: false,
        fromApp: true,
        ...(appKind ? { appKind } : {}),
        ...(appProvider ? { appProvider } : {}),
      };
      current.push(destination);
      changed = true;
    }
    // Gone from the app and without keys here: nothing could upload to it.
    const appIds = new Set(destinations.map((d) => d.id.toUpperCase()));
    const kept = current.filter((d) => {
      const orphan = d.fromApp && !appIds.has(d.id.toUpperCase()) && !this.store.hasKeys(d.id);
      if (orphan) changed = true;
      return !orphan;
    });
    if (changed) await this.store.save(kept);
    const chosen = this.store.defaultDestination();
    if (!chosen || (changed && kept.every((d) => d.fromApp) && defaultId)) {
      const preferred = defaultId?.toUpperCase();
      const next = kept.find((d) => d.id.toUpperCase() === preferred) ?? kept[0];
      if (next && next.id !== chosen?.id) await this.store.setDefault(next.id);
    }
  }

  /** The app is connected and has this destination. */
  knows(destinationId: string): boolean {
    return this.state.kind === 'connected' && this.state.destinations.some((d) => d.id.toUpperCase() === destinationId.toUpperCase());
  }

  async upload(destinationId: string, filename: string, data: Uint8Array): Promise<AppUpload> {
    if (!this.client || this.state.kind !== 'connected') throw new AppError('notRunning', t('Aktar isn’t running, or its local API is off.'));
    const app = this.state.destinations.find((d) => d.id.toUpperCase() === destinationId.toUpperCase());
    return this.client.upload(app?.id ?? destinationId, filename, data);
  }

  describe(): string {
    switch (this.state.kind) {
      case 'off':
        return t('Not connected.');
      case 'checking':
        return t('Checking…');
      case 'connected':
        return t('Connected to Aktar {0}.', this.state.version);
      case 'notRunning':
        return t('Aktar isn’t running, or its local API is off.');
      case 'error':
        return this.state.message;
    }
  }
}
