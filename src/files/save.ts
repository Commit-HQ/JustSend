// Handing a stored file to the browser's own downloads, the way out of browser storage.
//
// The file is an OPFS File, which every engine backs with the file on disk, so an object URL to it costs
// no memory however large it is. A download link isn't a fetch, script or frame, so the CSP's missing
// `blob:` source doesn't apply to it (the production-build e2e test proves it).
//
// Object URLs are revoked late, never right after the click: some browsers start the download only after
// asking the person (Safari's "Allow downloads on this site?"), and a revoked URL by then is a failed
// download. Once a download has started, revoking its URL doesn't stop it.

/** How long an object URL outlives its last click, unless the page goes away first. */
export const REVOKE_AFTER_MS = 10 * 60 * 1000;

type Live = { url: string; timer: ReturnType<typeof setTimeout> };

/** Object URLs for the files of one place, reused while they live, all revoked on pagehide. */
export class DownloadLinks {
	readonly #live = new Map<string, Live>();
	readonly #onPageHide = () => this.revokeAll();

	constructor() {
		addEventListener('pagehide', this.#onPageHide);
	}

	/** Starts a download of `blob` named `name`, which must already be a safe file name. */
	download(key: string, blob: Blob, name: string): void {
		const url = this.#urlFor(key, blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = name;
		link.rel = 'noopener';
		link.hidden = true;
		// Firefox has needed the link in the document for a click to download.
		document.body.append(link);
		try {
			link.click();
		} finally {
			link.remove();
		}
	}

	#urlFor(key: string, blob: Blob): string {
		const live = this.#live.get(key);
		if (live) clearTimeout(live.timer);
		const url = live?.url ?? URL.createObjectURL(blob);
		const timer = setTimeout(() => this.revoke(key), REVOKE_AFTER_MS);
		this.#live.set(key, { url, timer });
		return url;
	}

	/** Revokes the URL for `key`, when its file is deleted. */
	revoke(key: string): void {
		const live = this.#live.get(key);
		if (!live) return;
		clearTimeout(live.timer);
		URL.revokeObjectURL(live.url);
		this.#live.delete(key);
	}

	revokeAll(): void {
		for (const key of [...this.#live.keys()]) this.revoke(key);
	}

	/** Revokes everything and stops listening, when the place is gone. */
	dispose(): void {
		this.revokeAll();
		removeEventListener('pagehide', this.#onPageHide);
	}
}
