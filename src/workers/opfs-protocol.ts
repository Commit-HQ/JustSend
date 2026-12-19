// Messages between the page and the browser-storage Worker (opfs.ts). The page sends one request at a
// time per file and waits for its answer; the Worker answers every request, in order, with its id.

/** A place in the origin private file system, as folder names from its root. */
export type OpfsPath = readonly string[];

export type OpfsRequest =
	/** Creates (or empties) `file` in `path` and keeps a sync access handle open on it. */
	| { id: number; op: 'open'; path: OpfsPath; file: string }
	/** Writes `length` bytes of `data`, from `offset` in it, at byte `at` of the open file. */
	| {
			id: number;
			op: 'write';
			path: OpfsPath;
			file: string;
			at: number;
			data: ArrayBuffer;
			offset: number;
			length: number;
	  }
	/** Flushes and closes the open file. */
	| { id: number; op: 'close'; path: OpfsPath; file: string }
	/** Closes the file if it is open and deletes it. */
	| { id: number; op: 'abort'; path: OpfsPath; file: string }
	/** Closes every open file, so its folder can be deleted. */
	| { id: number; op: 'release' }
	/** Proves that sync access handles work here: writes, reads back and deletes a file in `path`. */
	| { id: number; op: 'probe'; path: OpfsPath };

export type OpfsResponse =
	| { id: number; ok: true }
	/** `name` is the DOMException's name, such as QuotaExceededError, so the page can tell causes apart. */
	| { id: number; ok: false; name: string; message: string };
