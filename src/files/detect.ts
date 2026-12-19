// Which kind of place this browser can put received files in, found by feature detection only.
import { sessionLockName, STORAGE_ROOT } from './constants';
import { isNamed } from './errors';
import { OpfsWorker } from './opfs-client';

/**
 * - folder: the person picks a folder and files are written straight into it (Chrome, Edge, Opera).
 * - browser: files go into the browser's private storage, then the person saves them (Firefox, Safari,
 *   Brave, Chromium without the pickers).
 * - private-window: the browser offers storage only outside private windows (Firefox; also any browser
 *   whose settings block site data).
 * - unsupported: neither works here.
 */
export type StorageMode = 'folder' | 'browser' | 'private-window' | 'unsupported';

/**
 * True when the folder picker exists. Synchronous, so a click handler can decide without awaiting
 * anything and still open the picker within the click.
 */
export function canPickFolder(): boolean {
	return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/**
 * Finds the storage mode. For the browser mode it starts the storage Worker once and writes, reads back
 * and deletes a one-byte file, because sync access handles exist only inside Workers and a page can't see
 * them; that takes some tens of milliseconds. Call it on page load, never inside the click that should
 * open the folder picker. Never rejects.
 */
export async function detectStorage(): Promise<StorageMode> {
	if (canPickFolder()) return 'folder';
	if (typeof Worker !== 'function' || !navigator.storage?.getDirectory) return 'unsupported';
	try {
		await navigator.storage.getDirectory();
	} catch {
		// Firefox's private windows throw SecurityError here (still in Firefox 162; Mozilla bug 1975760
		// tracks adding it), as do browsers set to block site data. WebKit's ephemeral sessions, which
		// Safari's Private Browsing uses, reject with UnknownError. Whatever the name, a normal window is
		// the one thing the person can try.
		return 'private-window';
	}
	return probeWorker();
}

async function probeWorker(): Promise<StorageMode> {
	const folder = `probe-${crypto.randomUUID()}`;
	const run = async (): Promise<StorageMode> => {
		let worker: OpfsWorker | undefined;
		try {
			worker = new OpfsWorker();
			await worker.request({ op: 'probe', path: [STORAGE_ROOT, folder] });
			return 'browser';
		} catch (error) {
			return isNamed(error, 'SecurityError') ? 'private-window' : 'unsupported';
		} finally {
			worker?.terminate();
			try {
				const root = await navigator.storage.getDirectory();
				const all = await root.getDirectoryHandle(STORAGE_ROOT);
				await all.removeEntry(folder, { recursive: true });
			} catch {
				// Never created, or the purge will get it.
			}
		}
	};
	// The probe's folder is locked like a session's, so a purge in another tab leaves it alone meanwhile.
	if (!navigator.locks?.request) return run();
	return navigator.locks.request(sessionLockName(folder), run);
}
