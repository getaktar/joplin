import joplin from 'api';
import { ContentScriptType, MenuItemLocation, SettingItemType, ToastType, ToolbarButtonLocation } from 'api/types';

import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';

import { base64ToBytes } from './base64.ts';
import { AppBridge, appKindName, isAppToken, validPort } from './bridge/bridge.ts';
import { DEFAULT_PORT } from './bridge/appClient.ts';
import { cliConfigPath } from './bridge/cliConfig.ts';
import { FILES_AT_ONCE, runLimited } from './core/batch.ts';
import { t } from './core/i18n.ts';
import type { NoteContext } from './core/objectKey.ts';
import { looksLikeTransferLink } from './core/transfer.ts';
import { errorMessage, presetDisplayName, PROVIDER_PRESETS, presetDefaultRegion, type DestinationConfig } from './core/types.ts';
import { markdownLink, marker, replaceMarker } from './links.ts';
import { setLanguage } from './locales/language.ts';
import type { EditorMessage, EditorStatus, UploadReply, ClipboardReply } from './messages.ts';
import { nodeHttp } from './nodeHttp.ts';
import { addFromTransfer, checkDestination, manualDestination, saveManual, transferErrorMessage, type ManualFields } from './setup.ts';
import { DestinationStore } from './store/destinations.ts';
import { SECTION, settingsBackend } from './store/settingsBackend.ts';
import { Dialogs, type FieldSpec } from './ui/dialogs.ts';
import { Uploads } from './uploads.ts';

const CONTENT_SCRIPT = 'aktar-codemirror';

async function toast(message: string, type: ToastType = ToastType.Info): Promise<void> {
  try {
    await joplin.views.dialogs.showToast({ message, type, duration: type === ToastType.Error ? 10000 : 5000 });
  } catch {
    await joplin.views.dialogs.showMessageBox(message);
  }
}

/** The notebook path ("Work/Projects") and title of a note, for path templates. */
async function noteContext(note: { title?: string; parent_id?: string } | null): Promise<NoteContext> {
  const folders: string[] = [];
  let parent = note?.parent_id ?? '';
  for (let depth = 0; parent && depth < 32; depth++) {
    try {
      const folder = (await joplin.data.get(['folders', parent], { fields: ['id', 'title', 'parent_id'] })) as { title?: string; parent_id?: string };
      folders.unshift(folder.title ?? '');
      parent = folder.parent_id ?? '';
    } catch {
      break;
    }
  }
  return { notebook: folders.join('/'), note: note?.title ?? '' };
}

