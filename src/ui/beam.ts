// The signature element: "you ◉────◉ them", two nodes joined by a beam. It is decorative (hidden from
// assistive technology): the status heading next to it says the same thing in words. All of its motion is
// in CSS (beam.css), driven by data attributes and one custom property, --beam-period, set from the speed.

import { h, setData, setVar } from './dom';

export type BeamState =
	/** One node lit, the other dim, a slow breath. */
	| 'waiting'
	/** A shimmer along the beam while the two sides connect. */
	| 'handshake'
	/** Pulses along the beam in the direction of the flow. */
	| 'flowing'
	/** Pulses frozen while reconnecting. */
	| 'stalled'
	/** The beam breaks: they can't connect. */
	| 'broken'
	/** A calm, solid line. */
	| 'done';

const STATES: readonly BeamState[] = [
	'waiting',
	'handshake',
	'flowing',
	'stalled',
	'broken',
	'done'
];

export interface Beam {
	readonly element: HTMLElement;
	set(state: BeamState, bytesPerSecond?: number | null): void;
}

/**
 * Seconds between pulses for a speed. Few steps on purpose: changing an animation's duration mid-flight
 * makes the pulses jump, so it only changes when the speed moves to another band.
 */
export function beamPeriod(bytesPerSecond: number | null | undefined): number {
	const speed = bytesPerSecond ?? 0;
	if (speed >= 40e6) return 0.7;
	if (speed >= 10e6) return 1;
	if (speed >= 2e6) return 1.4;
	if (speed >= 300e3) return 1.9;
	return 2.6;
}

/**
 * @param peer The label under the other node: "Sender" or "Recipient".
 * @param direction 'in' when files come to you (right to left), 'out' when you send (left to right).
 * "You" stays on the left on both pages.
 */
export function createBeam(peer: string, direction: 'in' | 'out'): Beam {
	const node = (who: 'you' | 'peer', label: string) =>
		h(
			'span',
			{ class: 'beam-node', attrs: { 'data-node': who } },
			h('span', { class: 'beam-dot' }),
			h('span', { class: 'label beam-label', text: label })
		);
	const track = h(
		'span',
		{ class: 'beam-track' },
		h('span', { class: 'beam-line', attrs: { 'data-half': 'you' } }),
		h('span', { class: 'beam-line', attrs: { 'data-half': 'peer' } }),
		h('span', { class: 'beam-shimmer' }),
		h('span', { class: 'beam-pulse' }),
		h('span', { class: 'beam-pulse' }),
		h('span', { class: 'beam-pulse' }),
		h('span', { class: 'beam-arrow' })
	);
	const element = h(
		'div',
		{
			class: 'beam',
			attrs: { 'aria-hidden': 'true', 'data-state': 'waiting', 'data-direction': direction }
		},
		node('you', 'You'),
		track,
		node('peer', peer)
	);
	return {
		element,
		set(state, bytesPerSecond) {
			setData(element, 'state', state);
			if (state === 'flowing') setVar(element, '--beam-period', `${beamPeriod(bytesPerSecond)}s`);
		}
	};
}

/** Puts a beam into each `[data-beam]` placeholder of a plain page, as an illustration. */
export function hydrateBeams(root: ParentNode = document): void {
	for (const slot of root.querySelectorAll<HTMLElement>('[data-beam]')) {
		if (slot.firstElementChild) continue;
		const beam = createBeam(slot.dataset.peer ?? 'Sender', 'in');
		const wanted = slot.dataset.beam ?? '';
		beam.set(STATES.find((state) => state === wanted) ?? 'flowing', 12e6);
		slot.append(beam.element);
	}
}
