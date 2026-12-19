import { DurableObject } from 'cloudflare:workers';
import { isReportEvent, type ReportEvent } from './protocol';

// The single Stats object, named "global": anonymous daily counters of direct connections that could and
// couldn't be made (docs/signaling.md#stats). A row holds a UTC date and two numbers, nothing else, and
// rows older than 30 days are deleted.

export interface Day {
	date: string;
	iceFailed: number;
	iceOk: number;
}

export const KEPT_DAYS = 30;

/** The UTC date `days` before `now`, as YYYY-MM-DD. */
export function utcDate(now: number, days = 0): string {
	return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

export class Stats extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS days (
			date TEXT PRIMARY KEY,
			ice_failed INTEGER NOT NULL DEFAULT 0,
			ice_ok INTEGER NOT NULL DEFAULT 0
		)`);
	}

	/** Counts one report. `now` is only for tests. */
	record(event: ReportEvent, now: number = Date.now()): void {
		// Checked again here because RPC arguments aren't typed at runtime.
		if (!isReportEvent(event)) return;
		const column = event === 'ice-failed' ? 'ice_failed' : 'ice_ok';
		const date = utcDate(now);
		this.ctx.storage.sql.exec(
			`INSERT INTO days (date, ${column}) VALUES (?, 1)
			 ON CONFLICT (date) DO UPDATE SET ${column} = ${column} + 1`,
			date
		);
		// Deleting costs a row written only when there is a row to delete: once a day at most.
		this.ctx.storage.sql.exec('DELETE FROM days WHERE date < ?', utcDate(now, KEPT_DAYS - 1));
	}

	/** The kept days, oldest first. */
	days(now: number = Date.now()): Day[] {
		return this.ctx.storage.sql
			.exec<{ date: string; ice_failed: number; ice_ok: number }>(
				'SELECT date, ice_failed, ice_ok FROM days WHERE date >= ? ORDER BY date',
				utcDate(now, KEPT_DAYS - 1)
			)
			.toArray()
			.map((row) => ({ date: row.date, iceFailed: row.ice_failed, iceOk: row.ice_ok }));
	}

	/** The cheapest call there is, for /api/health: it proves the Worker can reach a Durable Object. */
	ping(): true {
		return true;
	}
}
