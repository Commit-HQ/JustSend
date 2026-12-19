// The pages' interface, in plain DOM: text goes in with textContent, never as HTML (src/no-html-sinks.test.ts).

/** Adds the footer that names the build the page came from. */
export function mountFooter(): void {
	const footer = document.createElement('footer');
	footer.textContent = `JustSend ${__VERSION__} · ${__COMMIT__}`;
	document.body.append(footer);
}
