// Sources for tests: in-memory bytes, or deterministic content of any size computed on demand.
import type { Source, SourceFile } from '../sender';
import { patternBytes } from './random';

export interface CountingSource extends Source {
	/** Bytes returned by read(), in total. */
	readonly bytesRead: number;
}

export function bytesSource(
	files: readonly { name: string; data: Uint8Array; type?: string }[]
): CountingSource {
	let bytesRead = 0;
	return {
		files: files.map((f) => ({
			name: f.name,
			size: f.data.length,
			...(f.type ? { type: f.type } : {})
		})),
		async read(index, offset, length) {
			const file = files[index];
			if (!file || offset + length > file.data.length) throw new Error('read out of range');
			bytesRead += length;
			return file.data.slice(offset, offset + length);
		},
		get bytesRead() {
			return bytesRead;
		}
	};
}

/** File `i` has content patternBytes(i + 1, …): nothing is held in memory but the current read. */
export function patternSource(files: readonly SourceFile[]): CountingSource {
	let bytesRead = 0;
	return {
		files,
		async read(index, offset, length) {
			const file = files[index];
			if (!file || offset + length > file.size) throw new Error('read out of range');
			bytesRead += length;
			return patternBytes(index + 1, offset, length);
		},
		get bytesRead() {
			return bytesRead;
		}
	};
}
