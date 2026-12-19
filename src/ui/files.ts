// A list of files, keyed by id: each row's DOM is made once and then only updated, so a list can be
// re-rendered on every progress tick. File names come from strangers: they go in with textContent only,
// isolated with <bdi> so right-to-left text and bidi controls can't reorder what's around them, and they
// are truncated by CSS alone. The full name stays in the DOM (what screen readers, copy and find-in-page
// see) and in the title for a pointer.

import { h, setAttr, setData, setText, setVar, splitExtension } from './dom';
import { formatBytes, percent } from './format';
import { icon, type IconName } from './icons';
import type { FileRow } from './view';

/** 'pick': the sender's chosen files, removable. 'send': their progress. The rest: the host's side. */
export type ListMode = 'pick' | 'send' | 'receive-folder' | 'receive-browser';

interface Row {
	readonly item: HTMLLIElement;
	readonly iconSlot: HTMLSpanElement;
	readonly name: HTMLSpanElement;
	readonly base: HTMLElement;
	readonly extension: HTMLElement;
	readonly size: HTMLSpanElement;
	readonly status: HTMLSpanElement;
	readonly action: HTMLSpanElement;
	iconName: IconName | null;
	button: HTMLButtonElement | null;
	buttonKind: 'remove' | 'save' | null;
	fileName: string;
	/** formatBytes(size), made only when the size changes: the size of a file never does mid-transfer. */
	sizeBytes: number;
	sizeText: string;
	/** What the row last showed, so a row whose file didn't change is skipped without touching the DOM. */
	shown: Shown | null;
}

type Shown = Readonly<Pick<FileRow, 'name' | 'size' | 'confirmed' | 'state' | 'saved'>> & {
	readonly mode: ListMode;
};

function unchanged(shown: Shown | null, file: FileRow, mode: ListMode): boolean {
	return (
		shown !== null &&
		shown.mode === mode &&
		shown.state === file.state &&
		shown.confirmed === file.confirmed &&
		shown.size === file.size &&
		shown.saved === file.saved &&
		shown.name === file.name
	);
}

export interface ListHandlers {
	remove?(id: string): void;
	save?(id: string): void;
	/** Where focus goes when the last row's remove button disappears. */
	focusAfterLastRemoved?(): void;
}

function statusText(file: FileRow, mode: ListMode): string {
	switch (file.state) {
		case 'queued':
			return 'Waiting';
		case 'active':
			return `${percent(file.confirmed, file.size)}%`;
		case 'failed':
			return 'Failed';
		case 'cancelled':
			return 'Stopped';
		case 'done':
			if (mode === 'send') return 'Delivered';
			if (mode === 'receive-folder') return 'Saved';
			return file.saved ? 'Saved' : 'Received';
	}
}

function iconFor(file: FileRow, mode: ListMode): IconName {
	if (mode === 'pick') return 'file';
	if (file.state === 'done') return 'check';
	if (file.state === 'failed') return 'alert';
	if (file.state === 'cancelled') return 'x';
	return 'file';
}

export class FileList {
	readonly element: HTMLUListElement;
	readonly #rows = new Map<string, Row>();
	readonly #handlers: ListHandlers;
	/** Set when a remove button is pressed, to keep focus in the list after its row goes. */
	#refocusAt: number | null = null;

	constructor(handlers: ListHandlers = {}, label = 'Files') {
		this.#handlers = handlers;
		this.element = h('ul', { class: 'file-list', attrs: { 'aria-label': label } });
	}

	render(files: readonly FileRow[], mode: ListMode): void {
		const seen = new Set<string>();
		let previous: Element | null = null;
		for (const file of files) {
			seen.add(file.id);
			let row = this.#rows.get(file.id);
			if (!row) {
				row = this.#createRow(file.id);
				this.#rows.set(file.id, row);
			}
			this.#updateRow(row, file, mode);
			// Keep DOM order equal to the view's order, moving only what's out of place.
			const expected: ChildNode | null = previous ? previous.nextSibling : this.element.firstChild;
			if (expected !== row.item) this.element.insertBefore(row.item, expected);
			previous = row.item;
		}
		for (const [id, row] of this.#rows) {
			if (seen.has(id)) continue;
			row.item.remove();
			this.#rows.delete(id);
		}
		this.#restoreFocus();
	}

	#restoreFocus(): void {
		if (this.#refocusAt === null) return;
		const at = this.#refocusAt;
		this.#refocusAt = null;
		if (this.element.contains(document.activeElement)) return;
		const buttons = [...this.element.querySelectorAll<HTMLButtonElement>('.file-action button')];
		const next = buttons[Math.min(at, buttons.length - 1)];
		if (next) next.focus();
		else this.#handlers.focusAfterLastRemoved?.();
	}

