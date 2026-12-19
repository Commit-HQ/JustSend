/** Every failure src/core reports, as the codes docs/protocol.md §12 names. */
export type CoreErrorCode =
	| 'bad-message'
	| 'bad-frame'
	| 'auth-failed'
	| 'replayed'
	| 'out-of-order'
	| 'unexpected-message'
	| 'size-exceeded'
	| 'limit-exceeded'
	| 'unsupported-version'
	| 'pin-mismatch'
	| 'confirmation-failed'
	| 'stale-handshake'
	| 'unknown-transfer'
	| 'refused'
	| 'storage-full'
	| 'permission-lost'
	| 'io'
	| 'source-error'
	| 'peer-error'
	| 'cancelled'
	/** The app called the API wrongly: a programming error, not something a peer did. */
	| 'invalid-argument'
	/** Session keys were attached twice, which would reuse nonces. Also a programming error. */
	| 'keys-reused';

/** The only error type src/core throws or reports, so callers can switch on `code`. */
export class CoreError extends Error {
	readonly code: CoreErrorCode;

	constructor(code: CoreErrorCode, message?: string, options?: { cause?: unknown }) {
		super(message ?? code, options);
		this.name = 'CoreError';
		this.code = code;
	}
}

export function isCoreError(value: unknown): value is CoreError {
	return value instanceof CoreError;
}

/** Turns anything thrown into a CoreError, keeping CoreErrors as they are. */
export function asCoreError(value: unknown, fallback: CoreErrorCode): CoreError {
	if (value instanceof CoreError) return value;
	return new CoreError(fallback, undefined, { cause: value });
}
