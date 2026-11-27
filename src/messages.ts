/**
 * What the Markdown editor's content script and the plugin say to each
 * other. File bytes travel as base64, so nothing depends on how Joplin
 * passes binary data between its processes.
 */
export type EditorMessage =
  | { type: 'status' }
  | { type: 'upload'; id: string; filename: string; data: string }
  | { type: 'failed'; id: string; filename: string; error: string }
  | { type: 'gone'; id: string; filename: string; text: string; uploaded: boolean }
  | { type: 'clipboard' }
  | { type: 'nativePaste' };

/** Whether a paste or drop can go to the bucket right now, and the language for markers. */
export interface EditorStatus {
  ready: boolean;
  paste: boolean;
  drop: boolean;
  language: string;
}

/**
 * `text` replaces the file's marker: its link when it went up; when it
 * didn't, a link to the file attached to the note the usual Joplin way, or
 * (if even that failed) a note saying what happened.
 */
export interface UploadReply {
  ok: boolean;
  text: string;
  error?: string;
}

/**
 * The image on the clipboard (base64), or null when there's none or the
 * clipboard holds text, which Joplin pastes as text even next to an image.
 */
export interface ClipboardReply {
  image: string | null;
  type?: string;
}
