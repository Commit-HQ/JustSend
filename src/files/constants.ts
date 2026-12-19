// What the browser storage, its purge and the detection probe share: names, and deleting a session's folder.

/** The folder in the origin private file system that holds every session's files. */
export const STORAGE_ROOT = 'justsend';

/** The Web Lock a live session holds, so no other tab deletes its folder. */
export function sessionLockName(folder: string): string {
	return `justsend-session:${folder}`;
}

/** Deletes a session's folder from the origin private file system. Never rejects. */
export async function removeSessionFolder(folder: string): Promise<void> {
	try {
		const root = await navigator.storage.getDirectory();
		const all = await root.getDirectoryHandle(STORAGE_ROOT);
		await all.removeEntry(folder, { recursive: true });
	} catch {
		// Never created, already gone, or left for the next purge.
	}
}
