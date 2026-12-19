// One polite live region per page for state changes ("Receiving files", "Delivered"), never for progress
// ticks: progress is on the page for whoever looks, and a screen reader shouldn't recite it.

let region: HTMLElement | null = null;
let last = '';
let clear: ReturnType<typeof setTimeout> | undefined;

/** Puts the live region in the page early: regions that appear with their first message are often missed. */
export function initAnnouncer(): HTMLElement {
	if (region?.isConnected) return region;
	region = document.createElement('div');
	region.className = 'visually-hidden';
	region.setAttribute('role', 'status');
	region.setAttribute('aria-live', 'polite');
	document.body.append(region);
	return region;
}

/** Announces `message` politely. A repeat of the last message is still announced. */
export function announce(message: string): void {
	const live = initAnnouncer();
	// VoiceOver skips a message identical to the previous one; an invisible no-break space makes it differ.
	const text = message === last ? `${message}\u00a0` : message;
	last = text;
	clearTimeout(clear);
	live.textContent = '';
	// A separate frame, so the change registers as new content even when the region was just created.
	requestAnimationFrame(() => {
		live.textContent = text;
	});
	// No stale status left behind for someone browsing the page later.
	clear = setTimeout(() => {
		live.textContent = '';
	}, 7000);
}

/**
 * Announces a message only when its key changes, so drawing the same state again says nothing. Each thing
 * announced needs its own: sharing one, a status and a notice would take turns being new, and both would be
 * spoken again at every redraw. An empty message only takes note of the key.
 */
export function speaker(): (key: string, message: string) => void {
	let last = '';
	return (key, message) => {
		if (key === last) return;
		last = key;
		if (message) announce(message);
	};
}
