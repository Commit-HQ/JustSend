import { describe, expect, it } from 'vitest';
import { beamPeriod } from './beam';
import { splitExtension } from './dom';
import { notAddedHint, problemMessage, receiveStatus, sendStatus } from './messages';
import type { Problem, ReceivePhase, SendPhase } from './view';

const problems: Problem[] = [
	{ kind: 'cant-connect' },
	{ kind: 'busy-today', resetsAt: Date.UTC(2026, 11, 20) },
	{ kind: 'offline' },
	{ kind: 'server-unreachable' },
	{ kind: 'not-answering' },
	{ kind: 'expired' },
	{ kind: 'link-invalid' },
	{ kind: 'link-ended' },
	{ kind: 'link-busy' },
	{ kind: 'stopped', by: 'you' },
	{ kind: 'stopped', by: 'them' },
	{ kind: 'unsupported', what: 'webrtc' },
	{ kind: 'unsupported', what: 'storage' },
	{ kind: 'private-window' },
	{ kind: 'storage-full' },
	{ kind: 'permission-lost' },
	{ kind: 'link-ended', detail: 'pin-mismatch' },
	{ kind: 'failed', detail: 'sctp-failure' }
];

/** Plain English: something to say, short sentences, and no exclamation marks. */
function expectPlain(text: string) {
	expect(text.trim()).not.toBe('');
	expect(text).not.toContain('!');
}

describe('problem messages', () => {
	for (const side of ['receive', 'send'] as const) {
		for (const where of ['screen', 'notice'] as const) {
			for (const problem of problems) {
				it(`say what happened and what to do: ${side} ${where} ${JSON.stringify(problem)}`, () => {
					const message = problemMessage(problem, side, where, Date.UTC(2026, 11, 19, 11), {
						locale: 'en-GB',
						timeZone: 'Europe/Zagreb'
					});
					expectPlain(message.title);
					expectPlain(message.body);
				});
			}
		}
	}

	it('ask the sender to have the recipient keep JustSend open when their page doesn’t answer', () => {
		const message = problemMessage({ kind: 'not-answering' }, 'send');
		expect(message.title).toBe('The recipient’s page isn’t answering');
		expect(message.body).toContain('keep it open');
	});

	it('say a transfer already on the direct connection carries on while the server is away', () => {
		const open: Problem = { kind: 'server-unreachable', channelOpen: true };
		expect(problemMessage(open, 'send', 'notice').body).toContain(
			'keep going over the direct connection'
		);
		expect(problemMessage(open, 'receive', 'notice').body).toContain('The link stays open');
		expect(problemMessage({ kind: 'server-unreachable' }, 'send').body).toContain('Try again');
	});

	it('promise nothing about files on their way when there is no direct connection', () => {
		for (const problem of [
			{ kind: 'server-unreachable' },
			{ kind: 'server-unreachable', channelOpen: false }
		] satisfies Problem[]) {
			const send = problemMessage(problem, 'send', 'notice');
			const receive = problemMessage(problem, 'receive', 'notice');
			expect(send.body).not.toContain('direct connection');
			expect(receive.body).not.toContain('direct connection');
			expect(send.body).toBe(
				'Sending waits until it’s back: the connection to the recipient is set up through it. JustSend keeps trying for a few minutes.'
			);
			expect(receive.body).toBe(
				'Senders can’t connect until it’s back. JustSend keeps trying, and the link stays open for up to 5 minutes.'
			);
		}
	});

	it('don’t tell the sender the recipient closed the link when they may only have stopped', () => {
		const message = problemMessage({ kind: 'stopped', by: 'them' }, 'send');
		expect(message.body).not.toContain('closed');
		expect(message.body).toContain('stopped the transfer');
	});

	it('suggest another network when the two can’t connect', () => {
		expect(problemMessage({ kind: 'cant-connect' }, 'send').body).toContain('phone hotspot');
		expect(problemMessage({ kind: 'cant-connect' }, 'receive', 'notice').body).toContain(
			'phone hotspot'
		);
	});

	it('give the local time the free capacity resets', () => {
		const message = problemMessage(
			{ kind: 'busy-today', resetsAt: Date.UTC(2026, 11, 20) },
			'receive',
			'screen',
			Date.UTC(2026, 11, 19, 11),
			{ locale: 'en-GB', timeZone: 'Europe/Zagreb' }
		);
		expect(message.body).toContain('Try again after 01:00 tomorrow.');
	});

	it('say the link stays open when a notice is about a lost connection', () => {
		const message = problemMessage(
			{ kind: 'failed', detail: 'connection lost' },
			'receive',
			'notice'
		);
		expect(message.body).toContain('The link stays open');
		expectPlain(message.title);
	});

	it('keep developer detail apart from the message', () => {
		const message = problemMessage({ kind: 'failed', detail: 'sctp-failure' }, 'send');
		expect(message.detail).toBe('sctp-failure');
		expect(message.body).not.toContain('sctp');
	});
});

describe('status messages', () => {
	it('exist for every phase', () => {
		const receive: ReceivePhase[] = [
			'waiting',
			'connecting',
			'receiving',
			'reconnecting',
			'received'
		];
		for (const phase of receive) {
			const folder = receiveStatus(phase, 'folder', 'JustSend 2026-12-19 14.05', 3);
			expectPlain(folder.title);
			expectPlain(folder.body);
		}
		const send: SendPhase[] = [
			'connecting',
			'waiting-for-recipient',
			'sending',
			'reconnecting',
			'delivered'
		];
		for (const phase of send) {
			expectPlain(sendStatus(phase, 1).title);
			expectPlain(sendStatus(phase, 2).body);
		}
	});

	it('count files in plain English', () => {
		expect(sendStatus('sending', 1).title).toBe('Sending 1 file');
		expect(sendStatus('sending', 3).title).toBe('Sending 3 files');
		expect(receiveStatus('received', 'folder', 'JustSend 2026-12-19 14.05', 2).body).toContain(
			'JustSend 2026-12-19 14.05'
		);
	});
});

describe('notAddedHint', () => {
	it('says how many files weren’t added, and why', () => {
		expect(notAddedHint(1, 1000)).toBe(
			'1 file wasn’t added: one transfer takes at most 1,000 files.'
		);
		expect(notAddedHint(1500, 1000)).toBe(
			'1,500 files weren’t added: one transfer takes at most 1,000 files.'
		);
	});
});

describe('splitExtension', () => {
	it('keeps the extension apart so it stays visible', () => {
		expect(splitExtension('report.final.pdf')).toEqual(['report.final', '.pdf']);
		expect(splitExtension('archive.tar.gz')).toEqual(['archive.tar', '.gz']);
	});

	it('leaves names without a real extension whole', () => {
		expect(splitExtension('.env')).toEqual(['.env', '']);
		expect(splitExtension('README')).toEqual(['README', '']);
		expect(splitExtension('v1.2 notes and more')).toEqual(['v1.2 notes and more', '']);
	});

	it('splits on the real last dot, whatever bidi controls do to the display', () => {
		expect(splitExtension('invoice\u202Egpj.exe')).toEqual(['invoice\u202Egpj', '.exe']);
	});
});

describe('beamPeriod', () => {
	it('pulses faster as the transfer speeds up, in a few steps', () => {
		expect(beamPeriod(null)).toBeGreaterThan(beamPeriod(1e6));
		expect(beamPeriod(1e6)).toBeGreaterThan(beamPeriod(20e6));
		expect(beamPeriod(20e6)).toBeGreaterThan(beamPeriod(100e6));
		expect(beamPeriod(11e6)).toBe(beamPeriod(12e6));
	});
});
