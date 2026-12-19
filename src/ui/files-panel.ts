// The files section both pages share: a heading with the count, the batch's totals and progress, the
// list, and on the host's side in browser-storage mode, Save all and Clear.

import { createConfirm, type Confirm } from './confirm';
import { h, setAttr, setHidden, setText } from './dom';
import { FileList, type ListMode } from './files';
import { formatBytes, formatSpeed, formatTimeLeft } from './format';
import { icon } from './icons';
import type { FileRow, TransferStats } from './view';

export interface FilesPanelOptions {
	remove?(id: string): void;
	save?(id: string): void;
	saveAll?(): void;
	clear?(): void;
	focusAfterLastRemoved?(): void;
}

export interface FilesPanelView {
	files: readonly FileRow[];
	mode: ListMode;
	stats: TransferStats | null;
}

const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

export class FilesPanel {
	readonly element: HTMLElement;
	readonly #list: FileList;
	readonly #summary = h('span', { class: 'files-summary' });
	readonly #progressBox = h('div', { class: 'files-progress', attrs: { hidden: true } });
	readonly #amount = h('span', { class: 'totals-amount' });
	readonly #speed = h('span', { class: 'totals-speed' });
	readonly #left = h('span', { class: 'totals-left' });
	readonly #progress = h('progress', { class: 'progress', attrs: { max: '1', value: '0' } });
	readonly #saveAll: HTMLButtonElement | null = null;
	readonly #clear: Confirm | null = null;
	readonly #tools = h('div', { class: 'files-tools' });

	constructor(options: FilesPanelOptions = {}) {
		this.#list = new FileList(
			{
				remove: options.remove,
				save: options.save,
				focusAfterLastRemoved: options.focusAfterLastRemoved
			},
			'Files'
		);
		const heading = h('h2', { class: 'files-title', text: 'Files' });
		if (options.saveAll) {
			const saveAll = options.saveAll;
			this.#saveAll = h(
				'button',
				{ class: 'btn btn-secondary btn-sm', attrs: { type: 'button' } },
				icon('download'),
				h('span', { text: 'Save all' })
			);
			this.#saveAll.addEventListener('click', () => saveAll());
			this.#tools.append(this.#saveAll);
		}
		if (options.clear) {
			this.#clear = createConfirm({
				label: 'Clear',
				question: 'Delete the stored files?',
				confirmLabel: 'Delete',
				cancelLabel: 'Keep',
				icon: 'trash',
				onConfirm: options.clear
			});
			this.#clear.element.classList.add('confirm-sm');
			this.#tools.append(this.#clear.element);
		}
		this.#progress.setAttribute('aria-label', 'Progress of this batch');
		this.#progressBox.append(
			h(
				'p',
				{ class: 'totals' },
				this.#amount,
				h('span', { class: 'totals-rate' }, this.#speed, this.#left)
			),
			this.#progress
		);
		this.element = h(
			'section',
			{ class: 'files-panel' },
			h(
				'div',
				{ class: 'files-head' },
				h('div', { class: 'files-heading' }, heading, this.#summary),
				this.#tools
			),
			this.#progressBox,
			this.#list.element
		);
	}

	render(view: FilesPanelView): void {
		const { files, mode, stats } = view;
		const total = files.reduce((sum, file) => sum + file.size, 0);
		setText(this.#summary, files.length ? `${count(files.length)} · ${formatBytes(total)}` : '');

		setHidden(this.#progressBox, stats === null);
		if (stats) {
			setText(
				this.#amount,
				`${formatBytes(stats.confirmedBytes)} of ${formatBytes(stats.totalBytes)}`
			);
			const speed = stats.bytesPerSecond === null ? '' : formatSpeed(stats.bytesPerSecond);
			const left = formatTimeLeft(stats.secondsLeft);
			setText(this.#speed, speed);
			setText(this.#left, left ? `${left} left` : '');
			this.#progressBox.dataset.speed = speed ? 'yes' : 'no';
			this.#progressBox.dataset.left = left ? 'yes' : 'no';
			const ratio = stats.totalBytes > 0 ? stats.confirmedBytes / stats.totalBytes : 0;
			setAttr(this.#progress, 'value', Math.min(1, ratio).toFixed(4));
		}

		const browser = mode === 'receive-browser';
		const unsaved = files.some((file) => file.state === 'done' && !file.saved);
		if (this.#saveAll) setHidden(this.#saveAll, !browser || !unsaved);
		if (this.#clear) {
			const stored = files.some((file) => file.state === 'done' || file.confirmed > 0);
			setHidden(this.#clear.element, !browser || !stored);
		}
		this.#list.render(files, mode);
	}

	/** Back to rest: an armed Clear goes back to its single button. */
	reset(): void {
		this.#clear?.reset();
	}
}
