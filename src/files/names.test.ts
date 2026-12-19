import { describe, expect, it } from 'vitest';
import {
	collisionKey,
	MAX_NAME_BYTES,
	NameRegistry,
	numberedName,
	sanitizeName,
	sessionFolderName,
	splitExtension,
	truncateUtf8,
	utf8Bytes
} from './names';

// What no sanitized name may contain, whatever went in.
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}/\\:*?"<>|]/u;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertSafe(name: string): void {
	expect(name).not.toBe('');
	expect(name).not.toMatch(FORBIDDEN);
	expect(name).not.toMatch(LONE_SURROGATE);
	expect(name).not.toMatch(/^[. ~]|[. ~]$/);
	expect(name).not.toMatch(/\s{2}|[^\S ]/u);
	expect(name).toBe(name.normalize('NFC'));
	expect(utf8Bytes(name)).toBeLessThanOrEqual(MAX_NAME_BYTES);
	expect(sanitizeName(name)).toBe(name);
}

describe('sanitizeName', () => {
	it.each([
		['report.pdf', 'report.pdf'],
		['Holiday photo 01.JPG', 'Holiday photo 01.JPG'],
		['résumé.docx', 'résumé.docx'],
		['日本語のファイル.txt', '日本語のファイル.txt'],
		['emoji 🎉.png', 'emoji 🎉.png']
	])('keeps an ordinary name: %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it('normalizes to NFC', () => {
		expect(sanitizeName('re\u0301sume\u0301.txt')).toBe('r\u00e9sum\u00e9.txt');
	});

	it.each([
		['\u0000a\u0001b\u001fc\u007fd\u0080e\u009f.txt', 'abcde.txt'],
		['line\nbreak.txt', 'line break.txt'],
		['tab\there.txt', 'tab here.txt']
	])('removes control characters: %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it.each(['\u200e', '\u200f', '\u061c', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e'])(
		'removes the bidi control U+%s',
		(control) => {
			expect(sanitizeName(`a${control}b.txt`)).toBe('ab.txt');
		}
	);

	it.each(['\u2066', '\u2067', '\u2068', '\u2069'])('removes the bidi isolate %j', (control) => {
		expect(sanitizeName(`a${control}b.txt`)).toBe('ab.txt');
	});

	it('defeats the right-to-left override trick', () => {
		// Displays as "invoicefdp.exe" reversed into "invoiceexe.pdf" in many file managers.
		expect(sanitizeName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
	});

	it.each([
		['zero-width space', 'photo\u200B.jpg', 'photo.jpg'],
		['zero-width joiner', 'a\u200Db.txt', 'ab.txt'],
		['zero-width non-joiner', 'a\u200Cb.txt', 'ab.txt'],
		['word joiner', 'a\u2060b.txt', 'ab.txt'],
		['byte order mark', '\uFEFFname.txt', 'name.txt'],
		['soft hyphen', 'na\u00ADme.txt', 'name.txt'],
		['tag characters', 'flag\u{E0067}\u{E0062}.png', 'flag.png'],
		['interlinear annotation', 'a\uFFF9b.txt', 'ab.txt']
	])('removes invisible format characters: %s', (_, raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it('composes an accent that a removed character separated from its letter', () => {
		expect(sanitizeName('e\u200B\u0301.txt')).toBe('\u00e9.txt');
	});

	it('removes noncharacters and lone surrogates', () => {
		expect(sanitizeName('a\uFDD0b\uFFFEc\u{1FFFF}d.txt')).toBe('abcd.txt');
		expect(sanitizeName('a\uD800b\uDC00c.txt')).toBe('abc.txt');
		expect(sanitizeName('ok\u{1F600}.txt')).toBe('ok\u{1F600}.txt');
	});

	it.each([
		['a/b.txt', 'a_b.txt'],
		['a\\b.txt', 'a_b.txt'],
		['C:\\Windows\\evil.dll', 'C__Windows_evil.dll'],
		['what?.txt', 'what_.txt'],
		['a*b<c>d|e"f:g.txt', 'a_b_c_d_e_f_g.txt'],
		['../../etc/passwd', '_.._etc_passwd'],
		['..\\..\\boot.ini', '_.._boot.ini']
	])('replaces separators and invalid characters: %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it.each(['.', '..', '...', ' ', '. .', '~', '', '\u200B', '\u202E\u202D', '\u0000'])(
		'falls back to "file" for %j',
		(raw) => {
			expect(sanitizeName(raw)).toBe('file');
		}
	);

	it.each([null, undefined, 42, {}, ['a']])('falls back to "file" for a non-string: %j', (raw) => {
		expect(sanitizeName(raw)).toBe('file');
	});

	it.each([
		['name.txt.', 'name.txt'],
		['name.txt   ', 'name.txt'],
		['name. . .', 'name'],
		['  name.txt', 'name.txt'],
		['name~', 'name']
	])('strips trailing dots and spaces: %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it.each([
		['.bashrc', 'bashrc'],
		['.env', 'env'],
		['..hidden', 'hidden'],
		['._resource', '_resource'],
		['.tar.gz', 'tar.gz']
	])('makes hidden files visible: %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it('collapses whitespace that could push an extension out of sight', () => {
		expect(sanitizeName('photo.jpg' + ' '.repeat(80) + '.exe')).toBe('photo.jpg .exe');
		expect(sanitizeName('a\u3000\u00a0\u2028b.txt')).toBe('a b.txt');
	});

	it.each([
		['CON', '_CON'],
		['con', '_con'],
		['Con.txt', '_Con.txt'],
		['NUL.tar.gz', '_NUL.tar.gz'],
		['aux .txt', '_aux .txt'],
		['PRN', '_PRN'],
		['COM1', '_COM1'],
		['com9.log', '_com9.log'],
		['COM0', '_COM0'],
		['LPT1', '_LPT1'],
		['lpt9.bin', '_lpt9.bin'],
		['COM¹', '_COM¹'],
		['com².txt', '_com².txt'],
		['LPT³', '_LPT³'],
		['CLOCK$', '_CLOCK$'],
		['CONIN$', '_CONIN$'],
		['conout$.txt', '_conout$.txt'],
		['desktop.ini', '_desktop.ini'],
		['Thumbs.db', '_Thumbs.db'],
		['CON.', '_CON'],
		['nul...', '_nul']
	])('defuses the Windows reserved name %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it.each(['CONSOLE.txt', 'COM10', 'LPT', 'nullable.js', 'auxiliary', 'my CON.txt', 'COM1x'])(
		'leaves names that only start like a device: %j',
		(raw) => {
			expect(sanitizeName(raw)).toBe(raw);
		}
	);

	it.each([
		['shortcut.lnk', 'shortcut.lnk.download'],
		['Shortcut.LNK', 'Shortcut.LNK.download'],
		['explorer.scf', 'explorer.scf.download'],
		['link.url', 'link.url.download'],
		['app.exe.local', 'app.exe.local.download'],
		[
			'file.{20D04FE0-3AEA-1069-A2D8-08002B30309D}',
			'file.{20D04FE0-3AEA-1069-A2D8-08002B30309D}.download'
		]
	])('neutralizes the shell extension of %j', (raw, expected) => {
		expect(sanitizeName(raw)).toBe(expected);
	});

	it('avoids names that look like Windows 8.3 short names', () => {
		expect(sanitizeName('PROGRA~1.TXT')).toBe('PROGRA_1.TXT');
		expect(sanitizeName('a~b')).toBe('a_b');
		expect(sanitizeName('long name with ~ tilde.txt')).toBe('long name with ~ tilde.txt');
	});

	describe('length', () => {
		it('cuts to 255 UTF-8 bytes and keeps the extension', () => {
			const name = sanitizeName('a'.repeat(400) + '.pdf');
			expect(utf8Bytes(name)).toBe(255);
			expect(name.endsWith('.pdf')).toBe(true);
		});

		it('never splits a multi-byte character', () => {
			const name = sanitizeName('é'.repeat(200) + '.txt');
			expect(utf8Bytes(name)).toBeLessThanOrEqual(255);
			expect(name).toBe('é'.repeat(125) + '.txt');
		});

		it('never splits an emoji sequence', () => {
			// A skin-toned thumbs up: two code points, eight bytes, one grapheme.
			const thumb = '\u{1F44D}\u{1F3FD}';
			const name = sanitizeName(thumb.repeat(40) + '.png');
			expect(utf8Bytes(name)).toBeLessThanOrEqual(255);
			expect(name).toBe(thumb.repeat(31) + '.png');
		});

		it('never splits a letter from its accents', () => {
			const name = sanitizeName('x' + 'a\u0301\u0302'.repeat(100) + '.txt');
			expect(name.endsWith('.txt')).toBe(true);
			// NFC makes "a" + U+0301 one character, "á", and U+0302 stays a separate accent on it.
			expect(name.replace(/\.txt$/, '').slice(-2)).toBe('\u00e1\u0302');
		});

		it('keeps the start of one grapheme longer than the whole limit', () => {
			const name = sanitizeName('a' + '\u0301'.repeat(300));
			expect(name.startsWith('\u00e1\u0301')).toBe(true);
			expect(utf8Bytes(name)).toBeLessThanOrEqual(255);
		});

		it('treats an overlong ending as part of the name, not an extension', () => {
			const name = sanitizeName('a.' + 'b'.repeat(400));
			expect(utf8Bytes(name)).toBe(255);
			expect(name.startsWith('a.b')).toBe(true);
		});

		it('does not leave a trailing dot or space where it cut', () => {
			const name = sanitizeName('a'.repeat(250) + ' . ' + 'b'.repeat(20) + '.txt');
			assertSafe(name);
		});
	});

	it('is stable when applied twice to tricky inputs', () => {
		for (const raw of [
			'.~.~CON.txt~',
			' . lpt1 . lnk ',
			'~1.TXT',
			'x'.repeat(300) + '.lnk',
			'\u202E' + 'a'.repeat(260) + '.{x}',
			'aux.' + 'é'.repeat(200)
		]) {
			assertSafe(sanitizeName(raw));
		}
	});
});

