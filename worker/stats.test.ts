import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { utcDate, type Stats } from './stats';

// The anonymous daily counters behind /api/stats (docs/signaling.md#stats).

const stub = () => env.STATS.getByName('global');
const NOW = Date.UTC(2026, 11, 19, 12);

beforeEach(async () => {
	await runInDurableObject(stub(), (_, state) => {
		state.storage.sql.exec('DELETE FROM days');
	});
});

describe('the counters', () => {
	it('count each event per UTC day', async () => {
		await runInDurableObject(stub(), (stats: Stats) => {
			stats.record('ice-ok', NOW);
			stats.record('ice-ok', NOW);
			stats.record('ice-failed', NOW);
			stats.record('ice-ok', NOW + 12 * 3_600_000);
		});
		expect(
			await runInDurableObject(stub(), (stats: Stats) => stats.days(NOW + 12 * 3_600_000))
		).toEqual([
			{ date: '2026-12-19', iceFailed: 1, iceOk: 2 },
			{ date: '2026-12-20', iceFailed: 0, iceOk: 1 }
		]);
	});

	it('ignore anything but the two events', async () => {
		await runInDurableObject(stub(), (stats: Stats) => {
			// @ts-expect-error: what an RPC caller could send despite the types.
			stats.record('ice-maybe', NOW);
		});
		expect(await runInDurableObject(stub(), (stats: Stats) => stats.days(NOW))).toEqual([]);
	});

	it('keep 30 days and delete older ones', async () => {
		await runInDurableObject(stub(), (stats: Stats, state) => {
			for (let day = 40; day >= 1; day--) stats.record('ice-ok', NOW - day * 86_400_000);
			// The writes so far each pruned what was older than 30 days before them.
			expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM days').one().n).toBe(30);
			stats.record('ice-failed', NOW);
			const dates = state.storage.sql
				.exec<{ date: string }>('SELECT date FROM days ORDER BY date')
				.toArray()
				.map((row) => row.date);
			expect(dates).toHaveLength(30);
			expect(dates[0]).toBe(utcDate(NOW, 29));
			expect(dates.at(-1)).toBe('2026-12-19');
		});
	});

	it('only answer the last 30 days, oldest first, even before pruning', async () => {
		await runInDurableObject(stub(), (stats: Stats) => {
			stats.record('ice-ok', NOW - 31 * 86_400_000);
			stats.record('ice-ok', NOW);
		});
		expect(await runInDurableObject(stub(), (stats: Stats) => stats.days(NOW))).toEqual([
			{ date: '2026-12-19', iceFailed: 0, iceOk: 1 }
		]);
	});
});

describe('/api/stats', () => {
	it('answers { days: [{ date, iceFailed, iceOk }] }', async () => {
		await stub().record('ice-failed');
		await stub().record('ice-ok');
		await stub().record('ice-ok');
		const response = await exports.default.fetch('http://localhost/api/stats');
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('public, max-age=300');
		expect(await response.json()).toEqual({
			days: [{ date: utcDate(Date.now()), iceFailed: 1, iceOk: 2 }]
		});
	});
});
