// A destructive action in two steps, inline: "Close link" turns into "Close link?" with a confirm and a
// cancel button. Never confirm() or alert(): they block the page and can't be styled or announced well.

import { h } from './dom';
import { icon, type IconName } from './icons';

export interface ConfirmOptions {
	label: string;
	question: string;
	confirmLabel: string;
	cancelLabel: string;
	icon?: IconName;
	onConfirm(): void;
}

export interface Confirm {
	readonly element: HTMLElement;
	/** Back to the single button, without moving focus. */
	reset(): void;
}

/** A click on confirm this soon after arming is a double-click on the first button, not a decision. */
const SETTLE_MS = 350;

export function createConfirm(options: ConfirmOptions): Confirm {
	const trigger = h(
		'button',
		{ class: 'btn btn-ghost', attrs: { type: 'button' } },
		options.icon ? icon(options.icon) : null,
		h('span', { text: options.label })
	);
	const question = h('span', { class: 'confirm-question', text: options.question });
	const yes = h('button', {
		class: 'btn btn-danger btn-sm',
		text: options.confirmLabel,
		attrs: { type: 'button' }
	});
	const cancel = h('button', {
		class: 'btn btn-ghost btn-sm',
		text: options.cancelLabel,
		attrs: { type: 'button' }
	});
	// A group, so a screen reader hears the question together with its two answers.
	const asking = h(
		'span',
		{ class: 'confirm-asking', attrs: { role: 'group', hidden: true } },
		question,
		cancel,
		yes
	);
	const element = h('span', { class: 'confirm' }, trigger, asking);
	asking.setAttribute('aria-label', options.question);

	let armedAt = 0;
	const disarm = (focusTrigger: boolean) => {
		asking.hidden = true;
		trigger.hidden = false;
		delete element.dataset.armed;
		if (focusTrigger) trigger.focus();
	};

	trigger.addEventListener('click', () => {
		armedAt = performance.now();
		trigger.hidden = true;
		asking.hidden = false;
		element.dataset.armed = '';
		// Focus the safe answer: a stray Enter or tap cancels rather than destroys.
		cancel.focus();
	});
	cancel.addEventListener('click', () => disarm(true));
	yes.addEventListener('click', () => {
		if (performance.now() - armedAt < SETTLE_MS) return;
		disarm(false);
		options.onConfirm();
	});
	asking.addEventListener('keydown', (event) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			disarm(true);
		}
	});

	return { element, reset: () => disarm(false) };
}
