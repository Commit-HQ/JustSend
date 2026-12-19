import { describe, expect, inject, it } from 'vitest';
import { server } from 'vitest/browser';
import { STORAGE_ROOT } from './constants';
import { canPickFolder, detectStorage } from './detect';

// What each engine offers, found by feature detection. Playwright's Chromium has the folder picker;
// its Firefox and WebKit store files in the browser.
// In a private window, Firefox has no OPFS and WebKit's getDirectory() fails.
const expected = { chromium: 'folder', firefox: 'browser', webkit: 'browser' } as const;
const privateWindow = inject('privateWindow');

declare module 'vitest' {
	export interface ProvidedContext {
		/** Set by vitest.config.ts for the instances that run in a private window. */
		privateWindow: boolean;
	}
}

describe(`storage detection in ${server.browser}`, () => {
	it(`finds the expected mode`, async () => {
		expect(await detectStorage()).toBe(
			privateWindow ? 'private-window' : expected[server.browser as keyof typeof expected]
		);
		expect(canPickFolder()).toBe(server.browser === 'chromium');
	});

	it('finds the browser mode where the picker is missing, as in Brave', async () => {
		if (!canPickFolder() || privateWindow) return;
		const picker = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
		// Brave and Chromium builds without the pickers simply lack the property.
		delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
		try {
			expect(canPickFolder()).toBe(false);
			expect(await detectStorage()).toBe('browser');
		} finally {
			if (picker) Object.defineProperty(window, 'showDirectoryPicker', picker);
		}
	});

	it('reports a private window when the browser refuses its storage', async () => {
		const storage = navigator.storage;
		const getDirectory = storage.getDirectory;
		const picker = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
		delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
		// What Firefox's private windows do.
		storage.getDirectory = () =>
			Promise.reject(new DOMException('Security error when calling GetDirectory', 'SecurityError'));
		try {
			expect(await detectStorage()).toBe('private-window');
		} finally {
			storage.getDirectory = getDirectory;
			if (picker) Object.defineProperty(window, 'showDirectoryPicker', picker);
		}
	});

	it('leaves nothing behind after the probe', async () => {
		if (privateWindow) return;
		await detectStorage();
		const root = await navigator.storage.getDirectory();
		const all = await root.getDirectoryHandle(STORAGE_ROOT, { create: true });
		const names: string[] = [];
		for await (const name of all.keys()) names.push(name);
		expect(names.filter((name) => name.startsWith('probe-'))).toEqual([]);
	});
});
