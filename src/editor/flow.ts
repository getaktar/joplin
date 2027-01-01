import { FILES_AT_ONCE, runLimited, Turns } from '../core/batch.ts';
import { errorMessage } from '../core/types.ts';
import { t } from '../core/i18n.ts';
import { marker, newMarkerId } from '../links.ts';

/** A pasted, dropped or picked file, read only when its turn comes. */
export interface IncomingFile {
  filename: string;
  read(): Promise<Uint8Array>;
}

export interface MarkedFile extends IncomingFile {
  /** The ID of its marker in the note. */
  id: string;
}

/** The note being written into. */
export interface MarkerEditor {
  /** Puts the text where the files go (the cursor, or where they were dropped). */
  insert(text: string): Promise<void>;
  /** Replaces the marker with this ID; false when it isn't in the note any more. */
  replace(id: string, text: string): Promise<boolean>;
}

export interface FlowHandlers {
  /** Sends the file on and gives the text for its marker (its link). */
  upload(file: MarkedFile, data: Uint8Array): Promise<string>;
  /**
   * Keeps a file whose upload failed and gives the text for its marker,
   * which says what happened. `data` is null when the file couldn't be read.
   */
  failed(file: MarkedFile, data: Uint8Array | null, error: unknown): Promise<string>;
  /** The marker was deleted while the file uploaded; `text` is what would have replaced it. */
  gone(file: MarkedFile, text: string, uploaded: boolean): Promise<void>;
}

export interface FlowResult {
  uploaded: number;
  failed: number;
}

/**
 * Files into a note: markers go in at once, one per line, and each one is
 * replaced when its file is done, by its link or by what went wrong.
 * A few files go up at once; every link lands on its own marker, so they
 * keep the order they were given in.
 */
export async function uploadIntoEditor(files: IncomingFile[], editor: MarkerEditor, handlers: FlowHandlers): Promise<FlowResult> {
  const marked: MarkedFile[] = files.map((file) => ({ filename: file.filename, read: () => file.read(), id: newMarkerId() }));
  if (marked.length === 0) return { uploaded: 0, failed: 0 };
  await editor.insert(marked.map((file) => marker(file.id, t('Uploading {0}…', file.filename))).join('\n'));

  const result: FlowResult = { uploaded: 0, failed: 0 };
  // One change to the note at a time: a block is read, changed and written back.
  const edits = new Turns();
  await runLimited(marked, FILES_AT_ONCE, async (file) => {
    let data: Uint8Array | null = null;
    let text: string;
    let uploaded = false;
    try {
      data = await file.read();
      text = await handlers.upload(file, data);
      uploaded = true;
      result.uploaded++;
    } catch (error) {
      result.failed++;
      try {
        text = await handlers.failed(file, data, error);
      } catch (keepError) {
        console.error('Aktar: could not keep a failed upload', keepError);
        text = marker(file.id, t('Couldn’t upload {0}: {1}', file.filename, errorMessage(error)));
      }
    }
    await edits.take(['note'], async () => {
      if (!(await editor.replace(file.id, text))) await handlers.gone(file, text, uploaded);
    });
  });
  return result;
}
