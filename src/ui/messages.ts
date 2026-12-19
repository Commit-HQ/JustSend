// Everything the pages say about their state, in plain English: short sentences, no jargon, no
// exclamation marks. Pure, so every message can be tested without a page.

import { formatRetryAfter, type FormatOptions } from './format';
import type { Problem, ReceivePhase, SendPhase, StorageKind } from './view';

export type Side = 'receive' | 'send';

export interface Message {
	title: string;
	body: string;
	/** For developers, shown small and in mono. */
	detail?: string;
}

const BROWSERS = 'Try a recent version of Chrome, Edge, Firefox or Safari.';

/**
 * What to say about a problem.
 * @param where 'notice' is a problem shown inline while the receive page's link stays open.
 */
export function problemMessage(
	problem: Problem,
	side: Side,
	where: 'screen' | 'notice' = 'screen',
	now: number = Date.now(),
	options: FormatOptions = {}
): Message {
	const them = side === 'receive' ? 'the sender' : 'the recipient';
	switch (problem.kind) {
		case 'cant-connect':
			if (where === 'notice')
				return {
					title: 'The sender couldn’t connect',
					body: 'Your network and theirs can’t reach each other directly. Ask them to try another network, for example a phone hotspot, or switch yours. The link stays open.'
				};
			return {
				title: `Can’t connect to ${them}`,
				body: 'Your network and theirs can’t reach each other directly. Some office networks and mobile carriers block this. Try another network on either side, for example a phone hotspot.'
			};
		case 'busy-today':
			return {
				title: 'JustSend is busy today',
				body: `Today’s free capacity is used up. ${formatRetryAfter(problem.resetsAt, now, options)}.`
			};
		case 'offline':
			if (where === 'notice')
				return {
					title: 'You’re offline',
					body:
						side === 'receive'
							? 'Check your internet connection. The link stays open, and JustSend reconnects by itself.'
							: 'Check your internet connection. JustSend reconnects by itself.'
				};
			return {
				title: 'You’re offline',
				body: 'Check your internet connection, then try again.'
			};
		case 'server-unreachable':
			if (where === 'notice') {
				const title = 'Can’t reach the JustSend server right now';
				// Only an open direct connection carries files without the server; without one, nothing moves.
				if (problem.channelOpen)
					return {
						title,
						body:
							side === 'receive'
								? 'Files already on their way keep coming over the direct connection. New senders can connect once it’s back. The link stays open.'
								: 'Files already on their way keep going over the direct connection. JustSend keeps trying to reach the server.'
					};
				return {
					title,
					body:
						side === 'receive'
							? 'Senders can’t connect until it’s back. JustSend keeps trying, and the link stays open for up to 5 minutes.'
							: 'Sending waits until it’s back: the connection to the recipient is set up through it. JustSend keeps trying for a few minutes.'
				};
			}
			return {
				title: 'Can’t reach the JustSend server',
				body: 'It may be busy or briefly down. Try again in a minute.'
			};
		case 'not-answering':
			return side === 'send'
				? {
						title: 'The recipient’s page isn’t answering',
						body: 'Their JustSend page may be asleep or closed. Ask them to keep it open on their screen, then try again.'
					}
				: {
						title: 'The sender’s page isn’t answering',
						body: 'Ask them to keep JustSend open on their screen, then try again.'
					};
		case 'expired':
			return side === 'receive'
				? {
						title: 'This link has expired',
						body: 'Links work for a limited time. Create a new one to receive more files.'
					}
				: {
						title: 'This link has expired',
						body: 'Ask the person who sent it to you for a new one.'
					};
		case 'link-invalid':
			return {
				title: 'This link isn’t complete',
				body: 'Part of it seems to be missing. Ask for the link again, and make sure you copy all of it.'
			};
		case 'link-ended': {
			const message: Message = {
				title: 'This link has ended',
				body: 'The person who made it has closed it or left the page. Ask them for a new one.'
			};
			if (problem.detail) message.detail = problem.detail;
			return message;
		}
		case 'link-busy':
			return {
				title: 'Someone else is sending',
				body: 'Only one person can send to a link at a time. Try again in a few minutes.'
			};
		case 'stopped':
			if (side === 'receive')
				return problem.by === 'you'
					? {
							title: 'You closed the link',
							body: 'Nobody can send to it anymore. Create a new link to receive more files.'
						}
					: {
							title: 'The sender stopped',
							body: 'They stopped sending before everything arrived. Files that arrived in full are kept.'
						};
			return problem.by === 'you'
				? {
						title: 'You stopped sending',
						body: 'Files that were already delivered stay with the recipient. You can send the rest again.'
					}
				: {
						// The same for closing the link and for Clear during a transfer: the sender can't tell
						// them apart, and Choose files again finds out whether the link still works.
						title: 'The recipient stopped',
						body: 'They stopped the transfer before everything arrived. Files that were already delivered stay with them.'
					};
		case 'unsupported':
			return problem.what === 'webrtc'
				? {
						title: 'This browser can’t connect directly',
						body: `It doesn’t support the direct connections JustSend needs. ${BROWSERS}`
					}
				: {
						title: 'This browser can’t store files',
						body: `It doesn’t give JustSend the storage it needs. ${BROWSERS}`
					};
		case 'private-window':
			return {
				title: 'Private windows can’t receive files',
				body: 'This browser doesn’t let private windows keep files. Open JustSend in a normal window.'
			};
		case 'storage-full':
			return side === 'receive'
				? {
						title: 'There’s no more space',
						body: 'The files don’t fit in the space that’s left. Save what you have, free up some space, then create a new link.'
					}
				: {
						title: 'The recipient is out of space',
						body: 'Their device doesn’t have room for these files. Ask them to free up some space, then try again.'
					};
		case 'permission-lost':
			return side === 'receive'
				? {
						title: 'JustSend can’t save into your folder anymore',
						body: 'Your browser took back the permission to save files there. Allow it again, then ask the sender to try again. The link stays open.'
					}
				: {
						title: 'The recipient can’t save files right now',
						body: 'Their browser stopped letting JustSend save into their folder. Ask them to allow it again, then try again.'
					};
		case 'failed': {
			if (where === 'notice' && side === 'receive') {
				const notice: Message = {
					title: 'The connection was lost',
					body: 'The sender’s connection dropped and didn’t come back. The link stays open, so they can send again.'
				};
				if (problem.detail) notice.detail = problem.detail;
				return notice;
			}
			const message: Message = {
				title: 'Something went wrong',
				body:
					side === 'receive'
						? 'The transfer stopped unexpectedly. Create a new link and try again.'
						: 'The transfer stopped unexpectedly. Try again.'
			};
			if (problem.detail) message.detail = problem.detail;
			return message;
		}
	}
}

