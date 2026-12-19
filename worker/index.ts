// The Worker. Cloudflare runs it only for /api/* (wrangler.jsonc): every other address is a static file.
// It only routes; the routes are in docs/signaling.md. Same origin only, so there is no CORS.

import { capacity, error, json, noContent } from './http';
import { withinLimit } from './limits';
import { iceServers } from './protocol';
import { checkUpgrade } from './upgrade';

export { Room } from './room';
export { Stats } from './stats';

const ROOM_PATH = /^\/api\/rooms\/([^/]*)$/;

async function room(request: Request, env: Env, roomId: string): Promise<Response> {
	const checked = await checkUpgrade(request, roomId, env);
	if (!checked.ok) return checked.response;
	try {
		// A broken ICE_SERVERS is a deployment mistake: refuse here rather than in the middle of a claim.
		iceServers(env.ICE_SERVERS);
	} catch {
		return error('internal', 500);
	}
	try {
		return await env.ROOM.get(env.ROOM.idFromName(checked.roomId)).fetch(request);
	} catch {
		return capacity();
	}
}

async function health(request: Request, env: Env): Promise<Response> {
	// Past its limit an address gets 204 without the Durable Object call. Not 429 or 503: the pages read
	// those as "busy today", and this address is only busy for the rest of the minute. A 204 makes a page
	// try its socket again later, and once the minute has passed, health asks the Durable Object again.
	if (!(await withinLimit(request, env, 'HEALTH_CHECKS'))) return noContent();
	try {
		await env.STATS.getByName('global').ping();
		return noContent();
	} catch {
		return capacity();
	}
}

async function stats(request: Request, env: Env): Promise<Response> {
	// No page asks for the counters; they're for whoever runs the site, who needs a few reads a day.
	if (!(await withinLimit(request, env, 'STATS_READS'))) return error('rate-limited', 429);
	try {
		const days = await env.STATS.getByName('global').days();
		// Five minutes in browsers and caches: the numbers are daily anyway, and each fetch is a request.
		return json({ days }, 200, 'public, max-age=300');
	} catch {
		return capacity();
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url);
		const roomId = ROOM_PATH.exec(pathname)?.[1];
		if (roomId !== undefined) return room(request, env, roomId);
		if (pathname === '/api/health' || pathname === '/api/stats') {
			if (request.method !== 'GET' && request.method !== 'HEAD')
				return error('method-not-allowed', 405);
			return pathname === '/api/health' ? health(request, env) : stats(request, env);
		}
		return error('not-found', 404);
	}
} satisfies ExportedHandler<Env>;
