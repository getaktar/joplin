# Aktar for Joplin

Paste or drop a screenshot or any file into a note and get a link from **your own** S3, Cloudflare R2, Backblaze B2, DigitalOcean Spaces or MinIO bucket. Notes stay small and sync fast, files live in your bucket, and every link is a plain `https://` URL that works without the plugin and outside Joplin.

## Features

- **Paste and drop:** files pasted into the Markdown editor, or dropped on it, go to your bucket. A marker (`` `Uploading Shot.png… [aktar:3f9c2a1b]` ``) holds their place and becomes `![name](https://…)` for images, `[name](https://…)` for other files.
- **Upload from disk:** **Upload a file with Aktar** in the editor toolbar or **Tools > Aktar** puts the files you pick at the cursor.
- **Nothing is lost:** when an upload fails (offline, wrong keys), the file is attached to the note the usual Joplin way instead, and you're told why.
- **Privacy:** the location is removed from photos before they leave the computer. Text files are sent as UTF-8, so browsers show them correctly.
- **Same rules as the Aktar apps:** path templates, `{short}` codes that never replace another file, and destinations moved over with a transfer code.
- **Aktar app on desktop:** connect to Aktar for Mac or Windows and uploads go through it, with its keys, history and hooks. Joplin never sees the keys.

Desktop only (Joplin 3.7 and later). Paste and drop are handled in the Markdown editor. Cmd+V (Ctrl+V) uploads an image on the clipboard; the Edit menu's and the right-click menu's Paste keep Joplin's own paste. In the Rich Text editor, Joplin attaches pasted files as usual, and the upload command works in both.

## Setup

In **Tools > Aktar**:

1. **Add a destination from a transfer link:** in Aktar on your Mac, PC or phone, open a destination and choose **Share**. Paste the link and type the 12-character code.
2. **Add a destination manually:** endpoint (or the account ID for Cloudflare R2), bucket, region, public URL and keys. The plugin uploads a small test file before saving.
3. **Connect to the Aktar app:** with Aktar for Mac 0.18 or Windows 0.11 and later running, paste the token from Aktar's **Settings > Integrations**. If you ran `aktar login` for the [Aktar CLI](https://www.npmjs.com/package/@getaktar/cli), the plugin finds that connection and fills it in.

**Choose where uploads go** switches between destinations; **Remove a destination** deletes one and its keys from this computer.

## Keys and network use

Keys and the Aktar app token are Joplin secure settings: Joplin keeps them in the system keychain (macOS Keychain, Windows Credential Manager, the Secret Service on Linux). Where no keychain is available, Joplin falls back to its own settings on this computer. Destinations are kept in the plugin's settings without their keys. Joplin doesn't sync plugin settings, so none of this leaves the computer with your notes. Destinations used through the Aktar app have no keys in Joplin at all.

The plugin connects only to the storage endpoints and public URLs of the destinations you add, and to the Aktar app on `127.0.0.1` when you connect it. It reads the Aktar CLI's connection file (`~/.config/aktar/cli.json`, or `%APPDATA%\aktar\cli.json` on Windows) only when you open **Connect to the Aktar app**, and the clipboard only when you open **Add a destination from a transfer link**, to fill in a link if there is one. It collects no data and sends no telemetry.

## Settings

In **Tools > Options > Aktar**:

| Setting | Default | |
|---|---|---|
| Upload pasted files | on | Off: Joplin attaches pasted files as usual. |
| Upload dropped files | on | |
| Path template | empty | Where uploads with keys on this computer go, for example `joplin/{notebook}/{year}/{short}.{ext}`. Empty uses the destination's own path. |
| Remove location from photos | on | |

Template variables: `{notebook}` (with its parent notebooks as folders) `{note}` `{year}` `{month}` `{day}` `{date}` `{time}` `{short}` `{filename}` `{ext}` `{uuid}` `{random}` `{sha256}`.

## About Aktar

[Aktar](https://getaktar.com) is a free uploader for your own bucket on macOS, Windows, Linux, iOS and Android, with a CLI, an MCP server, a Raycast extension, a VS Code extension and an Obsidian plugin.

## Development

```bash
pnpm install
pnpm dist      # typecheck, build dist/ and publish/com.getaktar.joplin.jpl
pnpm check     # dist, tests, shared-code check
```

The layout follows [generator-joplin](https://github.com/laurent22/joplin/tree/dev/packages/generator-joplin): `src/index.ts` and `src/manifest.json`, `api/` with the plugin API types, `plugin.config.json` listing the CodeMirror content script. `scripts/dist.mjs` builds with esbuild instead of the generator's webpack setup and writes the same `publish/` files.

To try it, install `publish/com.getaktar.joplin.jpl` with **Tools > Options > Plugins > Install from file**. The S3 tests start a throwaway MinIO server when the `minio` binary is installed, and are skipped otherwise.

Some code (`src/s3`, parts of `src/core`) is shared with the other Aktar apps and has to stay the same as theirs. `pnpm check:ported` compares it with their source when it's available, and is skipped otherwise. `test/transferVectors.ts` holds the transfer test vectors shared by all the apps.

Releases: `npm publish` runs `npm run dist` first and publishes the package with `publish/`, which Joplin's plugin repository picks up.
