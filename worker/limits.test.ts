import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from './index';
import { addressKey, isLoopback } from './limits';
import { Client, ORIGIN, randomRoomId, upgrade } from './test-client';

// The per-address limits (docs/signaling.md#limits). The rate limiting binding's counters live for the
// whole test run, so every test uses addresses of its own.

async function errorOf(response: Response): Promise<string> {
	return ((await response.json()) as { error: string }).error;
}

const from = (address: string) => ({ 'CF-Connecting-IP': address });

describe('the address a limit counts', () => {
	it('is the whole IPv4 address', () => {
		expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
		expect(addressKey(' 203.0.113.7 ')).toBe('203.0.113.7');
	});

	it('is the /64 of an IPv6 address, however it is written', () => {
		const key = '2001:db8:1:2::/64';
		for (const address of [
			'2001:db8:1:2::1',
			'2001:db8:1:2:ffff:ffff:ffff:ffff',
			'2001:0db8:0001:0002:0000:0000:0000:0001',
			'2001:DB8:1:2:a:b:c:d',
			'2001:db8:1:2:0:0:192.0.2.1',
			'2001:db8:1:2::1%eth0'
		]) {
			expect(addressKey(address), address).toBe(key);
		}
		expect(addressKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
		expect(addressKey('::1')).toBe('0:0:0:0::/64');
		expect(addressKey('2001:db8::')).toBe('2001:db8:0:0::/64');
	});

	it('is the IPv4 address inside an IPv4-mapped IPv6 one', () => {
		expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
		expect(addressKey('::ffff:cb00:7107')).toBe('203.0.113.7');
	});

	it('is what was given, if it is not an address', () => {
		for (const text of ['unknown', '1:2:3', '1::2::3', '12345::', 'g::1', '::1.2.3.256'])
			expect(addressKey(text), text).toBe(text);
	});
});

describe('the loopback address', () => {
	it('is this machine, in IPv4, IPv6 and IPv4-mapped forms', () => {
		for (const address of ['127.0.0.1', '127.1.2.3', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'])
			expect(isLoopback(address), address).toBe(true);
		for (const address of [
			'128.0.0.1',
			'203.0.113.7',
			'::2',
			'::',
			'2001:db8::1',
			'::ffff:203.0.113.7',
			'x'
		])
			expect(isLoopback(address), address).toBe(false);
	});

	it('is never limited, as in local development and the end-to-end tests', async () => {
		const address = from('127.0.0.1');
		const clients: Client[] = [];
		for (let i = 0; i < 40; i++) clients.push(await Client.open(randomRoomId(), 'sender', address));
		for (let i = 0; i < 25; i++) clients.push(await Client.open(randomRoomId(), 'host', address));
		for (const client of clients) client.close();
	});
});

describe('the limits', () => {
	it('allow 20 host upgrades a minute from one IPv6 /64, however its addresses rotate', async () => {
		const clients: Client[] = [];
		for (let i = 1; i <= 20; i++) {
			clients.push(
				await Client.open(randomRoomId(), 'host', from(`2001:db8:20:1::${i.toString(16)}`))
			);
		}
		const refused = await upgrade(
			`/api/rooms/${randomRoomId()}?role=host&v=1`,
			from('2001:db8:20:1:dead:beef:0:1')
		);
		expect(refused.status).toBe(429);
		expect(await errorOf(refused)).toBe('rate-limited');
		// The next /64 is someone else.
		clients.push(await Client.open(randomRoomId(), 'host', from('2001:db8:20:2::1')));
		for (const client of clients) client.close();
	});

	it('allow 30 sender upgrades a minute from one address, counted apart from hosts', async () => {
		const address = from('198.51.100.30');
		const clients: Client[] = [];
		for (let i = 0; i < 30; i++) clients.push(await Client.open(randomRoomId(), 'sender', address));
		const refused = await upgrade(`/api/rooms/${randomRoomId()}?role=sender&v=1`, address);
		expect(refused.status).toBe(429);
		expect(await errorOf(refused)).toBe('rate-limited');
		// Senders used up their own limit, not the hosts'.
		clients.push(await Client.open(randomRoomId(), 'host', address));
		clients.push(await Client.open(randomRoomId(), 'sender', from('198.51.100.31')));
		for (const client of clients) client.close();
	});

	it('never count a malformed upgrade', async () => {
		const address = from('198.51.100.40');
		for (let i = 0; i < 40; i++) {
			const response = await upgrade(`/api/rooms/${randomRoomId()}?role=sender&v=1`, {
				...address,
				Origin: 'http://evil.example'
			});
			expect(response.status).toBe(403);
		}
		(await Client.open(randomRoomId(), 'sender', address)).close();
	});

	it('let /api/health call the Durable Object 60 times a minute, then answer 204 without it', async () => {
		let pings = 0;
		const stats = {
			getByName: () => ({
				ping: () => {
					pings++;
					return Promise.reject(new Error('limit reached'));
				}
			})
		} as unknown as Env['STATS'];
		const health = () =>
			worker.fetch(new Request(`${ORIGIN}/api/health`, { headers: from('198.51.100.60') }), {
				...env,
				STATS: stats
			});
		for (let i = 0; i < 60; i++) expect((await health()).status).toBe(503);
		// Not 429 or 503, which the pages read as "busy today": this address is only over for a minute.
		const over = await health();
		expect(over.status).toBe(204);
		expect(over.headers.get('cache-control')).toBe('no-store');
		expect(pings).toBe(60);
	});

	it('allow /api/stats 10 times a minute from one address', async () => {
		const stats = () =>
			exports.default.fetch(`${ORIGIN}/api/stats`, { headers: from('198.51.100.70') });
		for (let i = 0; i < 10; i++) expect((await stats()).status).toBe(200);
		const refused = await stats();
		expect(refused.status).toBe(429);
		expect(refused.headers.get('cache-control')).toBe('no-store');
		expect(await errorOf(refused)).toBe('rate-limited');
		expect(
			(await exports.default.fetch(`${ORIGIN}/api/stats`, { headers: from('198.51.100.71') }))
				.status
		).toBe(200);
	});
});
