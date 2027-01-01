# Changelog

## Unreleased

### Changed

- **Several files at once:** three files go up side by side instead of one after another. Links keep the order the files were given in, and files with the same name still get names of their own.
- **Large files are faster:** three parts of a file go up at the same time. When one fails for good, nothing new starts and the upload is given up only after the parts on their way are done.

## 0.1.3

### Added

- **A token of its own:** newer Aktar apps can give each plugin its own token, which can be revoked without touching the others. The plugin now takes those tokens (`akt_...`) and names its token by its id when it checks that the app is Aktar, so an app with several tokens proves itself with this one. Older apps ignore the id and work as before.

## 0.1.2

- Destinations from the Aktar app that aren't S3 buckets are labelled as what they are: Custom Uploader, WebDAV or SFTP, and with Aktar for Mac 0.28.0 / Windows and Linux 0.22.0 also FTP, FTPS, SCP, Nextcloud, GitHub, Immich, pCloud, Folder and Imgur.

## 0.1.1

- Published on npm as `@getaktar/joplin-plugin-aktar`, next to the other Aktar packages.
- Cmd+V (Ctrl+V) uploads an image on the clipboard: Joplin's paste key reads the clipboard itself, so the plugin takes the key in the Markdown editor.

## 0.1.0

First version.

- Paste or drop files into the Markdown editor: they go to your bucket, with a marker in their place until the link is in.
- **Upload a file with Aktar** (editor toolbar and Tools > Aktar) for files picked from disk.
- When an upload fails, the file is attached to the note the usual Joplin way instead, so nothing is lost.
- Destinations from an Aktar transfer link, entered by hand (checked with a test upload first), or from the Aktar app on this computer (also with the Aktar CLI's saved connection).
- Keys in Joplin's secure settings (the system keychain).
- Location removed from photos, text sent as UTF-8, path templates with `{notebook}` and `{note}`.
- English and Turkish.
