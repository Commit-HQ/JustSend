// What goes inside a sealed signal (docs/protocol.md §6 leaves the payload to the app): the SDP offer and
// answer, trickled ICE candidates and end-of-candidates, as UTF-8 JSON `{"kind": …}`. Pure.

export type SignalPayload =
	| { kind: 'description'; type: 'offer' | 'answer'; sdp: string }
	| {
			kind: 'candidate';
			candidate: string;
			sdpMid: string | null;
			sdpMLineIndex: number | null;
			usernameFragment: string | null;
	  }
	| { kind: 'end-of-candidates' };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeSignal(payload: SignalPayload): Uint8Array {
	return encoder.encode(JSON.stringify(payload));
}

const stringOrNull = (value: unknown): value is string | null =>
	value === null || typeof value === 'string';

/** The payload, or null if it isn't one. It was authenticated, but a peer's bug mustn't throw here. */
export function decodeSignal(bytes: Uint8Array): SignalPayload | null {
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(bytes));
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const p = value as Record<string, unknown>;
	switch (p.kind) {
		case 'description':
			return (p.type === 'offer' || p.type === 'answer') && typeof p.sdp === 'string'
				? { kind: 'description', type: p.type, sdp: p.sdp }
				: null;
		case 'candidate': {
			const line = p.sdpMLineIndex ?? null;
			if (
				typeof p.candidate !== 'string' ||
				!stringOrNull(p.sdpMid ?? null) ||
				!(line === null || (typeof line === 'number' && Number.isInteger(line) && line >= 0)) ||
				!stringOrNull(p.usernameFragment ?? null)
			) {
				return null;
			}
			return {
				kind: 'candidate',
				candidate: p.candidate,
				sdpMid: (p.sdpMid as string | null | undefined) ?? null,
				sdpMLineIndex: line as number | null,
				usernameFragment: (p.usernameFragment as string | null | undefined) ?? null
			};
		}
		case 'end-of-candidates':
			return { kind: 'end-of-candidates' };
		default:
			return null;
	}
}
