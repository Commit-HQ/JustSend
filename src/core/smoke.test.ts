import { describe, expect, it } from 'vitest';

describe('the browser-logic tests', () => {
	it('run where WebCrypto exists', () => {
		expect(crypto.subtle).toBeDefined();
	});
});