/** Whether a problem is about the connection between the two browsers, which the beam can show breaking. */
export function isConnectionProblem(problem: Problem): boolean {
	return (
		problem.kind === 'cant-connect' ||
		problem.kind === 'offline' ||
		problem.kind === 'server-unreachable' ||
		problem.kind === 'not-answering' ||
		problem.kind === 'failed' ||
		problem.kind === 'stopped'
	);
}

/** The pick screen's hint when a pick went over the most files one transfer takes. */
export function notAddedHint(count: number, max: number): string {
	const files =
		count === 1 ? '1 file wasn’t added' : `${count.toLocaleString('en-US')} files weren’t added`;
	return `${files}: one transfer takes at most ${max.toLocaleString('en-US')} files.`;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function receiveStatus(
	phase: ReceivePhase,
	storage: StorageKind,
	folderName: string | null,
	fileCount: number
): Message {
	switch (phase) {
		case 'waiting':
			return fileCount > 0
				? {
						title: 'Ready for more files',
						body: 'The link stays open. Anyone with it can send you more.'
					}
				: {
						title: 'Waiting for the sender',
						body: 'Send them the link below. Their files will appear here.'
					};
		case 'connecting':
			return {
				title: 'Connecting to the sender',
				body: 'Setting up an end-to-end encrypted connection.'
			};
		case 'receiving':
			return {
				title: 'Receiving files',
				body: 'Keep this page open until everything has arrived.'
			};
		case 'reconnecting':
			return {
				title: 'Reconnecting',
				body: 'The connection dropped. It will pick up where it stopped while both pages stay open.'
			};
		case 'received':
			return {
				title: 'Files received',
				body:
					storage === 'folder'
						? `Saved in ${folderName ?? 'the folder you picked'}. The link stays open for more.`
						: `${plural(fileCount, 'file is', 'files are')} kept in this browser while this page is open. Save the ones you want to keep.`
			};
	}
}

export function sendStatus(phase: SendPhase, fileCount: number): Message {
	switch (phase) {
		case 'connecting':
			return {
				title: 'Connecting',
				body: 'Setting up an end-to-end encrypted connection.'
			};
		case 'waiting-for-recipient':
			return {
				title: 'Waiting for the recipient',
				body: 'Their JustSend page needs to be open. Sending starts as soon as it is.'
			};
		case 'sending':
			return {
				title: `Sending ${plural(fileCount, 'file', 'files')}`,
				body: 'Keep this page open until it says Delivered.'
			};
		case 'reconnecting':
			return {
				title: 'Reconnecting',
				body: 'The connection dropped. Sending will continue where it stopped.'
			};
		case 'delivered':
			return {
				title: 'Delivered',
				body:
					fileCount === 1
						? 'Your file is safely on the recipient’s device.'
						: `All ${fileCount} files are safely on the recipient’s device.`
			};
	}
}
