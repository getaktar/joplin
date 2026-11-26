import { deletingPathExtension, extensionForMimeType, isImageFilename, pathExtension } from './core/contentType.ts';

/** Text for a Markdown link or image label: brackets and backslashes escaped, one line. */
export function markdownLabel(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\[\]])/g, '\\$1')
    .trim();
}

/** A URL as a Markdown link target: wrapped in <> when it has spaces or parentheses. */
export function markdownTarget(url: string): string {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, (c) => encodeURIComponent(c))}>` : url;
}

/** The link for an uploaded file: images are embedded (`![name](url)`), anything else is a link named after the file. */
export function markdownLink(url: string, filename: string): string {
  const image = isImageFilename(filename);
  const label = markdownLabel(image ? deletingPathExtension(filename) : filename);
  return `${image ? '!' : ''}[${label}](${markdownTarget(url)})`;
}

/**
 * The name a pasted file gets when the clipboard has no real name (a
 * screenshot): "image.png" becomes "Pasted image 2026-11-26 143012.png".
 * Without an extension, one comes from the MIME type.
 */
export function pastedName(name: string, mimeType = '', date: Date = new Date()): string {
  const generic = /^(image|blob|clipboard)?(\.[a-z0-9]+)?$/i.test(name);
  if (!generic) return pathExtension(name) || !extensionForMimeType(mimeType) ? name : `${name}.${extensionForMimeType(mimeType)}`;
  const extension = /\.[a-z0-9]+$/i.exec(name)?.[0]?.toLowerCase() ?? `.${extensionForMimeType(mimeType) ?? 'png'}`;
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `Pasted image ${stamp}${extension}`;
}

// MARK: Markers

/**
 * While a file uploads, the note holds a marker in its place: inline code
 * with a label and an ID, `` `Uploading a.png… [aktar:3f9c2a1b]` ``. The ID
 * finds it again even after the text around it changed.
 */
export function newMarkerId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function marker(id: string, label: string): string {
  const clean = label.replace(/[`\r\n]+/g, ' ').replace(/\[aktar:/g, '[aktar ').replace(/\s+/g, ' ').trim();
  return `\`${clean} [aktar:${id}]\``;
}

/** Where the marker with this ID is in the text, or null. */
export function findMarker(text: string, id: string): { start: number; end: number } | null {
  if (!/^[0-9a-f]{8}$/.test(id)) return null;
  const match = new RegExp(`\`[^\`\\n]*\\[aktar:${id}\\]\``).exec(text);
  return match ? { start: match.index, end: match.index + match[0].length } : null;
}

/** The text with the marker replaced, or null when the marker isn't there any more. */
export function replaceMarker(text: string, id: string, replacement: string): string | null {
  const at = findMarker(text, id);
  return at ? text.slice(0, at.start) + replacement + text.slice(at.end) : null;
}
