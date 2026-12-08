import { homedir } from 'node:os';
import { join } from 'node:path';

/** Only the token formats the apps hand out: hex, 32 to 128 characters (the Default token), or `akt_` and 43 base64url characters (a token of its own). */
export function isAppToken(text: string): boolean {
  return /^(?:[0-9a-f]{32,128}|akt_[A-Za-z0-9_-]{43})$/i.test(text.trim());
}

/** Where `aktar login` keeps the CLI's connection on this computer. */
export function cliConfigPath(platform: string = process.platform, env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return platform === 'win32'
    ? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'aktar', 'cli.json')
    : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'aktar', 'cli.json');
}
