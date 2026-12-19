// What every /api/* answer shares. These answers don't get public/_headers (that file only applies to
// static assets), so the Worker sets its own security headers.

const SECURITY_HEADERS: Record<string, string> = {
	'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Cross-Origin-Resource-Policy': 'same-origin',
	'Cross-Origin-Opener-Policy': 'same-origin'
};

/** Stable codes for every error the Worker answers with (docs/signaling.md). */
export type HttpError =
	| 'not-found'
	| 'method-not-allowed'
	| 'upgrade-required'
	| 'bad-room-id'
	| 'bad-role'
	| 'bad-version'
	| 'bad-origin'
	| 'rate-limited'
	| 'capacity'
	| 'internal';

export function withHeaders(response: Response, cacheControl = 'no-store'): Response {
	const headers = new Headers(response.headers);
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
	headers.set('Cache-Control', cacheControl);
	return new Response(response.body, { status: response.status, headers });
}

export function json(body: unknown, status = 200, cacheControl = 'no-store'): Response {
	return withHeaders(Response.json(body, { status }), cacheControl);
}

export function error(code: HttpError, status: number): Response {
	return json({ error: code }, status);
}

export function noContent(): Response {
	return withHeaders(new Response(null, { status: 204 }));
}

/**
 * The answer when a Durable Object can't be reached. On the Free plan that means a daily limit is used up
 * (requests, duration or storage), and Cloudflare doesn't document the exact errors for those, so every
 * failure is reported the same way: busy, try later. Nothing about the error itself is sent or logged.
 */
export function capacity(): Response {
	return error('capacity', 503);
}
