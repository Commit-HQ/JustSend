// GET /api/health, asked only after a socket failed before it opened (docs/signaling.md#health): a browser
// can't read the status of a failed WebSocket upgrade, so this tells "busy today" from "offline".

/**
 * - ok: the Worker and its Durable Objects answer; the failure was something else, so try again.
 * - busy: a daily Free plan limit is used up until 00:00 UTC.
 * - offline: no answer at all.
 */
export type Health = 'ok' | 'busy' | 'offline';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export async function checkHealth(
	fetchImpl: Fetch = (input, init) => fetch(input, init)
): Promise<Health> {
	let response: Response;
	try {
		response = await fetchImpl('/api/health', { cache: 'no-store', credentials: 'omit' });
	} catch {
		return 'offline';
	}
	// 503 is the Worker saying a Durable Object refused; 429 (Cloudflare's 1027 page) is Cloudflare itself
	// refusing before the Worker runs.
	if (response.status === 429 || response.status === 503) return 'busy';
	return 'ok';
}
