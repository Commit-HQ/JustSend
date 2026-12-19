// Realistic fake data for the mock, hostile file names included: the layout must survive them.

import type { FileRow, TransferStats } from '../view';

const LONG_NAME =
	'Quarterly-financial-statements-and-auditor-notes-for-the-board-meeting-in-January-with-all-appendices-scanned-signatures-and-the-revised-forecast-exported-from-the-accounting-system-FINAL-v7.pdf';

/** Names a stranger might send: very long, right-to-left, emoji, and bidi controls that try to hide ".exe". */
export const HOSTILE_FILES: readonly Omit<FileRow, 'confirmed' | 'state'>[] = [
	{ id: 'f1', name: 'Contract — signed.pdf', size: 2_412_000 },
	{ id: 'f2', name: 'IMG_2041.HEIC', size: 3_108_000 },
	{ id: 'f3', name: LONG_NAME, size: 48_200_000 },
	{ id: 'f4', name: 'تقرير المشروع النهائي ٢٠٢٦.docx', size: 820_000 },
	{ id: 'f5', name: '🏖️ Holiday photos 👨‍👩‍👧‍👦 Split 2026.zip', size: 1_240_000_000 },
	{ id: 'f6', name: 'invoice\u202Egpj.exe', size: 12_400 },
	{ id: 'f7', name: 'חשבונית מס 2041.pdf', size: 96_000 },
	{ id: 'f8', name: 'notes \u2067مسودة\u2069 draft\u200B.txt', size: 3_200 }
];

/** A link of the real shape (a 43-character pin, a 22-character secret) on the site the mock runs on. */
export const LINK = `${location.origin}/to#v1.k7QmZr2xPvN4aT8wYhB3cLd9Fq5sJ0eU6gHn1VbR8oQ.iX2yTzM4pKcAaQ7nVbL0dQ`;

export const FOLDER = 'JustSend 2026-12-19 14.05';

export const total = (files: readonly { size: number }[]) =>
	files.reduce((sum, file) => sum + file.size, 0);

/**
 * The files `confirmed` bytes into a batch: earlier files done, one active, the rest queued, as a
 * sequential transfer would report them.
 */
export function progressFiles(
	files: readonly Omit<FileRow, 'confirmed' | 'state'>[],
	confirmed: number
): FileRow[] {
	let start = 0;
	return files.map((file) => {
		const got = Math.max(0, Math.min(file.size, confirmed - start));
		const state: FileRow['state'] =
			got >= file.size ? 'done' : confirmed >= start ? 'active' : 'queued';
		start += file.size;
		return { ...file, confirmed: got, state };
	});
}

/** Stats for a batch `confirmed` bytes in, at a speed that wanders a little like a real network. */
export function stats(
	totalBytes: number,
	confirmed: number,
	t: number,
	average = 38e6
): TransferStats {
	const speed = average * (1 + Math.sin(t / 1300) * 0.2);
	const done = confirmed >= totalBytes;
	return {
		totalBytes,
		confirmedBytes: Math.min(confirmed, totalBytes),
		bytesPerSecond: done ? null : speed,
		secondsLeft: done ? 0 : (totalBytes - confirmed) / speed
	};
}
