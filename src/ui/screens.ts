// Switching screens and batching renders, shared by both pages.

/**
 * Renders only the latest view, at most once per frame. A hidden tab gets no animation frames, so a
 * timer backs the frame up: the title still shows progress while the person is in another tab.
 */
export function batched<View>(render: (view: View) => void): (view: View) => void {
	let pending: { view: View } | null = null;
	const flush = () => {
		if (!pending) return;
		const { view } = pending;
		pending = null;
		render(view);
	};
	return (view) => {
		const scheduled = pending !== null;
		pending = { view };
		if (scheduled) return;
		requestAnimationFrame(flush);
		setTimeout(flush, 400);
	};
}

/**
 * Shows the `[data-screen=name]` section of `root` and hides the others. When the screen changes and
 * focus was on something that just disappeared, focus moves to the new screen's heading, so keyboard and
 * screen reader users land on what changed. Returns whether the screen changed.
 */
export function showScreen(root: HTMLElement, name: string, initial: boolean): boolean {
	if (root.dataset.screen === name) return false;
	const active = document.activeElement;
	root.dataset.screen = name;
	let target: HTMLElement | null = null;
	for (const screen of root.querySelectorAll<HTMLElement>(':scope > [data-screen]')) {
		const shown = screen.dataset.screen === name;
		screen.hidden = !shown;
		if (shown) target = screen.querySelector<HTMLElement>('h1');
	}
	const lostFocus = !active || active === document.body || !active.checkVisibility?.();
	if (!initial && lostFocus && target) {
		target.setAttribute('tabindex', '-1');
		target.focus({ preventScroll: false });
	}
	return true;
}

/** "42% · Receiving · JustSend": progress in the tab's title, for whoever is in another tab. */
export function setTitle(parts: readonly string[]): void {
	const title = [...parts.filter(Boolean), 'JustSend'].join(' · ');
	if (document.title !== title) document.title = title;
}
