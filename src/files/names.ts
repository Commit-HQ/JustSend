// File names from strangers, made safe to create on any computer.
//
// A sender's browser can announce any string as a file name. Before it touches a disk it becomes one name
// that Windows, macOS and Linux all accept, that Chrome's File System Access API accepts (it refuses more
// than the operating systems do), that can't pretend to be something it isn't, and that doesn't collide
// with another file in the same session. Pure functions, no DOM: they run in Node's tests as they are.
//
// The rules, and why:
// - Unicode NFC, so the same name typed on a Mac (which decomposes) and on Windows is one name.
// - Removed: control characters (Cc: C0, DEL, C1), every format character (Cf: the bidi controls
//   U+200E/F, U+061C, U+202A–E, U+2066–9, zero-width spaces and joiners, soft hyphen, BOM, tag
//   characters...), noncharacters and lone surrogates. Bidi controls can reverse how an extension reads
//   ("invoice\u202Etxt.exe" shows as "invoiceexe.txt"), and zero-width characters make two names that look
//   identical differ. Chrome refuses every Cf character in a file name, so keeping some (ZWJ inside emoji,
//   ZWNJ in Persian or Indic text) would make the folder mode fail where the browser mode succeeds. The
//   cost is small: an emoji family becomes its separate members, and joined scripts render unjoined.
// - Replaced with "_": / \ : * ? " < > |, which are path separators or invalid somewhere.
// - Every run of whitespace becomes one space, so "photo.jpg      .exe" can't hide its real extension
//   off the edge of a narrow column, and tabs or line separators can't break a line in the UI.
// - Leading and trailing dots, spaces and "~" are stripped. Windows drops trailing dots and spaces itself,
//   Chrome refuses names that start or end with them, and a leading dot would make the file hidden on
//   macOS and Linux: someone who asked for files should see every file they got. ".env" arrives as "env",
//   the way Chrome's own downloads name it.
// - Windows device names (CON, PRN, AUX, NUL, CLOCK$, CONIN$, CONOUT$, COM0–9, LPT0–9 and the
//   superscript ¹²³ variants), with or without an extension, get a "_" in front, as do desktop.ini and
//   thumbs.db, which Windows Explorer treats as its own.
// - Extensions the Windows shell runs or follows (.lnk, .scf, .url, .local, and a {CLSID} that hides the
//   real type) get ".download" appended, as Chrome does for downloads; Chrome refuses to create them.
// - A short name with "~" that could be read as a Windows 8.3 short name ("PROGRA~1.TXT") gets "_" instead,
//   because Chrome refuses those on Windows (CVE-2014-9390).
// - At most 255 UTF-8 bytes, the limit of APFS, ext4 and (in UTF-16 units, which is never more) NTFS. Cut
//   at a grapheme boundary, keeping the extension.
// - Never empty: whatever is left of nothing is "file".

/** The longest name, in UTF-8 bytes, that the common file systems accept. */
export const MAX_NAME_BYTES = 255;

/** Used when nothing usable is left of a name. */
export const FALLBACK_NAME = 'file';

const encoder = new TextEncoder();

/** Length of `text` in UTF-8 bytes. */
export function utf8Bytes(text: string): number {
	return encoder.encode(text).length;
}

