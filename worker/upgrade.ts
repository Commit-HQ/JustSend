import { error, type HttpError } from './http';
import { withinLimit } from './limits';
import { PROTOCOL_VERSION, isRole, isRoomId, type Role } from './protocol';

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
	// Last, so a malformed request never counts. Hosts and senders have separate limits: a host creates a
	// room, a sender only joins one, and an office behind one address has many more senders than hosts.
	const limiter = role === 'host' ? 'HOST_UPGRADES' : 'SENDER_UPGRADES';
	if (!(await withinLimit(request, env, limiter))) return refuse('rate-limited', 429);
	return { ok: true, roomId, role };
}
