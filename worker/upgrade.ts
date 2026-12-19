import { error } from './http';
import { withinLimit } from './limits';
import { PROTOCOL_VERSION, isRole, isRoomId } from './protocol';

// The checks a WebSocket upgrade to /api/rooms/{roomId} passes before it reaches a Room, in the order
// docs/signaling.md#connecting lists them.

/** The response that refuses the upgrade, or null if it may go on to the Room. */
export async function checkUpgrade(
	request: Request,
	roomId: string,
	env: Env
): Promise<Response | null> {
	if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
		return error('upgrade-required', 426);
	}
	const url = new URL(request.url);
	if (!isRoomId(roomId)) return error('bad-room-id', 400);
	const role = url.searchParams.get('role');
	if (!isRole(role)) return error('bad-role', 400);
	if (url.searchParams.get('v') !== PROTOCOL_VERSION) return error('bad-version', 400);
	// The pages and the API always share an origin, so this one rule covers local dev, previews and any
	// domain without configuration. Browsers always send Origin on a WebSocket upgrade.
	if (request.headers.get('Origin') !== url.origin) return error('bad-origin', 403);
	// Last, so a malformed request never counts. Hosts and senders have separate limits: a host creates a
	// room, a sender only joins one, and an office behind one address has many more senders than hosts.
	const limiter = role === 'host' ? 'HOST_UPGRADES' : 'SENDER_UPGRADES';
	if (!(await withinLimit(request, env, limiter))) return error('rate-limited', 429);
	return null;
}
