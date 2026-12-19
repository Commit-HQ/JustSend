// How much of the browser's storage a batch may use. Pure, so it can be tested without a browser.
//
// What the browsers allow one site (MDN, "Storage quotas and eviction criteria", checked December 2026):
// - Firefox: the smaller of 10% of the disk and 10 GiB (its limit for a whole site), unless the person
//   granted persistent storage, which allows half the disk, up to 8 TiB. Hence persist() in browser.ts.
// - Safari (macOS 14, iOS 17 and later): about 60% of the disk per origin, 80% for all sites together.
//   Safari also deletes a site's storage after 7 days of use without a visit, so leftovers go even if
//   JustSend is never opened again.
// - Chromium: 60% of the disk, persistent or not.
// navigator.storage.estimate() reports these numbers, rounded or padded, so the check keeps a margin.
import type { BatchCheck } from '../core/sink';

const MiB = 1024 * 1024;

/**
 * Room kept free beyond the estimate: browsers round and pad the usage they report, and a file system
 * needs some space of its own. 64 MiB, or 1% of the quota where that is more.
 */
export function safetyMargin(quota: number): number {
	return Math.max(64 * MiB, Math.floor(quota * 0.01));
}

/** Compares a batch with what navigator.storage.estimate() reported. No estimate means no answer: ok. */
export function checkQuota(totalBytes: number, estimate: StorageEstimate | null): BatchCheck {
	const quota = estimate?.quota;
	if (quota === undefined || !Number.isFinite(quota)) return { ok: true };
	const usage = estimate?.usage ?? 0;
	const available = Math.max(0, quota - usage - safetyMargin(quota));
	return totalBytes <= available
		? { ok: true }
		: { ok: false, reason: 'storage-full', availableBytes: available };
}
