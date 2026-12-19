import { describe, expect, it } from 'vitest';
import { FileList } from './files';
import type { FileRow } from './view';

// The file list is re-rendered on every progress frame. In a batch of a thousand files only one row moves
// at a time, so a row whose file didn't change must not be touched at all.

const rows = (count: number, active = -1): FileRow[] =>
	Array.from({ length: count }, (_, i) => ({
		id: `f${i}`,
		name: `photo-${i}.jpg`,
		size: 100_000,
		confirmed: i < active ? 100_000 : i === active ? 50_000 : 0,
		state: i < active ? 'done' : i === active ? 'active' : 'queued'
	}));

/**
 * The rows a render looks at. The DOM setters already skip writes that change nothing, so what costs time
 * is reaching a row at all: formatting its numbers and reading its text back. Every row that is updated
 * reads its status text, so a row whose text is never read was skipped.
 */
function rowsReadBy(render: () => void): Set<string> {
	const read = new Set<string>();
	const descriptor = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!;
	Object.defineProperty(Node.prototype, 'textContent', {
		...descriptor,
		get(this: Node) {
			const item = (this instanceof Element ? this : this.parentElement)?.closest('li');
			if (item?.dataset.id) read.add(item.dataset.id);
			return descriptor.get!.call(this);
		}
	});
	try {
		render();
	} finally {
		Object.defineProperty(Node.prototype, 'textContent', descriptor);
	}
	return read;
}

describe('the file list', () => {
	it('shows each file with its size and state', () => {
		const list = new FileList();
		list.render(rows(3, 1), 'receive-folder');
		const items = [...list.element.querySelectorAll('li')];
		expect(items.map((li) => li.dataset.id)).toEqual(['f0', 'f1', 'f2']);
		expect(items.map((li) => li.querySelector('.file-status')?.textContent)).toEqual([
			'100 KB · Saved',
			'50% of 100 KB',
			'100 KB · Waiting'
		]);
		expect(items[1]!.querySelector('.file-name')?.getAttribute('title')).toBe('photo-1.jpg');
	});

	it('looks only at the rows whose file changed between frames', () => {
		const list = new FileList();
		list.render(rows(1000, 10), 'receive-browser');
		const next = rows(1000, 10);
		next[10] = { ...next[10]!, confirmed: 75_000 };
		const touched = rowsReadBy(() => list.render(next, 'receive-browser'));
		expect([...touched]).toEqual(['f10']);
		expect(list.element.querySelector('[data-id="f10"] .file-status')?.textContent).toBe(
			'75% of 100 KB'
		);
		// Nothing changed at all: no row is looked at.
		expect(rowsReadBy(() => list.render(next, 'receive-browser')).size).toBe(0);
	});

	it('updates a row again when its state, mode, name or size changes', () => {
		const list = new FileList();
		const files = rows(2);
		list.render(files, 'send');
		list.render([{ ...files[0]!, state: 'done', confirmed: 100_000 }, files[1]!], 'send');
		expect(list.element.querySelector('[data-id="f0"] .file-status')?.textContent).toBe(
			'100 KB · Delivered'
		);
		list.render([{ ...files[0]!, name: 'renamed.png', size: 2_000_000 }, files[1]!], 'pick');
		const first = list.element.querySelector('[data-id="f0"]')!;
		expect(first.getAttribute('data-mode')).toBe('pick');
		expect(first.querySelector('.file-size')?.textContent).toBe('2 MB');
		expect(first.querySelector('.file-name')?.getAttribute('title')).toBe('renamed.png');
		expect(first.querySelector('button')?.getAttribute('aria-label')).toBe('Remove renamed.png');
	});
});
