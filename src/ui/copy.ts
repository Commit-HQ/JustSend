// Copying and sharing the link: pure interface, the app never hears about it. The Async Clipboard API can
// be refused (permissions, an insecure context, an old browser), so a failure selects the link on the page
// and says how to copy it by hand, instead of failing quietly.

import { announce } from './announce';
import { h, setText } from './dom';
import { icon } from './icons';

/** Selects the text inside `element`, so the person can copy it themselves. */
export function selectContents(element: Element): void {
	const selection = getSelection();
	if (!selection) return;
	const range = document.createRange();
	range.selectNodeContents(element);
	selection.removeAllRanges();
	selection.addRange(range);
}

function manualCopyHint(): string {
	if (matchMedia('(pointer: coarse)').matches)
		return 'Couldn’t copy it automatically. Press and hold the selected link to copy it.';
	const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);
	return `Couldn’t copy it automatically. The link is selected: press ${mac ? '⌘C' : 'Ctrl+C'} to copy it.`;
}

export interface CopyButton {
	readonly element: HTMLButtonElement;
	setText(text: string): void;
}

/**
 * A Copy button for `text`. Feedback is the button itself ("Copied" with a check) plus an announcement; a
 * failure shows `hint` and selects `selectable`.
 */
export function createCopyButton(selectable: Element, hint: HTMLElement): CopyButton {
	let text = '';
	let reset: ReturnType<typeof setTimeout> | undefined;
	const label = h('span', { text: 'Copy link' });
	const glyph = h('span', { class: 'swap-icon' }, icon('copy'), icon('check'));
	const element = h(
		'button',
		{ class: 'btn btn-primary', attrs: { type: 'button' } },
		glyph,
		label
	);

	element.addEventListener('click', async () => {
		clearTimeout(reset);
		setText(hint, '');
		hint.hidden = true;
		delete element.dataset.copied;
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			selectContents(selectable);
			setText(hint, manualCopyHint());
			hint.hidden = false;
			announce(manualCopyHint());
			return;
		}
		// The button keeps focus and stays enabled: copying again is harmless.
		element.dataset.copied = '';
		setText(label, 'Copied');
		announce('Link copied');
		reset = setTimeout(() => {
			delete element.dataset.copied;
			setText(label, 'Copy link');
		}, 2000);
	});

	return {
		element,
		setText(next) {
			text = next;
		}
	};
}

/** A Share button, where the browser can share (mostly phones). Null elsewhere. */
export function createShareButton(getLink: () => string): HTMLButtonElement | null {
	if (typeof navigator.share !== 'function') return null;
	const button = h(
		'button',
		{ class: 'btn btn-secondary', attrs: { type: 'button' } },
		icon('share'),
		h('span', { text: 'Share' })
	);
	button.addEventListener('click', async () => {
		const data: ShareData = {
			title: 'JustSend',
			text: 'Send me your files with this link.',
			url: getLink()
		};
		if (navigator.canShare && !navigator.canShare(data)) return;
		try {
			await navigator.share(data);
		} catch {
			// Cancelled by the person, or refused: Copy is right next to it.
		}
	});
	return button;
}
