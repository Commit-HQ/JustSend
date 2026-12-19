// A small seeded generator, so randomized tests are reproducible from their seed.

/** mulberry32: returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function randomInt(random: () => number, min: number, maxInclusive: number): number {
	return min + Math.floor(random() * (maxInclusive - min + 1));
}

/** Deterministic file content: byte i is (i * 31 + seed) mod 256, computed lazily for any offset. */
export function patternBytes(
	seed: number,
	offset: number,
	length: number
): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) out[i] = ((offset + i) * 31 + seed) & 255;
	return out;
}
