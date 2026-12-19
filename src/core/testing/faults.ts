// Ready-made Intercepts for the in-memory transport: each one hits frame number `n` in one direction.
import type { Direction, Intercept } from './memory-transport';

const SENDER_TO_RECEIVER: Direction = 'a-to-b';

function at(
	n: number,
	direction: Direction,
	hit: (frame: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>[]
): Intercept {
	return (frame, context) =>
		context.direction === direction && context.index === n ? hit(frame) : [frame];
}

export function dropFrame(n: number, direction = SENDER_TO_RECEIVER): Intercept {
	return at(n, direction, () => []);
}

export function duplicateFrame(n: number, direction = SENDER_TO_RECEIVER): Intercept {
	return at(n, direction, (frame) => [frame, frame.slice()]);
}

/** Flips one bit of byte `offset` (negative counts from the end, so -1 hits the tag). */
export function corruptFrame(n: number, offset: number, direction = SENDER_TO_RECEIVER): Intercept {
	return at(n, direction, (frame) => {
		const copy = frame.slice();
		const i = offset < 0 ? copy.length + offset : offset;
		copy[i] = copy[i]! ^ 0x01;
		return [copy];
	});
}

/** Cuts the frame to `length` bytes. */
export function truncateFrame(
	n: number,
	length: number,
	direction = SENDER_TO_RECEIVER
): Intercept {
	return at(n, direction, (frame) => [frame.slice(0, length)]);
}

/** Appends bytes to the frame. */
export function extendFrame(n: number, extra: number, direction = SENDER_TO_RECEIVER): Intercept {
	return at(n, direction, (frame) => {
		const copy = new Uint8Array(frame.length + extra);
		copy.set(frame);
		return [copy];
	});
}

/** Holds frame `n` back and delivers it right after frame `n + 1`. */
export function swapWithNext(n: number, direction = SENDER_TO_RECEIVER): Intercept {
	let held: Uint8Array<ArrayBuffer> | null = null;
	return (frame, context) => {
		if (context.direction !== direction) return [frame];
		if (context.index === n) {
			held = frame;
			return [];
		}
		if (context.index === n + 1 && held) {
			const out = [frame, held];
			held = null;
			return out;
		}
		return [frame];
	};
}

/** Applies several intercepts in turn. */
export function combine(...intercepts: Intercept[]): Intercept {
	return (frame, context) => {
		let frames = [frame];
		for (const intercept of intercepts) frames = frames.flatMap((f) => intercept(f, context));
		return frames;
	};
}

/** XORs `mask` into byte `index` of `bytes`, in place. */
export function flipBit(bytes: Uint8Array, index: number, mask = 0x01): void {
	bytes[index] = bytes[index]! ^ mask;
}
