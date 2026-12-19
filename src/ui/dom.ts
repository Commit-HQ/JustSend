// Small DOM helpers. Text always goes in through textContent and attributes through setAttribute, never
// as HTML (the CSP's Trusted Types would refuse it anyway). The setters skip writes that change nothing, so
// rendering the same view many times a second stays cheap.

type Child = Node | string | null | undefined | false;

export interface Props {
	class?: string;
	text?: string;
	attrs?: Record<string, string | boolean | undefined>;
}

/** Makes an element with a class, text, attributes and children. */
export function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Props = {},
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	if (props.class) element.className = props.class;
	if (props.text !== undefined) element.textContent = props.text;
	for (const [name, value] of Object.entries(props.attrs ?? {})) {
		if (value === true) element.setAttribute(name, '');
		else if (typeof value === 'string') element.setAttribute(name, value);
	}
	for (const child of children) if (child) element.append(child);
	return element;
}

/** A `type="button"` button with a text label that runs `onClick`. */
export function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
	const element = h('button', { class: className, text, attrs: { type: 'button' } });
	element.addEventListener('click', onClick);
	return element;
}

/** The element marked `data-ref="name"` inside `root`. Missing markup is a bug, so it throws. */
export function ref<T extends Element = HTMLElement>(root: ParentNode, name: string): T {
	const found = root.querySelector<T>(`[data-ref="${name}"]`);
	if (!found) throw new Error(`Missing [data-ref="${name}"]`);
	return found;
}

export function setText(element: Element, text: string): void {
	if (element.textContent !== text) element.textContent = text;
}

export function setHidden(element: HTMLElement | SVGElement, hidden: boolean): void {
	if (hidden) {
		if (!element.hasAttribute('hidden')) element.setAttribute('hidden', '');
	} else if (element.hasAttribute('hidden')) element.removeAttribute('hidden');
}

/** Sets or removes `data-<key>`. */
export function setData(element: HTMLElement, key: string, value: string | null): void {
	if (value === null) {
		if (key in element.dataset) delete element.dataset[key];
	} else if (element.dataset[key] !== value) element.dataset[key] = value;
}

export function setAttr(element: Element, name: string, value: string | null): void {
	if (value === null) element.removeAttribute(name);
	else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

/** Sets a CSS custom property through the CSSOM, which the CSP allows (unlike style attributes). */
export function setVar(element: HTMLElement, name: string, value: string): void {
	if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}

/** Splits "report.final.pdf" into ["report.final", ".pdf"], so the extension stays visible when truncated. */
export function splitExtension(name: string): [base: string, extension: string] {
	const dot = name.lastIndexOf('.');
	// A leading dot (".env") is the whole name; a long or spaced tail isn't an extension.
	if (dot <= 0 || name.length - dot > 12 || /\s/.test(name.slice(dot))) return [name, ''];
	return [name.slice(0, dot), name.slice(dot)];
}
