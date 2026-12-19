import { sha256 } from './protocol';

// The per-address limits (docs/signaling.md#limits), through Workers' rate limiting binding: it counts in
// Cloudflare's memory, per location, and stores nothing. It's given a hash of the address, never the
// address, so not even the limiter holds one.
//
// What a limit can and can't save: every request to /api/* runs the Worker and counts toward its 100,000
// daily requests, a refused one included, so no limit in here protects that quota. What a limit saves is
// the Durable Object work behind the request (requests, duration and rows written), which a refused
// request never reaches.

/** The bindings in wrangler.jsonc's "ratelimits". */
export type Limiter = 'HOST_UPGRADES' | 'SENDER_UPGRADES' | 'HEALTH_CHECKS' | 'STATS_READS';

/**
 * The part of an address that one subscriber controls: all of an IPv4 address, the first 64 bits of an
 * IPv6 address. ISPs hand out IPv6 at least a /64 at a time, so one machine can rotate through 2^64
 * addresses inside it; keying by the full address would give it as many fresh counters. An IPv4-mapped
 * IPv6 address (::ffff:192.0.2.1) is its IPv4 address. Anything unparseable is used as it is.
 */
export function addressKey(address: string): string {
	const trimmed = address.trim().toLowerCase();
	if (!trimmed.includes(':')) return trimmed;
	const groups = expandIpv6(trimmed);
	if (!groups) return trimmed;
	const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
	if (mapped) {
		const [high, low] = [groups[6]!, groups[7]!];
		return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
	}
	return `${groups
		.slice(0, 4)
		.map((group) => group.toString(16))
		.join(':')}::/64`;
}

/** The eight 16-bit groups of an IPv6 address, or null if it isn't one. Handles "::" and a dotted tail. */
function expandIpv6(address: string): number[] | null {
	const zone = address.indexOf('%');
	const text = zone === -1 ? address : address.slice(0, zone);
	const halves = text.split('::');
	if (halves.length > 2) return null;
	const parse = (part: string): number[] | null => {
		if (part === '') return [];
		const groups: number[] = [];
		const pieces = part.split(':');
		for (let i = 0; i < pieces.length; i++) {
			const piece = pieces[i]!;
			if (i === pieces.length - 1 && piece.includes('.')) {
				const octets = piece
					.split('.')
					.map((octet) => (/^\d{1,3}$/.test(octet) ? Number(octet) : NaN));
				if (octets.length !== 4 || octets.some((octet) => !(octet <= 255))) return null;
				groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
			} else if (/^[0-9a-f]{1,4}$/.test(piece)) {
				groups.push(parseInt(piece, 16));
			} else return null;
		}
		return groups;
	};
	const head = parse(halves[0]!);
	const tail = halves.length === 2 ? parse(halves[1]!) : [];
	if (!head || !tail) return null;
	if (halves.length === 1) return head.length === 8 ? head : null;
	const missing = 8 - head.length - tail.length;
	if (missing < 1) return null;
	return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/**
 * Whether the address is this machine's own: local development and the end-to-end tests, where Miniflare
 * reports the loopback address. Cloudflare never reports one for a visitor, who reaches it over the
 * internet, so exempting it changes nothing in production; it keeps a test suite that opens dozens of
 * links and senders from one address from tripping limits meant for strangers.
 */
export function isLoopback(address: string): boolean {
	const trimmed = address.trim().toLowerCase();
	// IPv4's 127.0.0.0/8, also when written as an IPv4-mapped IPv6 address.
	if (addressKey(trimmed).startsWith('127.')) return true;
	const groups = trimmed.includes(':') ? expandIpv6(trimmed) : null;
	return groups !== null && groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}

/**
 * Whether the request's address is still within `limiter`'s limit. Cloudflare always sets
 * CF-Connecting-IP in production (and clients can't override it); a request without one, which only
 * happens in tests and local development, isn't limited, and neither is the loopback address. The limiters are separate, so being refused one
 * kind of request never counts against another.
 */
export async function withinLimit(request: Request, env: Env, limiter: Limiter): Promise<boolean> {
	const address = request.headers.get('CF-Connecting-IP');
	if (!address || isLoopback(address)) return true;
	try {
		const key = await sha256(`${limiter}:${addressKey(address)}`);
		const { success } = await env[limiter].limit({ key });
		return success;
	} catch {
		// The limits protect availability; if the limiter itself fails, letting the request in is better.
		return true;
	}
}
