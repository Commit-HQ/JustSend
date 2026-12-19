import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('the Worker', () => {
	it('runs in the Workers runtime, with no ICE servers in tests', () => {
		expect(navigator.userAgent).toBe('Cloudflare-Workers');
		expect(JSON.parse(env.ICE_SERVERS)).toEqual([]);
	});

	it('answers an unknown /api address with a JSON 404', async () => {
		const response = await exports.default.fetch('http://localhost/api/nope');
		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(await response.json()).toEqual({ error: 'not-found' });
	});
});
