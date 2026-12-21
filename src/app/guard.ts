// Keeping the page alive while it matters: a "leave this page?" prompt, a Web Lock so the browser doesn't
// freeze the tab in the background, and a screen Wake Lock so the device doesn't sleep: while files move,
// and on the receive page while the link waits, when the person turns that on. Every part is
// feature-detected and every failure ignored: they help, but nothing depends on them.

/**
 * The screen Wake Lock as it stands:
 * - held: the screen stays on.
 * - idle: not wanted, or wanted but the page isn't in front (the browser lets go of it then, and it's
 *   taken again when the page is back).
 * - refused: wanted, the page is in front, and the browser said no (battery saver, a permission).
 */
export type WakeLockState = 'held' | 'idle' | 'refused';

export interface PageGuard {
	/** Something would be lost by leaving: ask before the page unloads, and keep the tab from freezing. */
	setOpen(open: boolean): void;
	/** Keep the screen on, so the device doesn't sleep: files are moving, or the person asked for it. */
	setBusy(busy: boolean): void;
	/** False where the browser has no screen Wake Lock: the page then doesn't offer to keep it on. */
	readonly canKeepScreenOn: boolean;
	/** Told each time the Wake Lock's state changes. */
	onWakeLock(listener: (state: WakeLockState) => void): void;
}

export function createPageGuard(): PageGuard {
	let open = false;
	let busy = false;
	let releaseLock: (() => void) | null = null;
	let wakeLock: WakeLockSentinel | null = null;
	let requesting = false;
	let state: WakeLockState = 'idle';
	const listeners: ((state: WakeLockState) => void)[] = [];
	const canKeepScreenOn = 'wakeLock' in navigator;

	const setState = (next: WakeLockState) => {
		if (next === state) return;
		state = next;
		for (const listener of listeners) listener(state);
	};

	const onBeforeUnload = (event: BeforeUnloadEvent) => {
		// preventDefault is what current browsers need; returnValue covers older ones.
		event.preventDefault();
		event.returnValue = true;
	};

	const holdWebLock = () => {
		if (releaseLock || !navigator.locks?.request) return;
		const name = `justsend-active:${crypto.randomUUID()}`;
		const held = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		// Chrome doesn't freeze a background tab that holds a Web Lock.
		navigator.locks.request(name, () => held).catch(() => undefined);
	};

	const requestWakeLock = () => {
		if (!busy || wakeLock || requesting || document.visibilityState !== 'visible') return;
		if (!canKeepScreenOn) return;
		requesting = true;
		navigator.wakeLock
			.request('screen')
			.then((sentinel) => {
				if (!busy) return sentinel.release();
				wakeLock = sentinel;
				sentinel.addEventListener('release', () => {
					if (wakeLock !== sentinel) return;
					wakeLock = null;
					setState('idle');
				});
				setState('held');
				return undefined;
			})
			// Refused (battery saver, no permission, the page hidden meanwhile): what it was for goes on all the
			// same, and the page can say so. A page hidden meanwhile asks again once it's back.
			.catch(() => {
				if (busy && document.visibilityState === 'visible') setState('refused');
			})
			.finally(() => {
				requesting = false;
			});
	};

	// The browser drops a wake lock whenever the page is hidden; take it again when it's back.
	document.addEventListener('visibilitychange', requestWakeLock);

	return {
		canKeepScreenOn,
		onWakeLock(listener) {
			listeners.push(listener);
		},
		setOpen(next) {
			if (next === open) return;
			open = next;
			if (open) {
				addEventListener('beforeunload', onBeforeUnload);
				holdWebLock();
			} else {
				removeEventListener('beforeunload', onBeforeUnload);
				releaseLock?.();
				releaseLock = null;
			}
		},
		setBusy(next) {
			if (next === busy) return;
			busy = next;
			if (busy) requestWakeLock();
			else {
				const sentinel = wakeLock;
				wakeLock = null;
				sentinel?.release().catch(() => undefined);
				setState('idle');
			}
		}
	};
}
