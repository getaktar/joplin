import { t } from './core/i18n.ts';
import { normalizeBaseURL } from './core/publicUrl.ts';
import { openTransfer, TransferError } from './core/transfer.ts';
import {
  deriveR2Endpoint,
  errorMessage,
  presetDefaultForcePathStyle,
  presetDisplayName,
  PROVIDER_PRESETS,
  type ConnectionResult,
  type DestinationConfig,
  type ProviderPreset,
  type StorageCredentials,
} from './core/types.ts';
import type { DestinationStore } from './store/destinations.ts';

export function transferErrorMessage(error: unknown): string {
  if (!(error instanceof TransferError)) return errorMessage(error);
  switch (error.kind) {
    case 'notAktar':
      return t('This isn’t an Aktar transfer link.');
    case 'newerVersion':
      return t('This link is from a newer Aktar. Update the plugin and try again.');
    case 'wrongCode':
      return t('That code doesn’t open this link. Check it on the other device.');
    case 'expired':
      return t('This link has expired. Share the destination again on the other device.');
  }
}

/** Opens a transfer link with its code and adds the destination, with its keys, as the default. */
export async function addFromTransfer(store: DestinationStore, link: string, code: string): Promise<DestinationConfig> {
  const { destination, credentials } = await openTransfer(link.trim(), code);
  const existing = store.find(destination.id);
  await store.upsert({ ...destination, fromApp: existing?.fromApp });
  await store.setCredentials(destination.id, credentials);
  await store.setDefault(destination.id);
  return destination;
}

/** What the "Add manually" form holds, as typed. */
export interface ManualFields {
  preset: string;
  accountID: string;
  endpoint: string;
  region: string;
  bucket: string;
  publicBaseURL: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const URL_PATTERN = /^https?:\/\/[^\s/]+/i;

/**
 * The destination the fields describe, or what's wrong with them (field
 * name to message). Cloudflare R2 takes an account ID instead of an
 * endpoint, and its region is always "auto".
 */
export function manualDestination(
  fields: ManualFields,
  id: string = crypto.randomUUID().toUpperCase(),
): { destination: DestinationConfig; credentials: StorageCredentials } | { errors: Partial<Record<keyof ManualFields, string>> } {
  const errors: Partial<Record<keyof ManualFields, string>> = {};
  const preset = (PROVIDER_PRESETS as readonly string[]).includes(fields.preset) ? (fields.preset as ProviderPreset) : null;
  if (!preset) errors.preset = t('Choose a storage provider.');
  const r2 = preset === 'cloudflareR2';
  const accountID = fields.accountID.trim();
  if (r2 && !/^[0-9a-f]{32}$/i.test(accountID)) errors.accountID = t('The account ID is 32 hexadecimal characters.');
  if (!r2 && !URL_PATTERN.test(fields.endpoint.trim())) errors.endpoint = t('Starts with https://');
  if (!r2 && !fields.region.trim()) errors.region = t('Required');
  if (!fields.bucket.trim()) errors.bucket = t('Required');
  if (!URL_PATTERN.test(fields.publicBaseURL.trim())) errors.publicBaseURL = t('Starts with https://');
  if (!fields.accessKeyId.trim()) errors.accessKeyId = t('Required');
  if (!fields.secretAccessKey.trim()) errors.secretAccessKey = t('Required');
  if (!preset || Object.keys(errors).length > 0) return { errors };

  const bucket = fields.bucket.trim();
  return {
    destination: {
      id,
      name: `${presetDisplayName(preset)} · ${bucket}`,
      preset,
      accountID: r2 ? accountID : null,
      endpoint: (r2 ? deriveR2Endpoint(accountID) : fields.endpoint.trim()).replace(/\/+$/, ''),
      region: r2 ? 'auto' : fields.region.trim(),
      bucket,
      publicBaseURL: normalizeBaseURL(fields.publicBaseURL.trim()).replace(/\/+$/, ''),
      objectPathTemplate: '{year}/{month}/{short}.{ext}',
      forcePathStyle: presetDefaultForcePathStyle(preset),
    },
    credentials: { accessKeyId: fields.accessKeyId.trim(), secretAccessKey: fields.secretAccessKey.trim() },
  };
}

export type ManualCheck =
  | { kind: 'ok' }
  | { kind: 'notWritable'; message: string }
  /** Uploads work, but the test file didn't open from the public URL. */
  | { kind: 'publicUnreachable'; message: string }
  | { kind: 'failed'; message: string };

/** What a test upload says about a destination before it's saved. */
export async function checkDestination(test: () => Promise<ConnectionResult>): Promise<ManualCheck> {
  try {
    const result = await test();
    if (!result.writable) return { kind: 'notWritable', message: t('Connected, but this key cannot upload files.') };
    if (result.publicLink && result.publicLink.kind !== 'reachable') {
      return { kind: 'publicUnreachable', message: t('Uploads work, but a test file couldn’t be opened from the public URL. Links may not open for others.') };
    }
    return { kind: 'ok' };
  } catch (error) {
    return { kind: 'failed', message: errorMessage(error) };
  }
}

export async function saveManual(store: DestinationStore, destination: DestinationConfig, credentials: StorageCredentials): Promise<void> {
  await store.upsert(destination);
  await store.setCredentials(destination.id, credentials);
  await store.setDefault(destination.id);
}