// Lone surrogates can't be written as UTF-8 at all.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Control and format characters, and the noncharacters U+FDD0–FDEF and U+xFFFE/U+xFFFF in every plane.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/gu;
const FORBIDDEN = /[/\\:*?"<>|]/g;
const WHITESPACE = /\p{White_Space}+/gu;
const EDGES = /^[. ~]+|[. ~]+$/g;

const DEVICES = new Set([
	'con',
	'prn',
	'aux',
	'nul',
	'clock$',
	'conin$',
	'conout$',
	...['com', 'lpt'].flatMap((port) =>
		['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³'].map((digit) => port + digit)
	)
]);
const SHELL_FILES = new Set(['desktop.ini', 'thumbs.db']);
const SHELL_EXTENSIONS = new Set(['lnk', 'scf', 'url', 'local']);

// Extensions of two parts that read as one, so "backup.tar.gz" becomes "backup (2).tar.gz".
const DOUBLE_EXTENSION = /\.tar\.(?:gz|bz2|xz|zst|lz|lz4|lzma|br|z)$/i;
// An extension is a short final run after the last dot, with no spaces: "Mr. Smith" has none.
const EXTENSION = /\.[^. ]{1,16}$/u;

/** Splits a name into its stem and extension (with its dot), keeping the extension where possible. */
export function splitExtension(name: string): { stem: string; extension: string } {
	const match = DOUBLE_EXTENSION.exec(name) ?? EXTENSION.exec(name);
	if (!match || match.index === 0) return { stem: name, extension: '' };
	return { stem: name.slice(0, match.index), extension: match[0] };
}

function isDevice(name: string): boolean {
	const lower = name.toLowerCase();
	// Windows ignores everything after the first dot, and spaces before it ("con .txt" is the console).
	const beforeDot = lower.split('.', 1)[0]!.trimEnd();
	return DEVICES.has(beforeDot) || SHELL_FILES.has(lower);
}

function hasShellExtension(name: string): boolean {
	const dot = name.lastIndexOf('.');
	if (dot < 0) return false;
	const extension = name.slice(dot + 1).toLowerCase();
	return SHELL_EXTENSIONS.has(extension) || /^\{.*\}$/.test(extension);
}

// Mirrors Chrome's check for names that VFAT could confuse with a generated 8.3 short name.
function couldBeShortName(name: string): boolean {
	if (name.length > 12 || !name.includes('~') || /[\s"\\/[\]:+|<>=;?,*]/.test(name)) return false;
	const first = name.indexOf('.');
	if (first < 0) return name.length <= 8;
	return first === name.lastIndexOf('.') && first > 0 && first <= 8 && first + 4 >= name.length;
}

let segmenter: Intl.Segmenter | null | undefined;

/** Grapheme clusters, or code points where the engine has no Intl.Segmenter. */
function graphemes(text: string): string[] {
	segmenter ??= typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
	if (!segmenter) return Array.from(text);
	return Array.from(segmenter.segment(text), (part) => part.segment);
}

/** The longest start of `text` within `maxBytes` UTF-8 bytes, cut between graphemes. */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (utf8Bytes(text) <= maxBytes) return text;
	let kept = '';
	let used = 0;
	for (const cluster of graphemes(text)) {
		const size = utf8Bytes(cluster);
		if (used + size > maxBytes) {
			// One grapheme can be longer than the whole limit ("a" with a thousand accents). Then the start of
			// it is better than nothing, cut between code points.
			if (kept === '') {
				for (const point of cluster) {
					const pointSize = utf8Bytes(point);
					if (used + pointSize > maxBytes) break;
					kept += point;
					used += pointSize;
				}
			}
			break;
		}
		kept += cluster;
		used += size;
	}
	return kept;
}

/** Fits `stem` + `extension` in `maxBytes`, shortening the stem first and the extension only if it must. */
function fit(stem: string, extension: string, maxBytes: number): string {
	const room = maxBytes - utf8Bytes(extension);
	if (room < 1) return truncateUtf8(stem + extension, maxBytes);
	return truncateUtf8(stem, room).replace(EDGES, '') + extension;
}

// One pass of every rule. sanitizeName repeats it until nothing changes, because some rules can expose
// work for others: cutting a long name can leave a trailing dot, and removing a zero-width space can bring
// a combining accent next to its letter.
function pass(input: string): string {
	let name = input
		.replace(LONE_SURROGATE, '')
		.normalize('NFC')
		// Tabs and line breaks are control characters too, but they separated words: they become spaces.
		.replace(WHITESPACE, ' ')
		.replace(INVISIBLE, '')
		.normalize('NFC')
		.replace(FORBIDDEN, '_')
		.replace(WHITESPACE, ' ')
		.replace(EDGES, '');
	if (hasShellExtension(name)) name += '.download';
	if (isDevice(name)) name = '_' + name;
	if (couldBeShortName(name)) name = name.replaceAll('~', '_');
	if (utf8Bytes(name) > MAX_NAME_BYTES) {
		const { stem, extension } = splitExtension(name);
		name = fit(stem, extension, MAX_NAME_BYTES);
	}
	return name.replace(EDGES, '');
}

/**
 * Turns any string a sender announced into a safe, portable file name. Never throws and never returns an
 * empty string. Sanitizing a sanitized name changes nothing.
 */
export function sanitizeName(raw: unknown): string {
	let name = typeof raw === 'string' ? raw : '';
	for (let round = 0; round < 8; round++) {
		const next = pass(name);
		if (next === name) break;
		name = next;
	}
	return name === '' ? FALLBACK_NAME : name;
}

/** The form under which two names collide on a case-insensitive, normalization-insensitive disk. */
export function collisionKey(name: string): string {
	// NFKC and a round trip through upper case fold more than any one file system does ("ß" and "ss",
	// "ﬁ" and "fi"). Folding too much only costs an unneeded " (2)"; folding too little overwrites a file.
	return name.normalize('NFKC').toUpperCase().toLowerCase();
}

/** `name` with " (n)" before its extension, still within the length limit. */
export function numberedName(name: string, n: number): string {
	const { stem, extension } = splitExtension(name);
	const suffix = ` (${n})`;
	const room = MAX_NAME_BYTES - utf8Bytes(suffix + extension);
	const shortStem = truncateUtf8(stem, Math.max(room, 0)).replace(EDGES, '');
	return sanitizeName((shortStem || FALLBACK_NAME) + suffix + extension);
}

/** Hands out unique names within one session. */
export class NameRegistry {
	readonly #taken = new Set<string>();
	// Where to start numbering each name's next copy, so a batch of many same-named files doesn't try every
	// number it already handed out, which made claiming quadratic.
	readonly #next = new Map<string, number>();

	/** Sanitizes `raw` and returns a name no earlier claim in this registry collides with. */
	claim(raw: unknown): string {
		const name = sanitizeName(raw);
		let candidate = name;
		if (this.#taken.has(collisionKey(name))) {
			const key = collisionKey(name);
			let n = this.#next.get(key) ?? 2;
			do candidate = numberedName(name, n++);
			while (this.#taken.has(collisionKey(candidate)));
			this.#next.set(key, n);
		}
		this.#taken.add(collisionKey(candidate));
		return candidate;
	}

	/** Gives a name back, for a file that was abandoned before anyone saw it. */
	release(name: string): void {
		this.#taken.delete(collisionKey(name));
		// Its number may be free again: numbering starts over, so it's handed out before higher ones.
		this.#next.clear();
	}

	/** Forgets every name, when the session's files are cleared. */
	clear(): void {
		this.#taken.clear();
		this.#next.clear();
	}
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The folder a session's files go into, like "JustSend 2026-12-19 14.05", in local time. */
export function sessionFolderName(date: Date): string {
	const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	// A dot, not a colon: macOS shows ":" as "/" and Windows refuses it.
	return `JustSend ${day} ${pad(date.getHours())}.${pad(date.getMinutes())}`;
}