joplin.plugins.register({
  onStart: async () => {
    setLanguage(String((await joplin.settings.globalValue('locale').catch(() => '')) ?? ''));

    await joplin.settings.registerSection(SECTION, { label: 'Aktar', iconName: 'fas fa-cloud-upload-alt', description: t('Uploads to your own S3, Cloudflare R2 or Backblaze B2 bucket. Destinations: Tools > Aktar.') });
    await joplin.settings.registerSettings({
      pasteUpload: { value: true, type: SettingItemType.Bool, public: true, section: SECTION, label: t('Upload pasted files'), description: t('Files pasted into the Markdown editor go to your bucket and become links. Off: Joplin attaches them to the note as usual.') },
      dropUpload: { value: true, type: SettingItemType.Bool, public: true, section: SECTION, label: t('Upload dropped files'), description: t('Files dropped on the Markdown editor go to your bucket and become links.') },
      pathTemplate: {
        value: '',
        type: SettingItemType.String,
        public: true,
        section: SECTION,
        label: t('Path template'),
        description: t('Where uploads with keys on this computer go, for example joplin/{notebook}/{year}/{short}.{ext}. Empty uses the destination’s own path. Variables: {notebook} {note} {year} {month} {day} {date} {time} {short} {filename} {ext} {uuid} {random} {sha256}.'),
      },
      removeLocation: { value: true, type: SettingItemType.Bool, public: true, section: SECTION, label: t('Remove location from photos'), description: t('Takes the GPS position out of photos before they leave this computer.') },
    });

    const backend = await settingsBackend();
    const store = new DestinationStore(backend);
    await store.load();
    const bridge = new AppBridge(backend, store, nodeHttp);
    const uploadSettings = { pathTemplate: '', removeLocation: true, pasteUpload: true, dropUpload: true };
    const readSettings = async () => {
      const values = await joplin.settings.values(['pathTemplate', 'removeLocation', 'pasteUpload', 'dropUpload']);
      uploadSettings.pathTemplate = typeof values.pathTemplate === 'string' ? values.pathTemplate : '';
      uploadSettings.removeLocation = values.removeLocation !== false;
      uploadSettings.pasteUpload = values.pasteUpload !== false;
      uploadSettings.dropUpload = values.dropUpload !== false;
    };
    await readSettings();
    await joplin.settings.onChange(() => void readSettings());
    const uploads = new Uploads(store, bridge, () => uploadSettings, nodeHttp);
    const dialogs = new Dialogs();
    const language = String((await joplin.settings.globalValue('locale').catch(() => '')) ?? '');
    void bridge.refresh();

    // MARK: Uploading

    /** The default destination when an upload can be tried now. */
    const readyDestination = (): DestinationConfig | null => {
      const destination = store.defaultDestination();
      return destination && uploads.canUpload(destination) ? destination : null;
    };

    /** The file as an ordinary Joplin attachment, for when it couldn't go to the bucket. Its Markdown link, or null. */
    const attachLocally = async (filename: string, data: Uint8Array): Promise<string | null> => {
      const dir = join(await joplin.plugins.dataDir(), 'pending');
      const path = join(dir, `${crypto.randomUUID()}-${basename(filename).replace(/[^\w. -]/g, '_')}`);
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path, data);
        const resource = (await joplin.data.post(['resources'], null, { title: filename, filename }, [{ path }])) as { id?: string };
        if (!resource?.id) return null;
        return markdownLink(`:/${resource.id}`, filename);
      } catch (error) {
        console.error('Aktar: could not attach the file to the note', error);
        return null;
      } finally {
        await fs.rm(path, { force: true }).catch(() => undefined);
      }
    };

    /** Notes the markers were inserted in, by marker ID, to find them again when the editor moved on. */
    const markerNotes = new Map<string, string>();

    const uploadOne = async (filename: string, data: Uint8Array, note: { id?: string; title?: string; parent_id?: string } | null): Promise<UploadReply> => {
      const destination = readyDestination();
      try {
        if (!destination) throw new Error(t('Add a destination first: Tools > Aktar.'));
        const uploaded = await uploads.upload(data, filename, destination, await noteContext(note));
        return { ok: true, text: markdownLink(uploaded.url, filename) };
      } catch (error) {
        const reason = errorMessage(error);
        console.error('Aktar: upload failed', error);
        const attached = await attachLocally(filename, data);
        if (attached) {
          void toast(t('Couldn’t upload {0}: {1} It’s attached to the note instead.', filename, reason), ToastType.Error);
          return { ok: false, text: attached, error: reason };
        }
        void toast(t('Couldn’t upload {0}: {1}', filename, reason), ToastType.Error);
        return { ok: false, text: '', error: reason };
      }
    };

    const onEditorMessage = async (message: EditorMessage): Promise<EditorStatus | UploadReply | ClipboardReply | null> => {
      switch (message.type) {
        case 'status':
          return { ready: Boolean(readyDestination()), paste: uploadSettings.pasteUpload, drop: uploadSettings.dropUpload, language };
        case 'upload': {
          const note = await joplin.workspace.selectedNote();
          if (note?.id) markerNotes.set(message.id, note.id);
          const reply = await uploadOne(message.filename, base64ToBytes(message.data), note);
          return reply.text ? reply : { ...reply, text: marker(message.id, t('Couldn’t upload {0}: {1}', message.filename, reply.error ?? '')) };
        }
        case 'failed':
          void toast(t('Couldn’t read {0}.', message.filename), ToastType.Error);
          return { ok: false, text: marker(message.id, t('Couldn’t read {0}.', message.filename)) };
        case 'clipboard': {
          if (await joplin.clipboard.readText()) return { image: null };
          const match = /^data:([^;,]+);base64,(.+)$/s.exec((await joplin.clipboard.readImage()) ?? '');
          return match ? { image: match[2], type: match[1] } : { image: null };
        }
        case 'nativePaste':
          await joplin.commands.execute('textPaste');
          return null;
        case 'gone': {
          // The editor shows another note now: the marker is in the one it was put in.
          const noteId = markerNotes.get(message.id);
          markerNotes.delete(message.id);
          const selected = await joplin.workspace.selectedNote();
          if (noteId && selected?.id !== noteId) {
            const note = (await joplin.data.get(['notes', noteId], { fields: ['id', 'body'] }).catch(() => null)) as { body?: string } | null;
            const body = note?.body !== undefined ? replaceMarker(note.body, message.id, message.text) : null;
            if (body !== null) {
              await joplin.data.put(['notes', noteId], null, { body });
              return null;
            }
          }
          if (message.uploaded) {
            await joplin.clipboard.writeText(message.text);
            void toast(t('{0} is uploaded, but its placeholder was gone from the note. The link is on the clipboard.', message.filename));
          }
          return null;
        }
      }
    };

    await joplin.contentScripts.register(ContentScriptType.CodeMirrorPlugin, CONTENT_SCRIPT, './contentScripts/codeMirror.js');
    await joplin.contentScripts.onMessage(CONTENT_SCRIPT, (message: EditorMessage) => onEditorMessage(message));

    // MARK: Destinations

    const addFromTransferLink = async () => {
      const clipboard = (await joplin.clipboard.readText().catch(() => '')).trim();
      let values: Record<string, string> = { link: looksLikeTransferLink(clipboard) ? clipboard : '', code: '' };
      let message: { text: string; kind: 'info' | 'error' } | null = null;
      for (;;) {
        const result = await dialogs.form('transfer', {
          title: t('Add from transfer link'),
          intro: t('In Aktar on your Mac, PC or phone, open the destination, choose Share and copy the transfer link.'),
          message,
          fields: [
            { name: 'link', label: t('Transfer link'), type: 'textarea', value: values.link, placeholder: 'aktar://import#…' },
            { name: 'code', label: t('Code'), value: values.code, placeholder: 'XXXX-XXXX-XXXX', hint: t('Type the 12-character code shown next to the link.') },
          ],
          buttons: [
            { id: 'ok', title: t('Add') },
            { id: 'cancel', title: t('Cancel') },
          ],
        });
        if (result.button !== 'ok') return;
        values = result.values;
        try {
          const destination = await addFromTransfer(store, values.link ?? '', values.code ?? '');
          await toast(t('“{0}” is added, and uploads go there now.', destination.name), ToastType.Success);
          return;
        } catch (error) {
          message = { text: transferErrorMessage(error), kind: 'error' };
        }
      }
    };

    const addManually = async () => {
      let fields: ManualFields = { preset: 'cloudflareR2', accountID: '', endpoint: '', region: '', bucket: '', publicBaseURL: '', accessKeyId: '', secretAccessKey: '' };
      let errors: Partial<Record<keyof ManualFields, string>> = {};
      let message: { text: string; kind: 'info' | 'error' } | null = null;
      let unreachableChecked = false;
      for (;;) {
        const spec: FieldSpec[] = [
          { name: 'preset', label: t('Storage provider'), type: 'select', value: fields.preset, options: PROVIDER_PRESETS.map((p) => ({ value: p, label: presetDisplayName(p) })) },
          { name: 'accountID', label: t('Cloudflare account ID'), value: fields.accountID, hint: t('Cloudflare R2 only.'), error: errors.accountID },
          { name: 'endpoint', label: t('Endpoint URL'), value: fields.endpoint, placeholder: 'https://', hint: t('Every provider except Cloudflare R2.'), error: errors.endpoint },
          { name: 'region', label: t('Region'), value: fields.region, placeholder: presetDefaultRegion('amazonS3'), hint: t('Every provider except Cloudflare R2.'), error: errors.region },
          { name: 'bucket', label: t('Bucket'), value: fields.bucket, error: errors.bucket },
          { name: 'publicBaseURL', label: t('Public URL the links start with'), value: fields.publicBaseURL, placeholder: 'https://files.example.com', error: errors.publicBaseURL },
          { name: 'accessKeyId', label: t('Access Key ID'), value: fields.accessKeyId, error: errors.accessKeyId },
          { name: 'secretAccessKey', label: t('Secret Access Key'), type: 'password', value: fields.secretAccessKey, hint: t('Kept in the system keychain through Joplin’s secure settings.'), error: errors.secretAccessKey },
        ];
        const result = await dialogs.form('manual', {
          title: t('Add manually'),
          intro: t('The plugin uploads a small test file before saving.'),
          message,
          fields: spec,
          buttons: [
            { id: 'ok', title: unreachableChecked ? t('Save anyway') : t('Test and save') },
            { id: 'cancel', title: t('Cancel') },
          ],
        });
        if (result.button !== 'ok') return;
        const next = { ...fields, ...result.values } as ManualFields;
        const changed = JSON.stringify(next) !== JSON.stringify(fields);
        fields = next;
        const built = manualDestination(fields);
        if ('errors' in built) {
          errors = built.errors;
          message = { text: t('Check the fields marked below.'), kind: 'error' };
          unreachableChecked = false;
          continue;
        }
        errors = {};
        if (unreachableChecked && !changed) {
          await saveManual(store, built.destination, built.credentials);
          await toast(t('“{0}” is added, and uploads go there now.', built.destination.name), ToastType.Success);
          return;
        }
        const check = await checkDestination(() => uploads.test(built.destination, built.credentials));
        if (check.kind === 'ok') {
          await saveManual(store, built.destination, built.credentials);
          await toast(t('“{0}” is added, and uploads go there now.', built.destination.name), ToastType.Success);
          return;
        }
        unreachableChecked = check.kind === 'publicUnreachable';
        message = { text: check.message, kind: 'error' };
      }
    };

    const throughApp = (d: DestinationConfig) => {
      const kindName = appKindName(d.appKind, d.appProvider);
      return kindName ? t('{0}, through the Aktar app', kindName) : t('through the Aktar app');
    };
    const describeDestination = (d: DestinationConfig) =>
      d.fromApp && !store.hasKeys(d.id) ? throughApp(d) : store.hasKeys(d.id) ? presetDisplayName(d.preset) : t('keys missing on this computer');

    const chooseDestination = async () => {
      if (bridge.configured) await bridge.refresh();
      const all = store.all();
      if (all.length === 0) {
        await toast(t('No destination yet. Add one in Tools > Aktar.'));
        return;
      }
      const result = await dialogs.form('choose', {
        title: t('Uploads go to'),
        fields: [
          {
            name: 'destination',
            label: t('Destination'),
            type: 'radio',
            value: store.defaultDestination()?.id,
            options: all.map((d) => ({ value: d.id, label: d.name, hint: d.publicBaseURL ? `${describeDestination(d)} · ${d.publicBaseURL}` : describeDestination(d) })),
          },
        ],
        buttons: [
          { id: 'ok', title: t('Use') },
          { id: 'cancel', title: t('Cancel') },
        ],
      });
      const chosen = result.button === 'ok' ? store.find(result.values.destination ?? '') : undefined;
      if (chosen) {
        await store.setDefault(chosen.id);
        await toast(t('Uploads go to “{0}” now.', chosen.name));
      }
    };

    const removeDestination = async () => {
      const removable = store.all().filter((d) => !d.fromApp || store.hasKeys(d.id));
      if (removable.length === 0) {
        await toast(t('No destination with keys on this computer.'));
        return;
      }
      const result = await dialogs.form('remove', {
        title: t('Remove a destination'),
        intro: t('Its keys are deleted from this computer. Files already in the bucket stay.'),
        fields: [{ name: 'destination', label: t('Destination'), type: 'radio', value: '', options: removable.map((d) => ({ value: d.id, label: d.name, hint: describeDestination(d) })) }],
        buttons: [
          { id: 'ok', title: t('Remove') },
          { id: 'cancel', title: t('Cancel') },
        ],
      });
      const chosen = result.button === 'ok' ? store.find(result.values.destination ?? '') : undefined;
      if (chosen) {
        await store.remove(chosen.id);
        await toast(t('“{0}” is removed from this computer.', chosen.name));
      }
    };

    const connectApp = async () => {
      let token = '';
      let port = bridge.currentPort;
      let message: { text: string; kind: 'info' | 'error' } | null = null;
      try {
        const saved = JSON.parse(await fs.readFile(cliConfigPath(), 'utf8')) as { token?: unknown; port?: unknown };
        if (typeof saved.token === 'string' && isAppToken(saved.token)) {
          token = saved.token;
          port = validPort(saved.port ?? DEFAULT_PORT);
          message = { text: t('Found the connection the Aktar CLI saved (aktar login). Connect uses it.'), kind: 'info' };
        }
      } catch {
        // No CLI connection here.
      }
      for (;;) {
        const result = await dialogs.form('app', {
          title: t('Connect to the Aktar app'),
          intro: t('With Aktar for Mac or Windows running, uploads can go through it: Joplin never sees the keys, and uploads show up in Aktar’s history.'),
          message,
          fields: [
            { name: 'token', label: t('Token'), type: 'password', value: token, hint: t('In Aktar, open Settings > Integrations and copy the token.') },
            { name: 'port', label: t('Port'), type: 'number', value: String(port) },
          ],
          buttons: [
            { id: 'ok', title: t('Connect') },
            { id: 'cancel', title: t('Cancel') },
          ],
        });
        if (result.button !== 'ok') return;
        token = (result.values.token ?? '').trim();
        port = validPort(result.values.port);
        if (!isAppToken(token)) {
          message = { text: t('That isn’t an Aktar token. Copy it from Aktar’s Settings > Integrations.'), kind: 'error' };
          continue;
        }
        const state = await bridge.save(token, port);
        if (state.kind === 'connected') {
          const count = state.destinations.length;
          await toast(count === 1 ? t('Connected to Aktar {0}. 1 destination is ready.', state.version) : t('Connected to Aktar {0}. {1} destinations are ready.', state.version, count), ToastType.Success);
          return;
        }
        message = { text: t('Couldn’t connect to Aktar: {0}', bridge.describe()), kind: 'error' };
      }
    };

    const uploadFile = async () => {
      const note = await joplin.workspace.selectedNote();
      if (!note) {
        await toast(t('Open a note first.'));
        return;
      }
      if (!readyDestination()) {
        await toast(store.defaultDestination() ? t('The keys for “{0}” aren’t on this computer. Add them in Tools > Aktar.', store.defaultDestination()!.name) : t('Add a destination first: Tools > Aktar.'), ToastType.Error);
        return;
      }
      const paths = await joplin.views.dialogs.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
      if (!paths?.length) return;
      const replies = new Array<string>(paths.length).fill('');
      await runLimited(paths, FILES_AT_ONCE, async (path, index) => {
        const filename = basename(path);
        let data: Uint8Array;
        try {
          data = new Uint8Array(await fs.readFile(path));
        } catch {
          void toast(t('Couldn’t read {0}.', filename), ToastType.Error);
          return;
        }
        replies[index] = (await uploadOne(filename, data, note)).text;
      });
      const links = replies.filter(Boolean);
      if (links.length) await joplin.commands.execute('insertText', links.join('\n'));
    };

    // MARK: Commands and menus

    const commands: { name: string; label: string; iconName?: string; execute: () => Promise<void> }[] = [
      { name: 'aktar.uploadFile', label: t('Upload a file with Aktar…'), iconName: 'fas fa-cloud-upload-alt', execute: uploadFile },
      { name: 'aktar.chooseDestination', label: t('Choose where uploads go…'), execute: chooseDestination },
      { name: 'aktar.addFromTransfer', label: t('Add a destination from a transfer link…'), execute: addFromTransferLink },
      { name: 'aktar.addManually', label: t('Add a destination manually…'), execute: addManually },
      { name: 'aktar.removeDestination', label: t('Remove a destination…'), execute: removeDestination },
      { name: 'aktar.connectApp', label: t('Connect to the Aktar app…'), execute: connectApp },
      {
        name: 'aktar.disconnectApp',
        label: t('Disconnect from the Aktar app'),
        execute: async () => {
          await bridge.disconnect();
          await toast(t('Disconnected from the Aktar app.'));
        },
      },
    ];
    for (const command of commands) {
      await joplin.commands.register({
        name: command.name,
        label: command.label,
        iconName: command.iconName,
        execute: async () => {
          try {
            await command.execute();
          } catch (error) {
            console.error('Aktar: %s failed', command.name, error);
            await toast(errorMessage(error), ToastType.Error);
          }
        },
      });
    }
    await joplin.views.menus.create('aktarMenu', 'Aktar', commands.map((c) => ({ commandName: c.name })), MenuItemLocation.Tools);
    await joplin.views.toolbarButtons.create('aktarUploadButton', 'aktar.uploadFile', ToolbarButtonLocation.EditorToolbar);
  },
});
