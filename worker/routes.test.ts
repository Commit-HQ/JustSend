import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from './index';
import { Client, ORIGIN, randomRoomId, upgrade } from './test-client';

// The Worker's answers before a socket reaches a Room (docs/signaling.md#connecting), and its other routes.

async function errorOf(response: Response): Promise<string> {
	expect(response.headers.get('content-type')).toContain('application/json');
	return ((await response.json()) as { error: string }).error;
}

describe('a WebSocket upgrade', () => {
	const roomId = randomRoomId();

	it('is required: a plain GET gets 426', async () => {
		const response = await exports.default.fetch(`${ORIGIN}/api/rooms/${roomId}?role=host&v=1`);
		expect(response.status).toBe(426);
		expect(await errorOf(response)).toBe('upgrade-required');
	});

	it('needs a 22-character base64url room id', async () => {
		for (const id of [
			'',
			'short',
			`${roomId}x`,
			`${roomId.slice(0, 21)}+`,
			`${roomId.slice(0, 21)}.`
		]) {
			const response = await upgrade(`/api/rooms/${id}?role=host&v=1`);
			expect(response.status, id).toBe(400);
			expect(await errorOf(response)).toBe('bad-room-id');
		}
	});

	it('needs a role of host or sender', async () => {
		for (const query of ['v=1', 'role=admin&v=1', 'role=HOST&v=1']) {
			const response = await upgrade(`/api/rooms/${roomId}?${query}`);
			expect(response.status, query).toBe(400);
			expect(await errorOf(response)).toBe('bad-role');
		}
	});

	it('needs version 1 of the contract', async () => {
		for (const query of ['role=host', 'role=host&v=2', 'role=sender&v=']) {
			const response = await upgrade(`/api/rooms/${roomId}?${query}`);
			expect(response.status, query).toBe(400);
			expect(await errorOf(response)).toBe('bad-version');
		}
	});

	it("needs an Origin equal to the request's own", async () => {
		for (const origin of [
			'http://evil.example',
			'http://localhost:5173',
			'https://localhost',
			'null'
		]) {
			const response = await upgrade(`/api/rooms/${roomId}?role=sender&v=1`, { Origin: origin });
			expect(response.status, origin).toBe(403);
			expect(await errorOf(response)).toBe('bad-origin');
		}
		const response = await exports.default.fetch(`${ORIGIN}/api/rooms/${roomId}?role=sender&v=1`, {
			headers: { Upgrade: 'websocket' }
		});
		expect(response.status).toBe(403);
	});

	it('checks in order: upgrade, then format, then Origin', async () => {
		const plain = await exports.default.fetch(`${ORIGIN}/api/rooms/bad?role=x`);
		expect(plain.status).toBe(426);
		const badOrigin = await upgrade('/api/rooms/bad?role=host&v=1', {
			Origin: 'http://evil.example'
		});
		expect(badOrigin.status).toBe(400);
	});

	it('limits a host to 20 rooms a minute from one address, counted apart from senders', async () => {
		const headers = { 'CF-Connecting-IP': '203.0.113.7' };
		const clients: Client[] = [];
		for (let i = 0; i < 20; i++) clients.push(await Client.open(randomRoomId(), 'host', headers));
		const refused = await upgrade(`/api/rooms/${randomRoomId()}?role=host&v=1`, headers);
		expect(refused.status).toBe(429);
		expect(await errorOf(refused)).toBe('rate-limited');
		clients.push(await Client.open(randomRoomId(), 'sender', headers));
		clients.push(await Client.open(randomRoomId(), 'host', { 'CF-Connecting-IP': '203.0.113.8' }));
		for (const client of clients) client.close();
	});

	it('answers a Durable Object that fails with 503 capacity, without details', async () => {
		const failing = {
			idFromName: () => ({}),
			get: () => ({
				fetch: () => Promise.reject(new Error('Exceeded allowed volume of requests in free tier'))
			})
		} as unknown as Env['ROOM'];
		const response = await worker.fetch(
			new Request(`${ORIGIN}/api/rooms/${roomId}?role=sender&v=1`, {
				headers: { Upgrade: 'websocket', Origin: ORIGIN }
			}),
			{ ...env, ROOM: failing }
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: 'capacity' });
	});
});

describe('/api/health', () => {
	it('answers 204 when the Worker can reach its Durable Objects', async () => {
		const response = await exports.default.fetch(`${ORIGIN}/api/health`);
		expect(response.status).toBe(204);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('answers 503 capacity when a Durable Object call fails', async () => {
		const failing = {
			getByName: () => ({ ping: () => Promise.reject(new Error('limit reached')) })
		} as unknown as Env['STATS'];
		const response = await worker.fetch(new Request(`${ORIGIN}/api/health`), {
			...env,
			STATS: failing
		});
		expect(response.status).toBe(503);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({ error: 'capacity' });
	});

	it('only answers GET and HEAD', async () => {
		const response = await exports.default.fetch(`${ORIGIN}/api/health`, { method: 'POST' });
		expect(response.status).toBe(405);
		expect(await errorOf(response)).toBe('method-not-allowed');
	});
});

describe('/api/stats', () => {
	it('answers the counters, cacheable for five minutes', async () => {
		const response = await exports.default.fetch(`${ORIGIN}/api/stats`);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('public, max-age=300');
		const body = (await response.json()) as { days: unknown[] };
		expect(Array.isArray(body.days)).toBe(true);
	});
});

describe('every /api answer', () => {
	it('is not cached, not sniffed and not framed', async () => {
		for (const path of ['/api/nope', '/api/rooms', '/api/rooms/a/b', '/api/health', '/api/stats']) {
			const response = await exports.default.fetch(`${ORIGIN}${path}`);
			expect(response.headers.get('x-content-type-options'), path).toBe('nosniff');
			expect(response.headers.get('referrer-policy'), path).toBe('no-referrer');
			expect(response.headers.get('content-security-policy'), path).toContain(
				"frame-ancestors 'none'"
			);
			expect(response.headers.get('access-control-allow-origin'), path).toBeNull();
			if (path !== '/api/stats')
				expect(response.headers.get('cache-control'), path).toBe('no-store');
		}
	});

	it('is a JSON 404 for an unknown address', async () => {
		for (const path of ['/api/rooms', '/api/rooms/a/b', '/api/healthz']) {
			const response = await exports.default.fetch(`${ORIGIN}${path}`);
			expect(response.status, path).toBe(404);
			expect(await errorOf(response)).toBe('not-found');
		}
	});
});
