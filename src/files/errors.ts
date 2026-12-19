// Turning whatever a storage API threw into the one error type the receiving session understands.
import { SinkError, type SinkErrorCode } from '../core/sink';

/** The SinkError code for a DOMException's name (also as reported across the Worker boundary). */
export function codeFor(name: string): SinkErrorCode {
	switch (name) {
		case 'QuotaExceededError':
			return 'storage-full';
		case 'NotAllowedError':
		case 'SecurityError':
			return 'permission-lost';
		default:
			return 'io';
	}
}

/** Wraps `error` in a SinkError that says what was being done, unless it already is one. */
export function toSinkError(error: unknown, doing: string): SinkError {
	if (error instanceof SinkError) return error;
	const name = error instanceof Error ? error.name : 'Error';
	const message = error instanceof Error ? error.message : String(error);
	return new SinkError(codeFor(name), `${doing}: ${name}: ${message}`, { cause: error });
}

/** True for an error with this DOMException name, from any realm. */
export function isNamed(error: unknown, name: string): boolean {
	return error instanceof Error && error.name === name;
}
