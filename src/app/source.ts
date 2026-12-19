// The files a person picked, as core's Source: read straight from disk with File.slice(), never whole.
import { MAX_NAME_BYTES, MAX_TYPE_BYTES, type Source } from '../core';

const encoder = new TextEncoder();

/** `text` cut to at most `max` UTF-8 bytes, never in the middle of a character. */
export function truncateUtf8(text: string, max: number): string {
	if (encoder.encode(text).length <= max) return text;
	let out = '';
	let bytes = 0;
	for (const char of text) {
		const size = encoder.encode(char).length;
		if (bytes + size > max) break;
		out += char;
		bytes += size;
	}
	return out;
}

/**
 * The name to announce: the file's own, kept within the protocol's limit. A longer one keeps its end,
 * where the extension is, since the host's storage shortens names again anyway.
 */
export function announcedName(name: string): string {
	if (encoder.encode(name).length <= MAX_NAME_BYTES) return name || 'file';
	const dot = name.lastIndexOf('.');
	const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
	const stem = truncateUtf8(
		name.slice(0, name.length - extension.length),
		MAX_NAME_BYTES - encoder.encode(extension).length
	);
	return stem + extension;
}

export function fileSource(files: readonly File[]): Source {
	return {
		files: files.map((file) => ({
			name: announcedName(file.name),
			size: file.size,
			// A media type past the limit says nothing useful; leave it out rather than refuse the file.
			type: encoder.encode(file.type).length <= MAX_TYPE_BYTES ? file.type : '',
			lastModified: file.lastModified
		})),
		async read(index, offset, length) {
			const file = files[index];
			if (!file) throw new RangeError(`No file ${index}`);
			return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
		}
	};
}
