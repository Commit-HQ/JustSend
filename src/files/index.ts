// Files: where received files go on the host's computer. A folder the person picked (folder.ts), or the
// browser's private storage and then their downloads (browser.ts), chosen by detectStorage().
export { BrowserSink, openBrowserSink } from './browser';
export type { OpenBrowserSinkOptions, StoredFile } from './browser';
export { canPickFolder, detectStorage } from './detect';
export type { StorageMode } from './detect';
export { FOLDER_HINT, FolderPickError, FolderSink, pickFolderSink } from './folder';
export type { FolderPickErrorCode } from './folder';
export { sanitizeName } from './names';
export { purgeLeftovers } from './purge';
