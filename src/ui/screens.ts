// Switching screens, batching renders and the problem panel, shared by both pages.

import { createBeam } from './beam';
import { ref, setHidden, setText } from './dom';
import { isConnectionProblem, problemMessage, type Message, type Side } from './messages';
import type { Problem } from './view';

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

/**
 * The panel that says what went wrong: a broken beam for a connection problem and an icon for anything
 * else, then the title, the body and the detail for developers. Its parts are the elements marked
 * `data-ref="<prefix>Beam"`, `<prefix>Icon`, `<prefix>Title`, `<prefix>Body` and `<prefix>Detail`.
 * Returns what fills it in, which gives back the message it showed.
 */
export function problemPanel(
	root: ParentNode,
	prefix: string,
	side: Side,
	beam: { peer: string; direction: 'in' | 'out' }
): (problem: Problem) => Message {
	const broken = createBeam(beam.peer, beam.direction);
	const beamSlot = ref(root, `${prefix}Beam`);
	beamSlot.append(broken.element);
	broken.set('broken');
	const icon = ref(root, `${prefix}Icon`);
	const title = ref(root, `${prefix}Title`);
	const body = ref(root, `${prefix}Body`);
	const detail = ref(root, `${prefix}Detail`);
	return (problem) => {
		const message = problemMessage(problem, side);
		const connection = isConnectionProblem(problem);
		setHidden(beamSlot, !connection);
		setHidden(icon, connection);
		setText(title, message.title);
		setText(body, message.body);
		setHidden(detail, !message.detail);
		setText(detail, message.detail ?? '');
		return message;
	};
}