describe('splitExtension', () => {
	it.each([
		['report.pdf', 'report', '.pdf'],
		['archive.tar.gz', 'archive', '.tar.gz'],
		['backup.TAR.ZST', 'backup', '.TAR.ZST'],
		['no extension', 'no extension', ''],
		['Mr. Smith', 'Mr. Smith', ''],
		['tar.gz', 'tar', '.gz'],
		['a.verylongextensionname', 'a.verylongextensionname', '']
	])('%j → %j + %j', (name, stem, extension) => {
		expect(splitExtension(name)).toEqual({ stem, extension });
	});
});

describe('truncateUtf8', () => {
	it('leaves short text alone', () => {
		expect(truncateUtf8('abc', 3)).toBe('abc');
	});

	it('stops before a grapheme that would not fit', () => {
		expect(truncateUtf8('ab\u{1F600}', 5)).toBe('ab');
		expect(truncateUtf8('ab\u{1F600}', 6)).toBe('ab\u{1F600}');
	});
});

describe('NameRegistry', () => {
	it('numbers names that collide', () => {
		const names = new NameRegistry();
		expect(names.claim('report.pdf')).toBe('report.pdf');
		expect(names.claim('report.pdf')).toBe('report (2).pdf');
		expect(names.claim('report.pdf')).toBe('report (3).pdf');
	});

	it('treats names differing only in case as the same', () => {
		const names = new NameRegistry();
		expect(names.claim('Report.pdf')).toBe('Report.pdf');
		expect(names.claim('report.PDF')).toBe('report (2).PDF');
		expect(names.claim('REPORT.pdf')).toBe('REPORT (3).pdf');
	});

	it('treats names differing only in normalization as the same', () => {
		const names = new NameRegistry();
		expect(names.claim('caf\u00e9.txt')).toBe('caf\u00e9.txt');
		expect(names.claim('cafe\u0301.txt')).toBe('caf\u00e9 (2).txt');
		expect(names.claim('CAF\u00c9.txt')).toBe('CAF\u00c9 (3).txt');
	});

	it('collides names that sanitize to the same', () => {
		const names = new NameRegistry();
		expect(names.claim('a/b.txt')).toBe('a_b.txt');
		expect(names.claim('a:b.txt')).toBe('a_b (2).txt');
		expect(names.claim('a\u200Bb.txt')).toBe('ab.txt');
	});

	it('skips a number a sender already used', () => {
		const names = new NameRegistry();
		expect(names.claim('a (2).txt')).toBe('a (2).txt');
		expect(names.claim('a.txt')).toBe('a.txt');
		expect(names.claim('a.txt')).toBe('a (3).txt');
	});

	it('numbers before a double extension', () => {
		const names = new NameRegistry();
		names.claim('backup.tar.gz');
		expect(names.claim('backup.tar.gz')).toBe('backup (2).tar.gz');
	});

	it('numbers names without an extension and the fallback name', () => {
		const names = new NameRegistry();
		expect(names.claim('')).toBe('file');
		expect(names.claim('...')).toBe('file (2)');
		expect(names.claim('README')).toBe('README');
		expect(names.claim('readme')).toBe('readme (2)');
	});

	it('keeps numbered names within the length limit', () => {
		const names = new NameRegistry();
		const long = 'é'.repeat(200) + '.txt';
		const first = names.claim(long);
		const second = names.claim(long);
		expect(utf8Bytes(first)).toBeLessThanOrEqual(255);
		expect(utf8Bytes(second)).toBeLessThanOrEqual(255);
		expect(second.endsWith(' (2).txt')).toBe(true);
		expect(collisionKey(second)).not.toBe(collisionKey(first));
	});

	it('gives back a released name and forgets everything on clear', () => {
		const names = new NameRegistry();
		names.claim('a.txt');
		names.release('a.txt');
		expect(names.claim('a.txt')).toBe('a.txt');
		names.clear();
		expect(names.claim('a.txt')).toBe('a.txt');
	});

	it('handles thousands of collisions', () => {
		const names = new NameRegistry();
		const seen = new Set<string>();
		for (let i = 0; i < 2000; i++) seen.add(collisionKey(names.claim('same.bin')));
		expect(seen.size).toBe(2000);
	});
});

