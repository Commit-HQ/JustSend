import { error, type HttpError } from './http';
import { PROTOCOL_VERSION, isRole, isRoomId, sha256, type Role } from './protocol';

// The checks a WebSocket upgrade to /api/rooms/{roomId} passes before it reaches a Room, in the order
// docs/signaling.md#connecting lists them.

export type Checked = { ok: true; roomId: string; role: Role } | { ok: false; response: Response };

function refuse(code: HttpError, status: number): Checked {
	return { ok: false, response: error(code, status) };
}

export async function checkUpgrade(request: Request, roomId: string, env: Env): Promise<Checked> {
	if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
		return refuse('upgrade-required', 426);
	}
	const url = new URL(request.url);
	if (!isRoomId(roomId)) return refuse('bad-room-id', 400);
	const role = url.searchParams.get('role');
	if (!isRole(role)) return refuse('bad-role', 400);
	if (url.searchParams.get('v') !== PROTOCOL_VERSION) return refuse('bad-version', 400);
	// The pages and the API always share an origin, so this one rule covers local dev, previews and any
	// domain without configuration. Browsers always send Origin on a WebSocket upgrade.
	if (request.headers.get('Origin') !== url.origin) return refuse('bad-origin', 403);
	if (role === 'host' && !(await mayCreateRoom(request, env))) return refuse('rate-limited', 429);
	return { ok: true, roomId, role };
}

/**
 * The per-address limit on host upgrades, through the rate limiting binding, which counts in Cloudflare's
 * memory and stores nothing. It is given a hash of the address, never the address. Cloudflare always sets
 * CF-Connecting-IP in production (and clients can't override it); a request without one, which only
 * happens in tests, isn't limited.
 */
async function mayCreateRoom(request: Request, env: Env): Promise<boolean> {
	const address = request.headers.get('CF-Connecting-IP');
	if (!address) return true;
	try {
		const { success } = await env.HOST_UPGRADES.limit({ key: await sha256(`host:${address}`) });
		return success;
	} catch {
		// The limit protects availability; if the limiter itself fails, letting the host in is the better outcome.
		return true;
	}
}
