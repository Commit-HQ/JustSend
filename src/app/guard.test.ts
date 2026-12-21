import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPageGuard, type WakeLockState } from './guard';

// The page guard's screen Wake Lock against a stand-in for the browser's: when it's asked for, let go of,
// taken again when the page is back in front, and what the page is told when the browser refuses.

class FakeSentinel extends EventTarget {
	released = false;
	release(): Promise<void> {
		if (!this.released) {
			this.released = true;
			this.dispatchEvent(new Event('release'));
		}
		return Promise.resolve();
	}
}

let visibility: DocumentVisibilityState;
let documentEvents: EventTarget;
let requests: number;
let refuse: boolean;
let sentinels: FakeSentinel[];

beforeEach(() => {
	visibility = 'visible';
	documentEvents = new EventTarget();
	requests = 0;
	refuse = false;
	sentinels = [];
	vi.stubGlobal('document', {
		get visibilityState() {
			return visibility;
		},
		addEventListener: documentEvents.addEventListener.bind(documentEvents)
	});
	vi.stubGlobal('navigator', {
		wakeLock: {
			request: () => {
				requests++;
				if (refuse) return Promise.reject(new DOMException('Not allowed', 'NotAllowedError'));
				const sentinel = new FakeSentinel();
				sentinels.push(sentinel);
				return Promise.resolve(sentinel);
			}
		}
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** Lets the Wake Lock's promises settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function guardWithStates() {
	const guard = createPageGuard();
	const states: WakeLockState[] = [];
	guard.onWakeLock((state) => states.push(state));
	return { guard, states };
}

/** The page is hidden or shown, as the browser does when the tab or window goes to the back. */
function setVisibility(next: DocumentVisibilityState) {
	visibility = next;
	if (next === 'hidden') for (const sentinel of sentinels) void sentinel.release();
	documentEvents.dispatchEvent(new Event('visibilitychange'));
}

describe('the page guard’s Wake Lock', () => {
	it('is taken while busy and let go of after', async () => {
		const { guard, states } = guardWithStates();
		expect(guard.canKeepScreenOn).toBe(true);
		guard.setBusy(true);
		await settle();
		expect(states).toEqual(['held']);

		guard.setBusy(false);
		expect(sentinels[0]?.released).toBe(true);
		expect(states).toEqual(['held', 'idle']);
	});

	it('is taken again when the page is back in front', async () => {
		const { guard, states } = guardWithStates();
		guard.setBusy(true);
		await settle();
		setVisibility('hidden');
		await settle();
		expect(requests).toBe(1);
		expect(states).toEqual(['held', 'idle']);

		setVisibility('visible');
		await settle();
		expect(requests).toBe(2);
		expect(states).toEqual(['held', 'idle', 'held']);
	});

	it('isn’t asked for while the page is hidden', async () => {
		const { guard } = guardWithStates();
		visibility = 'hidden';
		guard.setBusy(true);
		await settle();
		expect(requests).toBe(0);
	});

	it('says it was refused, and tries again when the page is back in front', async () => {
		const { guard, states } = guardWithStates();
		refuse = true;
		guard.setBusy(true);
		await settle();
		expect(states).toEqual(['refused']);

		refuse = false;
		setVisibility('hidden');
		setVisibility('visible');
		await settle();
		expect(states).toEqual(['refused', 'held']);
	});

	it('lets go of a lock that comes after it stopped being wanted', async () => {
		const { guard, states } = guardWithStates();
		guard.setBusy(true);
		guard.setBusy(false);
		await settle();
		expect(sentinels[0]?.released).toBe(true);
		expect(states).toEqual([]);
	});

	it('isn’t offered where the browser has no Wake Lock', () => {
		vi.stubGlobal('navigator', {});
		const guard = createPageGuard();
		expect(guard.canKeepScreenOn).toBe(false);
		guard.setBusy(true);
		guard.setBusy(false);
	});
});