describe('numberedName', () => {
	it('inserts the number before the extension', () => {
		expect(numberedName('photo.jpg', 2)).toBe('photo (2).jpg');
		expect(numberedName('photo', 12)).toBe('photo (12)');
	});
});

describe('sessionFolderName', () => {
	it('uses local time with a dot between hours and minutes', () => {
		expect(sessionFolderName(new Date(2026, 11, 19, 14, 5))).toBe('JustSend 2026-12-19 14.05');
		expect(sessionFolderName(new Date(2027, 0, 2, 3, 4))).toBe('JustSend 2027-01-02 03.04');
	});

	it('is already a safe name', () => {
		const name = sessionFolderName(new Date(2026, 11, 19, 14, 5));
		expect(sanitizeName(name)).toBe(name);
	});
});

// Random names, from a seeded generator so a failure can be replayed: the output is always safe.
describe('sanitizeName, on random Unicode', () => {
	function mulberry32(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	// Weighted towards the characters that matter: the forbidden ones, dots, spaces, tildes, invisible
	// characters, combining marks, surrogates (paired or not) and astral code points.
	const interesting = [
		...'/\\:*?"<>|. ~.'.split(''),
		'\u0000',
		'\u001f',
		'\u007f',
		'\u0085',
		'\u00a0',
		'\u00ad',
		'\u0301',
		'\u061c',
		'\u200b',
		'\u200d',
		'\u200e',
		'\u2028',
		'\u202e',
		'\u2066',
		'\u3000',
		'\ufeff',
		'\ufdd0',
		'\uffff',
		'\ud800',
		'\udc00',
		'\u{1F600}',
		'\u{E0041}',
		'CON',
		'lpt¹',
		'.lnk',
		'.tar.gz'
	];

	function randomName(random: () => number): string {
		const length = Math.floor(random() * (random() < 0.1 ? 400 : 40));
		let name = '';
		for (let i = 0; i < length; i++) {
			const roll = random();
			if (roll < 0.35) name += interesting[Math.floor(random() * interesting.length)];
			else if (roll < 0.6) name += String.fromCharCode(0x20 + Math.floor(random() * 0x5f));
			else if (roll < 0.85) name += String.fromCharCode(Math.floor(random() * 0x10000));
			else name += String.fromCodePoint(Math.floor(random() * 0x110000));
		}
		return name;
	}

	it('never produces an unsafe or unstable name', () => {
		const random = mulberry32(0x5eed);
		for (let i = 0; i < 3000; i++) {
			const raw = randomName(random);
			const name = sanitizeName(raw);
			try {
				assertSafe(name);
			} catch (error) {
				throw new Error(
					`Seed 0x5eed, case ${i}: ${JSON.stringify(raw)} → ${JSON.stringify(name)}`,
					{
						cause: error
					}
				);
			}
		}
	});

	it('keeps numbered names safe and distinct', () => {
		const random = mulberry32(0xd00d);
		const names = new NameRegistry();
		const keys = new Set<string>();
		for (let i = 0; i < 500; i++) {
			// Few distinct stems, so collisions are common.
			const raw = randomName(random).slice(0, 3) + (random() < 0.5 ? '.txt' : '');
			const name = names.claim(raw);
			assertSafe(name);
			expect(keys.has(collisionKey(name))).toBe(false);
			keys.add(collisionKey(name));
		}
	});
});
