// The browser-storage Worker: writes incoming files into the origin private file system.
//
// Sync access handles are the one way to write an OPFS file at an offset that works in Chrome, Firefox and
// Safari alike, and browsers offer them only in dedicated Workers. Each open file keeps one handle until
// it is closed or abandoned. The page waits for each answer before it acknowledges bytes to the sender,
// so an answer means the bytes are in the file.
//
// Start it with startWorker (index.ts), never with `new Worker(...)`: the CSP enforces Trusted Types.

import type { OpfsPath, OpfsRequest, OpfsResponse } from './opfs-protocol';

const handles = new Map<string, FileSystemSyncAccessHandle>();
const folders = new Map<string, Promise<FileSystemDirectoryHandle>>();

const keyOf = (path: OpfsPath, file: string) => [...path, file].join('/');

function folder(path: OpfsPath): Promise<FileSystemDirectoryHandle> {
	const key = path.join('/');
	let found = folders.get(key);
	if (!found) {
		found = (async () => {
			let dir = await navigator.storage.getDirectory();
			for (const name of path) dir = await dir.getDirectoryHandle(name, { create: true });
			return dir;
		})();
		// A failure (the folder was deleted meanwhile, say) shouldn't stick: the next request tries again.
		found.catch(() => folders.delete(key));
		folders.set(key, found);
	}
	return found;
}

function openHandle(path: OpfsPath, file: string): FileSystemSyncAccessHandle {
	const handle = handles.get(keyOf(path, file));
	if (!handle) throw new DOMException(`${file} is not open`, 'InvalidStateError');
	return handle;
}

function closeQuietly(handle: FileSystemSyncAccessHandle | undefined): void {
	try {
		handle?.close();
	} catch {
		// Already closed, or the file is gone: either way nothing is held open any more.
	}
}

async function handle(request: OpfsRequest): Promise<void> {
	switch (request.op) {
		case 'open': {
			const key = keyOf(request.path, request.file);
			closeQuietly(handles.get(key));
			handles.delete(key);
			const dir = await folder(request.path);
			const file = await dir.getFileHandle(request.file, { create: true });
			const access = await file.createSyncAccessHandle();
			// A file of the same name left from an attempt that failed half-way starts over, empty.
			access.truncate(0);
			handles.set(key, access);
			return;
		}
		case 'write': {
			const access = openHandle(request.path, request.file);
			const bytes = new Uint8Array(request.data, request.offset, request.length);
			const written = access.write(bytes, { at: request.at });
			// A short write means the storage ran out part-way. Engines differ on whether they throw.
			if (written !== request.length) {
				throw new DOMException(`Wrote ${written} of ${request.length} bytes`, 'QuotaExceededError');
			}
			return;
		}
		case 'close': {
			const key = keyOf(request.path, request.file);
			const access = openHandle(request.path, request.file);
			try {
				access.flush();
			} finally {
				access.close();
				handles.delete(key);
			}
			return;
		}
		case 'abort': {
			const key = keyOf(request.path, request.file);
			closeQuietly(handles.get(key));
			handles.delete(key);
			const dir = await folder(request.path);
			try {
				await dir.removeEntry(request.file);
			} catch (error) {
				if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
			}
			return;
		}
		case 'release': {
			for (const access of handles.values()) closeQuietly(access);
			handles.clear();
			folders.clear();
			return;
		}
		case 'probe': {
			const dir = await folder(request.path);
			const file = await dir.getFileHandle('probe', { create: true });
			const access = await file.createSyncAccessHandle();
			try {
				access.write(new Uint8Array([42]), { at: 0 });
				const back = new Uint8Array(1);
				access.read(back, { at: 0 });
				if (back[0] !== 42) throw new DOMException('Read back the wrong byte', 'InvalidStateError');
			} finally {
				access.close();
			}
			await dir.removeEntry('probe');
			return;
		}
	}
}

function answer(response: OpfsResponse): void {
	postMessage(response);
}

// Requests are handled strictly one after another, so a write never overtakes the open before it.
let queue = Promise.resolve();

addEventListener('message', (event: MessageEvent<OpfsRequest>) => {
	const request = event.data;
	queue = queue.then(async () => {
		try {
			await handle(request);
			answer({ id: request.id, ok: true });
		} catch (error) {
			const name = error instanceof Error ? error.name : 'Error';
			const message = error instanceof Error ? error.message : String(error);
			answer({ id: request.id, ok: false, name, message });
		}
	});
});
