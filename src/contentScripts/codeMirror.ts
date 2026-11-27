import type { EditorView } from '@codemirror/view';

import { uploadIntoEditor, type MarkerEditor } from '../editor/flow.ts';
import { findMarker } from '../links.ts';
import { setLanguage } from '../locales/language.ts';
import type { ClipboardReply, EditorMessage, EditorStatus, UploadReply } from '../messages.ts';
import { base64ToBytes, bytesToBase64 } from '../base64.ts';
import { pastedName } from '../links.ts';

interface ContentScriptContext {
  contentScriptId: string;
  postMessage(message: EditorMessage): Promise<unknown>;
}

/** Joplin's wrapper around the editor; `cm6` is CodeMirror 6's view (absent in the legacy editor). */
interface EditorControl {
  cm6?: EditorView;
}

class UploadFailed extends Error {
  readonly reply: UploadReply;

  constructor(reply: UploadReply) {
    super(reply.error ?? 'Upload failed');
    this.reply = reply;
  }
}

/** Markers in the CodeMirror document: inserted at a position, found again by ID wherever edits moved them. */
function markerEditor(view: EditorView, at: number | null): MarkerEditor {
  return {
    insert: async (text) => {
      const selection = view.state.selection.main;
      const from = at ?? selection.from;
      const to = at ?? selection.to;
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true, userEvent: 'input.paste' });
    },
    replace: async (id, text) => {
      const found = findMarker(view.state.doc.toString(), id);
      if (!found) return false;
      view.dispatch({ changes: { from: found.start, to: found.end, insert: text }, userEvent: 'input' });
      return true;
    },
  };
}

/**
 * Paste and drop in Joplin's Markdown editor: files go to the bucket
 * through the plugin, with a marker in the note while they upload. The
 * editor decides at once whether to take a paste, from the plugin's last
 * answer about the destination; when it can't upload, Joplin attaches the
 * file as usual.
 */
export default (context: ContentScriptContext) => ({
  plugin: (control: EditorControl) => {
    const view = control.cm6;
    if (!view) return;

    let status: EditorStatus = { ready: false, paste: false, drop: false, language: '' };
    const refresh = async () => {
      try {
        const next = (await context.postMessage({ type: 'status' })) as EditorStatus | null;
        if (next && typeof next.ready === 'boolean') {
          if (next.language !== status.language) setLanguage(next.language);
          status = next;
        }
      } catch (error) {
        console.error('Aktar: no answer from the plugin', error);
      }
    };
    void refresh();
    view.dom.addEventListener('focusin', () => void refresh());

    const run = (files: File[], at: number | null) => {
      const incoming = files.map((file) => ({ filename: pastedName(file.name, file.type), read: async () => new Uint8Array(await file.arrayBuffer()) }));
      void uploadIntoEditor(incoming, markerEditor(view, at), {
        upload: async (file, data) => {
          const reply = (await context.postMessage({ type: 'upload', id: file.id, filename: file.filename, data: bytesToBase64(data) })) as UploadReply;
          if (!reply?.ok) throw new UploadFailed(reply ?? { ok: false, text: '', error: 'No answer from the plugin.' });
          return reply.text;
        },
        failed: async (file, _data, error) => {
          if (error instanceof UploadFailed && error.reply.text) return error.reply.text;
          const reply = (await context.postMessage({ type: 'failed', id: file.id, filename: file.filename, error: String((error as Error)?.message ?? error) })) as UploadReply;
          return reply.text;
        },
        gone: async (file, text, uploaded) => {
          await context.postMessage({ type: 'gone', id: file.id, filename: file.filename, text, uploaded });
        },
      }).finally(() => void refresh());
    };

    view.dom.addEventListener(
      'paste',
      (event: ClipboardEvent) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length === 0 || event.defaultPrevented) return;
        if (!status.ready || !status.paste) {
          void refresh();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        run(files, null);
      },
      true,
    );

    // Joplin's Cmd/Ctrl+V runs its own Paste command, which reads the
    // clipboard itself and never fires a paste event with files. So the key
    // is taken here: an image on the clipboard goes to the bucket, anything
    // else is handed back to Joplin's Paste.
    const mac = /Mac/i.test(navigator.platform);
    view.dom.addEventListener(
      'keydown',
      (event: KeyboardEvent) => {
        const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (!modifier || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'v' || event.defaultPrevented || event.isComposing) return;
        if (!status.ready || !status.paste) {
          void refresh();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        void (async () => {
          const reply = (await context.postMessage({ type: 'clipboard' }).catch(() => null)) as ClipboardReply | null;
          if (reply?.image) {
            const type = reply.type ?? 'image/png';
            run([new File([base64ToBytes(reply.image) as BlobPart], 'image', { type })], null);
          } else {
            await context.postMessage({ type: 'nativePaste' });
          }
        })().catch((error) => console.error('Aktar: paste failed', error));
      },
      true,
    );

    view.dom.addEventListener(
      'drop',
      (event: DragEvent) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length === 0 || event.defaultPrevented) return;
        if (!status.ready || !status.drop) {
          void refresh();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        run(files, view.posAtCoords({ x: event.clientX, y: event.clientY }));
      },
      true,
    );
  },
});
