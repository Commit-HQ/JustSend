// Line icons, drawn as inline SVG so they take the text colour and need no image request (the CSP allows
// images only from the site itself, and no data: URIs). Each is a 24×24 drawing with a 1.5 stroke.

type Shape = readonly [
	tag: 'path' | 'rect' | 'circle',
	attributes: Readonly<Record<string, string>>
];

const p = (d: string): Shape => ['path', { d }];

const ICONS = {
	copy: [
		['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }],
		p('M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5')
	],
	check: [p('M5 12.5 9.5 17 19 7.5')],
	share: [
		p('M12 3v12'),
		p('M7.5 7.5 12 3l4.5 4.5'),
		p('M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7')
	],
	folder: [p('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z')],
	browser: [
		['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
		p('M3 9h18'),
		p('M6.5 6.5h.01')
	],
	file: [p('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z'), p('M14 3v5h5')],
	x: [p('M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5')],
	upload: [
		p('M12 15V4'),
		p('M7.5 8.5 12 4l4.5 4.5'),
		p('M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3')
	],
	alert: [
		p('M10.3 4.3 2.7 17.5A2 2 0 0 0 4.4 20.5h15.2a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z'),
		p('M12 9.5v4'),
		p('M12 17h.01')
	],
	lock: [
		['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
		p('M8 11V7a4 4 0 0 1 8 0v4')
	],
	key: [
		['circle', { cx: '8', cy: '15', r: '4' }],
		p('M10.8 12.2 20 3'),
		p('M17 6l3 3'),
		p('M14.5 8.5l2 2')
	],
	nodes: [
		['circle', { cx: '5', cy: '12', r: '2.5' }],
		['circle', { cx: '19', cy: '12', r: '2.5' }],
		p('M7.5 12h9')
	],
	arrow: [p('M5 12h14'), p('M13 6l6 6-6 6')],
	download: [p('M12 4v11'), p('M7.5 10.5 12 15l4.5-4.5'), p('M5 20h14')],
	trash: [
		p('M4 7h16'),
		p('M10 11v6M14 11v6'),
		p('M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12'),
		p('M9 7V4h6v3')
	],
	retry: [p('M20 12a8 8 0 1 1-2.34-5.66'), p('M20 4v5h-5')],
	clock: [['circle', { cx: '12', cy: '12', r: '9' }], p('M12 7v5l3 2')],
	eye: [
		p('M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z'),
		['circle', { cx: '12', cy: '12', r: '2.5' }]
	],
	server: [
		['rect', { x: '3', y: '4', width: '18', height: '7', rx: '2' }],
		['rect', { x: '3', y: '13', width: '18', height: '7', rx: '2' }],
		p('M7 7.5h.01M7 16.5h.01')
	]
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICONS;

const SVG = 'http://www.w3.org/2000/svg';

function isIconName(name: string): name is IconName {
	return Object.hasOwn(ICONS, name);
}

/** A decorative icon: hidden from assistive technology, which reads the text next to it. */
export function icon(name: IconName, className = 'icon'): SVGSVGElement {
	const svg = document.createElementNS(SVG, 'svg');
	svg.setAttribute('class', className);
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('fill', 'none');
	svg.setAttribute('stroke', 'currentColor');
	svg.setAttribute('stroke-width', '1.5');
	svg.setAttribute('stroke-linecap', 'round');
	svg.setAttribute('stroke-linejoin', 'round');
	svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('focusable', 'false');
	for (const [tag, attributes] of ICONS[name]) {
		const shape = document.createElementNS(SVG, tag);
		for (const [key, value] of Object.entries(attributes)) shape.setAttribute(key, value);
		svg.append(shape);
	}
	return svg;
}

/** Fills every `<span data-icon="name">` placeholder in the page's HTML with its icon. */
export function hydrateIcons(root: ParentNode = document): void {
	for (const slot of root.querySelectorAll<HTMLElement>('[data-icon]')) {
		const name = slot.dataset.icon ?? '';
		if (!isIconName(name) || slot.firstElementChild) continue;
		slot.append(icon(name));
	}
}
