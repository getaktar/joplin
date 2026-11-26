import { PROVIDER_PRESETS, type DestinationConfig, type StorageCredentials } from '../core/types.ts';

/**
 * Where the plugin keeps what it needs between runs. `read`/`write` hold
 * plain values (the destinations, without keys); `readSecret`/`writeSecret`
 * hold keys and tokens, in the host's secret store when it has one.
 * Writing null removes the value.
 */
export interface StoreBackend {
  read(name: string): Promise<string | null>;
  write(name: string, value: string | null): Promise<void>;
  readSecret(name: string): Promise<string | null>;
  writeSecret(name: string, value: string | null): Promise<void>;
}

const DESTINATIONS = 'destinations';
const DEFAULT_ID = 'defaultDestinationId';

function isDestination(value: unknown): value is DestinationConfig {
  const d = value as Partial<DestinationConfig> | null;
  return (
    typeof d?.id === 'string' &&
    typeof d.name === 'string' &&
    (PROVIDER_PRESETS as readonly string[]).includes(d.preset as string) &&
    typeof d.endpoint === 'string' &&
    typeof d.bucket === 'string' &&
    typeof d.publicBaseURL === 'string'
  );
}

/** The name a destination's keys are kept under: "keys-" and its ID, lowercase letters, digits and hyphens only. */
export function secretName(destinationId: string): string {
  return `keys-${destinationId.toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

function parseCredentials(raw: string | null): StorageCredentials | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StorageCredentials>;
    if (typeof parsed.accessKeyId !== 'string' || typeof parsed.secretAccessKey !== 'string') return null;
    if (!parsed.accessKeyId || !parsed.secretAccessKey) return null;
    return { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey, sessionToken: parsed.sessionToken ?? null };
  } catch {
    return null;
  }
}

/**
 * The destinations this computer uploads to, and which of them have keys
 * here. Destinations that come from the Aktar app (`fromApp`) have no keys:
 * uploads to them go through the app, which keeps the keys itself.
 *
 * Everything is read once by `load()` and kept in memory, so a paste can be
 * decided on at once, without waiting for storage.
 */
export class DestinationStore {
  private readonly backend: StoreBackend;
  private destinations: DestinationConfig[] = [];
  private defaultId: string | null = null;
  private readonly withKeys = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(backend: StoreBackend) {
    this.backend = backend;
  }

  async load(): Promise<void> {
    let raw: unknown = [];
    try {
      raw = JSON.parse((await this.backend.read(DESTINATIONS)) ?? '[]');
    } catch {
      raw = [];
    }
    this.destinations = Array.isArray(raw) ? raw.filter(isDestination) : [];
    this.defaultId = await this.backend.read(DEFAULT_ID);
    this.withKeys.clear();
    for (const destination of this.destinations) {
      if (await this.credentials(destination.id)) this.withKeys.add(destination.id.toUpperCase());
    }
    this.changed();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  all(): DestinationConfig[] {
    return [...this.destinations];
  }

  find(id: string): DestinationConfig | undefined {
    return this.destinations.find((d) => d.id.toUpperCase() === id.toUpperCase());
  }

  defaultDestination(): DestinationConfig | undefined {
    return this.destinations.find((d) => d.id === this.defaultId) ?? this.destinations[0];
  }

  async setDefault(id: string): Promise<void> {
    this.defaultId = id;
    await this.backend.write(DEFAULT_ID, id);
    this.changed();
  }

  async save(destinations: DestinationConfig[]): Promise<void> {
    this.destinations = destinations.filter(isDestination);
    await this.backend.write(DESTINATIONS, JSON.stringify(this.destinations));
    this.changed();
  }

  /** Adds or replaces (by ID) a destination. */
  async upsert(destination: DestinationConfig): Promise<void> {
    const others = this.destinations.filter((d) => d.id.toUpperCase() !== destination.id.toUpperCase());
    await this.save([...others, destination]);
  }

  async remove(id: string): Promise<void> {
    await this.backend.writeSecret(secretName(id), null);
    this.withKeys.delete(id.toUpperCase());
    await this.save(this.destinations.filter((d) => d.id.toUpperCase() !== id.toUpperCase()));
    if (this.defaultId?.toUpperCase() === id.toUpperCase()) {
      this.defaultId = null;
      await this.backend.write(DEFAULT_ID, null);
      this.changed();
    }
  }

  /** The destination's keys are on this computer (known without reading them). */
  hasKeys(id: string): boolean {
    return this.withKeys.has(id.toUpperCase());
  }

  async credentials(destinationId: string): Promise<StorageCredentials | null> {
    return parseCredentials(await this.backend.readSecret(secretName(destinationId)));
  }

  async setCredentials(destinationId: string, credentials: StorageCredentials): Promise<void> {
    const value: StorageCredentials = { accessKeyId: credentials.accessKeyId.trim(), secretAccessKey: credentials.secretAccessKey.trim() };
    if (credentials.sessionToken) value.sessionToken = credentials.sessionToken.trim();
    await this.backend.writeSecret(secretName(destinationId), JSON.stringify(value));
    this.withKeys.add(destinationId.toUpperCase());
    this.changed();
  }
}