	#createRow(id: string): Row {
		const iconSlot = h('span', { class: 'file-icon' });
		const base = h('bdi', { class: 'file-base', attrs: { dir: 'auto' } });
		const extension = h('bdi', { class: 'file-ext' });
		const name = h('span', { class: 'file-name' }, base, extension);
		const size = h('span', { class: 'file-size' });
		const status = h('span', { class: 'file-status' });
		const fill = h('span', { class: 'file-fill' });
		const action = h('span', { class: 'file-action' });
		const item = h(
			'li',
			{ class: 'file', attrs: { 'data-id': id } },
			iconSlot,
			h(
				'span',
				{ class: 'file-body' },
				h('span', { class: 'file-top' }, name, size),
				h('span', { class: 'file-bottom' }, h('span', { class: 'file-bar' }, fill), status)
			),
			action
		);
		return {
			item,
			iconSlot,
			name,
			base,
			extension,
			size,
			status,
			action,
			iconName: null,
			button: null,
			buttonKind: null,
			fileName: '',
			sizeBytes: -1,
			sizeText: '',
			shown: null
		};
	}

	#updateRow(row: Row, file: FileRow, mode: ListMode): void {
		// The view hands over every row on every frame, but in a batch of a thousand files only one or two
		// move between frames. Skipping the rest keeps a long list as cheap per frame as a short one.
		if (unchanged(row.shown, file, mode)) return;
		row.shown = {
			name: file.name,
			size: file.size,
			confirmed: file.confirmed,
			state: file.state,
			saved: file.saved,
			mode
		};
		setData(row.item, 'state', file.state);
		setData(row.item, 'mode', mode);
		if (row.fileName !== file.name) {
			row.fileName = file.name;
			const [base, extension] = splitExtension(file.name);
			setText(row.base, base);
			setText(row.extension, extension);
			setAttr(row.name, 'title', file.name);
			if (row.button) this.#labelButton(row);
		}
		if (row.sizeBytes !== file.size) {
			row.sizeBytes = file.size;
			row.sizeText = formatBytes(file.size);
			setText(row.size, row.sizeText);
		}
		// "2.4 MB · Saved", or "42% of 1.2 GB" while it moves.
		const size = row.sizeText;
		setText(
			row.status,
			mode === 'pick'
				? ''
				: file.state === 'active'
					? `${statusText(file, mode)} of ${size}`
					: `${size} · ${statusText(file, mode)}`
		);
		const ratio =
			file.size > 0 ? Math.min(1, file.confirmed / file.size) : file.state === 'done' ? 1 : 0;
		setVar(row.item, '--p', ratio.toFixed(4));

		const wantedIcon = iconFor(file, mode);
		if (row.iconName !== wantedIcon) {
			row.iconName = wantedIcon;
			row.iconSlot.replaceChildren(icon(wantedIcon));
		}

		const wantedButton =
			mode === 'pick'
				? 'remove'
				: mode === 'receive-browser' && file.state === 'done' && !file.saved
					? 'save'
					: null;
		if (row.buttonKind !== wantedButton) {
			row.buttonKind = wantedButton;
			row.button = wantedButton ? this.#createButton(row, wantedButton) : null;
			row.action.replaceChildren(...(row.button ? [row.button] : []));
		}
	}

	#createButton(row: Row, kind: 'remove' | 'save'): HTMLButtonElement {
		const button =
			kind === 'remove'
				? h('button', { class: 'icon-button', attrs: { type: 'button' } }, icon('x'))
				: h(
						'button',
						{ class: 'btn btn-secondary btn-sm', attrs: { type: 'button' } },
						icon('download'),
						h('span', { text: 'Save' })
					);
		button.dataset.kind = kind;
		button.addEventListener('click', () => {
			const id = row.item.dataset.id ?? '';
			if (kind === 'remove') {
				const buttons = [...this.element.querySelectorAll('.file-action button')];
				this.#refocusAt = buttons.indexOf(button);
				this.#handlers.remove?.(id);
			} else this.#handlers.save?.(id);
		});
		row.button = button;
		this.#labelButton(row);
		return button;
	}

	/** "Remove report.pdf", "Save report.pdf": the visible word first, then which file. */
	#labelButton(row: Row): void {
		if (!row.button) return;
		const verb = row.button.dataset.kind === 'remove' ? 'Remove' : 'Save';
		setAttr(row.button, 'aria-label', `${verb} ${row.fileName}`);
	}
}
