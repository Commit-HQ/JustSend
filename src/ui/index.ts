// The pages' interface, in plain DOM: text goes in with textContent, never as HTML (src/no-html-sinks.test.ts).

import { hydrateBeams } from './beam';
import { h } from './dom';
import { hydrateIcons } from './icons';

export { mountReceive } from './receive';
export { mountSend } from './send';
export type * from './view';

const SOURCE = 'https://github.com/Commit-HQ/JustSend';

/** Adds the footer that names the build the page came from, and links to the source and the plain pages. */
export function mountFooter(): void {
	const link = (href: string, text: string) => {
		const a = h('a', { text, attrs: { href } });
		if (location.pathname === href) a.setAttribute('aria-current', 'page');
		return a;
	};
	const footer = h(
		'footer',
		{ class: 'site-footer' },
		h(
			'p',
			{ class: 'build' },
			h('span', { text: 'JustSend ' }),
			h('span', { class: 'mono', text: __VERSION__ }),
			h('span', { class: 'sep', text: ' · ', attrs: { 'aria-hidden': 'true' } }),
			h('span', {
				class: 'mono',
				text: __COMMIT__,
				attrs: { title: 'The commit this build was made from' }
			})
		),
		h(
			'nav',
			{ class: 'footer-nav', attrs: { 'aria-label': 'About' } },
			h(
				'span',
				{},
				h('a', { text: 'Source code', attrs: { href: SOURCE, rel: 'noopener' } }),
				h('span', { class: 'license', text: ' AGPL-3.0' })
			),
			link('/how', 'How it works'),
			link('/privacy', 'Privacy')
		)
	);
	document.body.append(footer);
}

/**
 * The plain pages: icons and illustrations in their HTML, and this site's own address wherever the HTML
 * marks one with `data-site-host` (its text is only a neutral stand-in).
 */
export function hydratePage(): void {
	hydrateIcons(document);
	hydrateBeams(document);
	for (const element of document.querySelectorAll('[data-site-host]')) {
		element.textContent = location.host;
	}
}
