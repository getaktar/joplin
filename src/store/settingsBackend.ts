import joplin from 'api';
import { SettingItemType } from 'api/types';

import type { StoreBackend } from './destinations.ts';

export const SECTION = 'aktar';

/** Plain values: the destinations (without keys), the default, the app's port. */
const PLAIN = ['destinations', 'defaultDestinationId', 'appPort'];

function settingKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, '_');
}

function secureKey(name: string): string {
  return `secure_${settingKey(name)}`;
}

/**
 * The plugin's storage in Joplin's settings, which stay on this computer
 * (Joplin doesn't sync them). Keys and the app token are secure settings,
 * kept in the system keychain where Joplin has one; a secure setting is
 * registered for each destination when it's first used.
 */
export async function settingsBackend(): Promise<StoreBackend> {
  const registered = new Set<string>();
  const plain: Record<string, import('api/types').SettingItem> = {};
  for (const name of PLAIN) {
    plain[settingKey(name)] = { value: '', type: SettingItemType.String, public: false, section: SECTION, label: `Aktar ${name}` };
    registered.add(settingKey(name));
  }
  await joplin.settings.registerSettings(plain);

  const ensureSecure = async (name: string) => {
    const key = secureKey(name);
    if (registered.has(key)) return key;
    await joplin.settings.registerSettings({
      [key]: { value: '', type: SettingItemType.String, public: false, secure: true, section: SECTION, label: `Aktar ${name}` },
    });
    registered.add(key);
    return key;
  };

  const read = async (key: string) => {
    const value: unknown = await joplin.settings.value(key);
    return typeof value === 'string' && value !== '' ? value : null;
  };

  return {
    read: (name) => read(settingKey(name)),
    write: (name, value) => joplin.settings.setValue(settingKey(name), value ?? ''),
    readSecret: async (name) => read(await ensureSecure(name)),
    writeSecret: async (name, value) => joplin.settings.setValue(await ensureSecure(name), value ?? ''),
  };
}
