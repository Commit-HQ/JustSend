// Names shared by the browser storage, its purge and the detection probe.

/** The folder in the origin private file system that holds every session's files. */
export const STORAGE_ROOT = 'justsend';

/** The Web Lock a live session holds, so no other tab deletes its folder. */
export function sessionLockName(folder: string): string {
	return `justsend-session:${folder}`;
}
