// Module Web Workers, for work that would stall the page. Vite builds each one as an ES module
// (vite.config.ts): import its address with `?worker&url` and start it with startWorker.
//
//   import opfsWorkerUrl from '../workers/opfs.ts?worker&url';
//   const worker = startWorker(opfsWorkerUrl, 'justsend-storage');
//
// The browser storage's Worker (opfs.ts, started by src/files/opfs-client.ts) is the only one.
//
// The CSP enforces Trusted Types (public/_headers), so a browser starts a Worker only from a TrustedScriptURL.
// The CSP allows exactly one policy to make them, "justsend", created here and nowhere else, and it accepts
// only this site's own scripts. `new Worker(...)` with a plain string or URL throws under the CSP.

interface ScriptURLPolicy {
	createScriptURL(url: string): unknown;
}

declare global {
	// Not in TypeScript's DOM library yet. Missing where the browser has no Trusted Types.
	var trustedTypes:
		| {
				createPolicy(
					name: string,
					rules: { createScriptURL(url: string): string }
				): ScriptURLPolicy;
		  }
		| undefined;
}

let policy: ScriptURLPolicy | undefined;

/** Allows only scripts from this site's own origin. */
function ownScript(url: string): string {
	const address = new URL(url, location.href);
	if (address.origin !== location.origin) throw new TypeError(`Not this site's script: ${url}`);
	return address.href;
}

/** Starts the module Worker at `url`, which must be one of this site's scripts. */
export function startWorker(url: string, name?: string): Worker {
	policy ??= globalThis.trustedTypes?.createPolicy('justsend', { createScriptURL: ownScript });
	const scriptURL = policy ? policy.createScriptURL(url) : ownScript(url);
	// A TrustedScriptURL is accepted wherever a script's address is, but TypeScript doesn't know the type.
	return new Worker(
		scriptURL as string,
		name === undefined ? { type: 'module' } : { type: 'module', name }
	);
}
