// Transfer speed and time left, from confirmed bytes over time. Pure: the caller passes the clock.

/** How quickly the average forgets: about the last few seconds count. */
export const SPEED_TAU_MS = 3_000;
/** No speed before this much of the transfer was observed: the first moments are mostly setup. */
export const SPEED_WARMUP_MS = 1_500;
/** Below this, the transfer is as good as stalled, and an estimate would be nonsense. */
export const STALLED_BYTES_PER_SECOND = 1_000;

/**
 * An exponentially weighted moving average of the confirmed bytes per second. Feed it the confirmed total
 * as it grows; it weights each interval by how long it lasted, so irregular samples are fine.
 */
export class SpeedMeter {
	#firstAt: number | null = null;
	#lastAt = 0;
	#lastBytes = 0;
	#rate: number | null = null;

	/** Records the confirmed total at time `at` (ms). A total that goes down starts over. */
	sample(at: number, confirmedBytes: number): void {
		if (this.#firstAt === null || confirmedBytes < this.#lastBytes) {
			this.#firstAt = at;
			this.#lastAt = at;
			this.#lastBytes = confirmedBytes;
			this.#rate = null;
			return;
		}
		const dt = at - this.#lastAt;
		if (dt <= 0) return;
		const instant = ((confirmedBytes - this.#lastBytes) * 1000) / dt;
		const weight = 1 - Math.exp(-dt / SPEED_TAU_MS);
		this.#rate = this.#rate === null ? instant : this.#rate + weight * (instant - this.#rate);
		this.#lastAt = at;
		this.#lastBytes = confirmedBytes;
	}

	/** Bytes per second, or null until it means something. */
	bytesPerSecond(): number | null {
		if (this.#firstAt === null || this.#rate === null) return null;
		if (this.#lastAt - this.#firstAt < SPEED_WARMUP_MS) return null;
		return Math.max(0, this.#rate);
	}

	reset(): void {
		this.#firstAt = null;
		this.#rate = null;
		this.#lastBytes = 0;
	}
}

/** Seconds until `remaining` bytes are done, or null with no speed or an (almost) stalled one. */
export function secondsLeft(remainingBytes: number, bytesPerSecond: number | null): number | null {
	if (bytesPerSecond === null || bytesPerSecond < STALLED_BYTES_PER_SECOND) return null;
	return Math.max(0, remainingBytes) / bytesPerSecond;
}
