// What a call fails with, for tests that check error codes.
import { CoreError } from '../errors';

/** The CoreError code `promise` rejects with, or 'ok' if it resolves. Any other error is rethrown. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return 'ok';
	} catch (error) {
		if (error instanceof CoreError) return error.code;
		throw error;
	}
}

/** codeOf() for code that throws synchronously. */
export function codeOfSync(run: () => unknown): string {
	try {
		run();
		return 'ok';
	} catch (error) {
		if (error instanceof CoreError) return error.code;
		throw error;
	}
}
