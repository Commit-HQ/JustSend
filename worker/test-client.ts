import { env, exports } from 'cloudflare:workers';
import { base64url } from './protocol';

// Test helpers: a browser's side of a Room, over real WebSocket upgrades through the Worker.

export const ORIGIN = 'http://localhost';

export function randomRoomId(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

export function randomToken(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function roomStub(roomId: string): DurableObjectStub {
	return env.ROOM.get(env.ROOM.idFromName(roomId));
}

export function upgrade(path: string, headers: Record<string, string> = {}): Promise<Response> {
	return exports.default.fetch(`${ORIGIN}${path}`, {
		headers: { Upgrade: 'websocket', Origin: ORIGIN, ...headers }
	});
}

// `any` because each test checks the shape of the frames it expects, field by field.
export type Frame = Record<string, any>;

export interface Closed {
	code: number;
	reason: string;
}

export class Client {
	private readonly queue: (Frame | string)[] = [];
	private waiting: ((frame: Frame | string) => void) | null = null;
	readonly closed: Promise<Closed>;

	private constructor(readonly ws: WebSocket) {
		ws.addEventListener('message', (event) => {
			const text = typeof event.data === 'string' ? event.data : '<binary>';
			let frame: Frame | string = text;
			try {
				frame = JSON.parse(text) as Frame;
			} catch {
				// pong and other plain text stay strings.
			}
			if (this.waiting) {
				this.waiting(frame);
				this.waiting = null;
			} else this.queue.push(frame);
		});
		this.closed = new Promise((resolve) => {
			ws.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }));
		});
	}

	static async open(
		roomId: string,
		role: 'host' | 'sender',
		headers: Record<string, string> = {}
	): Promise<Client> {
		const response = await upgrade(`/api/rooms/${roomId}?role=${role}&v=1`, headers);
		if (response.status !== 101 || !response.webSocket) {
			throw new Error(`upgrade refused: ${response.status} ${await response.text()}`);
		}
		response.webSocket.accept();
		return new Client(response.webSocket);
	}

	/** A host that has claimed the room. */
	static async host(
		roomId: string,
		token = randomToken()
	): Promise<{ client: Client; claimed: Frame }> {
		const client = await Client.open(roomId, 'host');
		client.send({ type: 'claim', token });
		const claimed = await client.next();
		if (typeof claimed === 'string' || claimed.type !== 'claimed') {
			throw new Error(`claim failed: ${JSON.stringify(claimed)}`);
		}
		return { client, claimed };
	}

	/** A sender that has joined the room. */
	static async sender(
		roomId: string,
		token = randomToken()
	): Promise<{ client: Client; joined: Frame }> {
		const client = await Client.open(roomId, 'sender');
		client.send({ type: 'join', token });
		const joined = await client.next();
		if (typeof joined === 'string' || joined.type !== 'joined') {
			throw new Error(`join failed: ${JSON.stringify(joined)}`);
		}
		return { client, joined };
	}

	send(frame: object | string | ArrayBuffer): void {
		this.ws.send(
			typeof frame === 'string' || frame instanceof ArrayBuffer ? frame : JSON.stringify(frame)
		);
	}

	/** The next frame, as an object (or the raw text if it isn't JSON). */
	next(timeoutMs = 2_000): Promise<Frame> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued as Frame);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no frame arrived')), timeoutMs);
			this.waiting = (frame) => {
				clearTimeout(timer);
				resolve(frame as Frame);
			};
		});
	}

	/** Resolves with what arrived within `ms`, without waiting for anything in particular. */
	async drain(ms = 100): Promise<(Frame | string)[]> {
		await new Promise((resolve) => setTimeout(resolve, ms));
		return this.queue.splice(0);
	}

	/** The close code, failing if the socket stays open. */
	closeCode(timeoutMs = 2_000): Promise<number> {
		return Promise.race([
			this.closed.then((closed) => closed.code),
			new Promise<number>((_, reject) =>
				setTimeout(() => reject(new Error('still open')), timeoutMs)
			)
		]);
	}

	close(code = 1000): void {
		try {
			this.ws.close(code);
		} catch {
			// Already closed by the server.
		}
	}
}
