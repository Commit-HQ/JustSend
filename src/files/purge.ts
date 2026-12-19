// Deleting what closed or crashed tabs left in browser storage, so received plaintext doesn't linger.
//
// A live session holds a Web Lock named after its folder (browser.ts). The purge takes each folder's lock
// without waiting: if it gets it, nobody is using the folder and it is deleted while the lock is held; if
// another tab holds it, the folder is skipped. A second receiving tab therefore never deletes the first
// one's files.
import { sessionLockName, STORAGE_ROOT } from './constants';

/**
 * Deletes every session folder under justsend/ in the origin private file system that no live tab holds,
 * and returns how many entries it deleted. Never rejects: storage that can't be opened has nothing to
 * purge. Safe to call on every page load, in every mode.
 */
export async function purgeLeftovers(): Promise<number> {
	// Without Web Locks there is no telling a live session from a leftover, so nothing is deleted.
	if (!navigator.locks?.request || !navigator.storage?.getDirectory) return 0;
	let all: FileSystemDirectoryHandle;
	try {
		const root = await navigator.storage.getDirectory();
		all = await root.getDirectoryHandle(STORAGE_ROOT);
	} catch {
		// No storage here (a private window), or nothing was ever stored.
		return 0;
	}
	const names: string[] = [];
	try {
		for await (const name of all.keys()) names.push(name);
	} catch {
		return 0;
	}
	let deleted = 0;
	for (const name of names) {
		const removed = await navigator.locks.request(
			sessionLockName(name),
			{ ifAvailable: true },
			async (lock) => {
				if (!lock) return false;
				try {
					await all.removeEntry(name, { recursive: true });
					return true;
				} catch {
					// A file still open elsewhere (a Worker outliving its tab), or already gone: next time.
					return false;
				}
			}
		);
		if (removed) deleted++;
	}
	return deleted;
}
