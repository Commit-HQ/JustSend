// How long to wait before trying again, growing with each failure. Pure, so the schedule is tested.

export interface BackoffSchedule {
	/** The first wait. */
	readonly baseMs: number;
	/** Never wait longer than this. */
	readonly maxMs: number;
	/** Each wait is this many times the one before. */
	readonly factor: number;
	/** Up to this fraction is added or taken away at random, so many browsers don't retry in step. */
	readonly jitter: number;
}

/** Reopening the signaling socket. */
export const SOCKET_BACKOFF: BackoffSchedule = {
	baseMs: 1_000,
	maxMs: 30_000,
	factor: 2,
	jitter: 0.2
};

/** Another try at the direct connection, while both pages are open. */
export const LINK_BACKOFF: BackoffSchedule = {
	baseMs: 2_000,
	maxMs: 20_000,
	factor: 2,
	jitter: 0.2
};

/** The wait before try number `attempt` (0 is the first retry). `random` returns [0, 1). */
export function backoffDelay(
	attempt: number,
	schedule: BackoffSchedule,
	random: () => number = Math.random
): number {
	const step = Math.max(0, Math.floor(attempt));
	// Capped before multiplying, so a large attempt can't overflow to Infinity.
	const raw = Math.min(schedule.maxMs, schedule.baseMs * schedule.factor ** Math.min(step, 30));
	const spread = raw * schedule.jitter * (random() * 2 - 1);
	return Math.round(Math.min(schedule.maxMs, Math.max(0, raw + spread)));
}
