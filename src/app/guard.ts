// Keeping the page alive while it matters: a "leave this page?" prompt, a Web Lock so the browser doesn't
// freeze the tab in the background, and a screen Wake Lock so a phone doesn't sleep mid-transfer. Every
// part is feature-detected and every failure ignored: they help, but nothing depends on them.

export interface PageGuard {
	/** Something would be lost by leaving: ask before the page unloads, and keep the tab from freezing. */
	setOpen(open: boolean): void;
	/** Files are moving: keep the screen on. */
	setBusy(busy: boolean): void;
}

export function createPageGuard(): PageGuard {
	let open = false;
	let busy = false;
	let releaseLock: (() => void) | null = null;
	let wakeLock: WakeLockSentinel | null = null;
	let requesting = false;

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
		if (!('wakeLock' in navigator)) return;
		requesting = true;
		navigator.wakeLock
			.request('screen')
			.then((sentinel) => {
				if (!busy) return sentinel.release();
				wakeLock = sentinel;
				sentinel.addEventListener('release', () => {
					if (wakeLock === sentinel) wakeLock = null;
				});
				return undefined;
			})
			// Refused (battery saver, no permission, a hidden page): the transfer goes on all the same.
			.catch(() => undefined)
			.finally(() => {
				requesting = false;
			});
	};

	// The browser drops a wake lock whenever the page is hidden; take it again when it's back.
	document.addEventListener('visibilitychange', requestWakeLock);

	return {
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
			}
		}
	};
}
