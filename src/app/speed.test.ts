import { describe, expect, it } from 'vitest';
import { secondsLeft, SpeedMeter, SPEED_WARMUP_MS, STALLED_BYTES_PER_SECOND } from './speed';

/** Feeds `meter` a steady `rate` (bytes per second) every `step` ms for `ms`, from `start`. */
function feed(
	meter: SpeedMeter,
	start: { at: number; bytes: number },
	rate: number,
	ms: number,
	step = 500
) {
	let { at, bytes } = start;
	for (let t = 0; t < ms; t += step) {
		at += step;
		bytes += (rate * step) / 1000;
		meter.sample(at, bytes);
	}
	return { at, bytes };
}

describe('the speed meter', () => {
	it('says nothing until it has watched for a moment', () => {
		const meter = new SpeedMeter();
		expect(meter.bytesPerSecond()).toBeNull();
		meter.sample(0, 0);
		expect(meter.bytesPerSecond()).toBeNull();
		meter.sample(500, 1_000_000);
		expect(meter.bytesPerSecond()).toBeNull();
		meter.sample(SPEED_WARMUP_MS, 3_000_000);
		expect(meter.bytesPerSecond()).toBeCloseTo(2_000_000, -3);
	});

	it('settles on a steady rate', () => {
		const meter = new SpeedMeter();
		meter.sample(0, 0);
		feed(meter, { at: 0, bytes: 0 }, 10_000_000, 10_000);
		expect(meter.bytesPerSecond()).toBeCloseTo(10_000_000, -3);
	});

	it('follows a change within seconds, and forgets the old rate', () => {
		const meter = new SpeedMeter();
		meter.sample(0, 0);
		const end = feed(meter, { at: 0, bytes: 0 }, 10_000_000, 10_000);
		feed(meter, end, 2_000_000, 15_000);
		expect(meter.bytesPerSecond()).toBeGreaterThan(1_900_000);
		expect(meter.bytesPerSecond()).toBeLessThan(2_200_000);
	});

	it('falls towards zero when the transfer stalls', () => {
		const meter = new SpeedMeter();
		meter.sample(0, 0);
		const end = feed(meter, { at: 0, bytes: 0 }, 5_000_000, 5_000);
		feed(meter, end, 0, 30_000);
		expect(meter.bytesPerSecond()!).toBeLessThan(STALLED_BYTES_PER_SECOND);
	});

	it('weights irregular samples by how long they lasted', () => {
		const meter = new SpeedMeter();
		meter.sample(0, 0);
		meter.sample(100, 100_000);
		meter.sample(3_000, 3_000_000);
		meter.sample(3_050, 3_050_000);
		expect(meter.bytesPerSecond()).toBeCloseTo(1_000_000, -3);
	});

	it('starts over when the total goes down, and after reset', () => {
		const meter = new SpeedMeter();
		meter.sample(0, 0);
		feed(meter, { at: 0, bytes: 0 }, 1_000_000, 5_000);
		meter.sample(6_000, 10);
		expect(meter.bytesPerSecond()).toBeNull();
		meter.reset();
		expect(meter.bytesPerSecond()).toBeNull();
	});
});

describe('time left', () => {
	it('is unknown without a speed or when stalled', () => {
		expect(secondsLeft(1_000_000, null)).toBeNull();
		expect(secondsLeft(1_000_000, 0)).toBeNull();
		expect(secondsLeft(1_000_000, STALLED_BYTES_PER_SECOND - 1)).toBeNull();
	});

	it('is what remains over the speed', () => {
		expect(secondsLeft(10_000_000, 2_000_000)).toBe(5);
		expect(secondsLeft(-5, 2_000_000)).toBe(0);
	});
});
