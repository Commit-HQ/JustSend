// How much of the browser's storage a batch may use. Pure, so it can be tested without a browser.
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
