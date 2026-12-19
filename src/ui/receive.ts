// The receive page (/), drawn from a ReceiveView. Everything is in index.html already; this only shows,
// hides and fills it in, and passes clicks to the app's actions.

import { announce, initAnnouncer } from './announce';
import { createBeam, type BeamState } from './beam';
import { createConfirm } from './confirm';
import { createCopyButton, createShareButton } from './copy';
import { h, ref, setHidden, setText } from './dom';
import { FilesPanel } from './files-panel';
import { formatExpiry, percent } from './format';
import { icon, hydrateIcons } from './icons';
import { isConnectionProblem, problemMessage, receiveStatus } from './messages';
import { batched, setTitle, showScreen } from './screens';
import type { Mounted, Problem, ReceiveActions, ReceivePhase, ReceiveView } from './view';

const BEAM: Record<ReceivePhase, BeamState> = {
	waiting: 'waiting',
	connecting: 'handshake',
	receiving: 'flowing',
	reconnecting: 'stalled',
	received: 'done'
};

/** How many characters of the link stay visible at its end when the middle is cut. */
const LINK_TAIL = 8;

export function mountReceive(actions: ReceiveActions): Mounted<ReceiveView> {
	const root = document.querySelector<HTMLElement>('[data-app="receive"]');
	if (!root) throw new Error('The receive page has no [data-app="receive"]');
	hydrateIcons(document);
	initAnnouncer();

	// Start.
	const startBeam = createBeam('Sender', 'in');
	ref(root, 'startBeam').append(startBeam.element);
	const create = ref<HTMLButtonElement>(root, 'create');
	const createLabel = ref(root, 'createLabel');
	const storageHint = ref(root, 'storageHint');
	// Straight from the click, with nothing in between: createLink may open the folder picker, which
	// needs the click's user activation.
	create.addEventListener('click', () => {
		if (create.getAttribute('aria-disabled') === 'true') return;
		actions.createLink();
	});

	// Session.
	const beam = createBeam('Sender', 'in');
	ref(root, 'beam').append(beam.element);
	const status = ref(root, 'status');
	const statusBody = ref(root, 'statusBody');
	const statusCheck = ref(root, 'statusCheck');
	const notice = ref(root, 'notice');
	const noticeTitle = ref(root, 'noticeTitle');
	const noticeBody = ref(root, 'noticeBody');
	// Only for a lost folder permission: straight from the click, since the browser asks only during one.
	const regrant = h('button', {
		class: 'btn btn-secondary btn-sm',
		text: 'Allow saving again',
		attrs: { type: 'button', hidden: true }
	});
	regrant.addEventListener('click', () => actions.regrant());
	noticeBody.after(regrant);
	const linkBox = ref(root, 'linkBox');
	const linkStart = ref(root, 'linkStart');
	const linkEnd = ref(root, 'linkEnd');
	const expiry = ref(root, 'expiry');
	const destinationIcon = ref(root, 'destinationIcon');
	const destinationText = ref(root, 'destinationText');
	const destinationName = ref(root, 'destinationName');
	let link = '';
	const copy = createCopyButton(linkBox, ref(root, 'copyHint'));
	const share = createShareButton(() => link);
	ref(root, 'linkActions').append(copy.element, ...(share ? [share] : []));
	const close = createConfirm({
		label: 'Close link',
		question: 'Close the link?',
		confirmLabel: 'Close link',
		cancelLabel: 'Keep open',
		icon: 'x',
		onConfirm: () => actions.closeLink()
	});
	ref(root, 'closeSlot').append(close.element);
	const fileHandlers = {
		save: (id: string) => actions.save(id),
		saveAll: () => actions.saveAll(),
		clear: () => actions.clearStored()
	};
	const sessionFiles = new FilesPanel(fileHandlers);
	ref(root, 'sessionFiles').append(sessionFiles.element);

	// Ended.
	const endedBeam = createBeam('Sender', 'in');
	const endedBeamSlot = ref(root, 'endedBeam');
	endedBeamSlot.append(endedBeam.element);
	endedBeam.set('broken');
	const endedIcon = ref(root, 'endedIcon');
	const endedTitle = ref(root, 'endedTitle');
	const endedBody = ref(root, 'endedBody');
	const endedDetail = ref(root, 'endedDetail');
	const endedActions = ref(root, 'endedActions');
	const endedFiles = new FilesPanel(fileHandlers);
	ref(root, 'endedFiles').append(endedFiles.element);
	let endedKey = '';

	// What was last announced, so only changes are spoken.
	let spoken = '';
	const say = (key: string, message: string) => {
		if (key === spoken) return;
		spoken = key;
		announce(message);
	};
	// Notices are tracked apart: sharing the key above, the status and the notice would take turns being
	// "new" and both be spoken again at every redraw.
	let noticeSpoken = '';
	const sayNotice = (key: string, message: string) => {
		if (key === noticeSpoken) return;
		noticeSpoken = key;
		if (message) announce(message);
	};
	let initial = true;

	function renderStart(view: Extract<ReceiveView, { screen: 'start' }>) {
		startBeam.set('waiting');
		const unavailable = view.storage === 'none';
		create.setAttribute('aria-disabled', String(unavailable || view.creating));
		create.dataset.busy = String(view.creating);
		setText(createLabel, view.creating ? 'Creating link…' : 'Create link');
		setText(
			storageHint,
			view.storage === 'folder'
				? 'You’ll pick a folder next. Files are saved straight into a new folder inside it.'
				: view.storage === 'browser'
					? 'Files are kept in this browser while this page is open, so save the ones you want. Your browser may ask to allow persistent storage when you create the link; allowing it gives large files more room.'
					: 'This browser can’t receive files. Try a recent version of Chrome, Edge, Firefox or Safari.'
		);
		storageHint.dataset.tone = unavailable ? 'problem' : '';
		setTitle([]);
		if (view.creating) say('creating', 'Creating link');
	}

	function renderSession(view: Extract<ReceiveView, { screen: 'session' }>) {
		const message = receiveStatus(view.phase, view.storage, view.folderName, view.files.length);
		beam.set(BEAM[view.phase], view.stats?.bytesPerSecond);
		setText(status, message.title);
		setText(statusBody, message.body);
		setHidden(statusCheck, view.phase !== 'received');

		setHidden(notice, view.notice === null);
		if (view.notice) {
			const noticeMessage = problemMessage(view.notice, 'receive', 'notice');
			setText(noticeTitle, noticeMessage.title);
			setText(noticeBody, noticeMessage.body);
		}
		setHidden(regrant, view.notice?.kind !== 'permission-lost');

		if (link !== view.link) {
			link = view.link;
			copy.setText(link);
			// Split for a middle ellipsis: the start shrinks, the tail stays. Both halves together are the
			// whole link, so selecting and copying the text still gives all of it.
			const cut = Math.max(0, link.length - LINK_TAIL);
			setText(linkStart, link.slice(0, cut));
			setText(linkEnd, link.slice(cut));
			linkBox.title = link;
		}
		setText(expiry, formatExpiry(view.expiresAt));

		const folder = view.storage === 'folder';
		destinationIcon.dataset.kind = view.storage;
		if (destinationIcon.dataset.drawn !== view.storage) {
			destinationIcon.dataset.drawn = view.storage;
			destinationIcon.replaceChildren(icon(folder ? 'folder' : 'browser'));
		}
		setText(
			destinationText,
			folder ? 'Saving to ' : 'Kept in this browser while this page is open'
		);
		setText(destinationName, folder ? (view.folderName ?? 'your folder') : '');

		sessionFiles.render({
			files: view.files,
			mode: folder ? 'receive-folder' : 'receive-browser',
			stats: view.phase === 'receiving' || view.phase === 'reconnecting' ? view.stats : null
		});
		setHidden(sessionFiles.element, view.files.length === 0);

		const progress = view.stats ? percent(view.stats.confirmedBytes, view.stats.totalBytes) : 0;
		setTitle(
			view.phase === 'receiving'
				? [`${progress}%`, 'Receiving']
				: view.phase === 'received'
					? ['Received']
					: view.phase === 'reconnecting'
						? ['Reconnecting']
						: ['Waiting']
		);
		say(`session:${view.phase}`, `${message.title}. ${message.body}`);
		sayNotice(
			view.notice?.kind ?? '',
			view.notice ? problemMessage(view.notice, 'receive', 'notice').title : ''
		);
	}

	function endedButtons(reason: Problem): HTMLButtonElement[] {
		const button = (label: string, kind: 'primary' | 'secondary', run: () => void) => {
			const element = h('button', {
				class: `btn btn-${kind}`,
				text: label,
				attrs: { type: 'button' }
			});
			element.addEventListener('click', run);
			return element;
		};
		const retry = button('Try again', 'primary', () => actions.retry());
		const fresh = (kind: 'primary' | 'secondary') =>
			button('Create a new link', kind, () => actions.newLink());
		switch (reason.kind) {
			case 'offline':
			case 'busy-today':
			case 'server-unreachable':
				return [retry];
			case 'failed':
				return [retry, fresh('secondary')];
			case 'unsupported':
			case 'private-window':
				return [];
			default:
				return [fresh('primary')];
		}
	}

	function renderEnded(view: Extract<ReceiveView, { screen: 'ended' }>) {
		const message = problemMessage(view.reason, 'receive');
		const connection = isConnectionProblem(view.reason);
		setHidden(endedBeamSlot, !connection);
		setHidden(endedIcon, connection);
		setText(endedTitle, message.title);
		setText(endedBody, message.body);
		setHidden(endedDetail, !message.detail);
		setText(endedDetail, message.detail ?? '');
		const key = JSON.stringify(view.reason);
		if (key !== endedKey) {
			endedKey = key;
			endedActions.replaceChildren(...endedButtons(view.reason));
		}
		endedFiles.render({
			files: view.files,
			mode: view.storage === 'browser' ? 'receive-browser' : 'receive-folder',
			stats: null
		});
		setHidden(endedFiles.element, view.files.length === 0);
		setTitle([message.title]);
		say(`ended:${key}`, `${message.title}. ${message.body}`);
	}

	const render = (view: ReceiveView) => {
		const changed = showScreen(root, view.screen, initial);
		if (changed) {
			close.reset();
			sessionFiles.reset();
			endedFiles.reset();
		}
		if (view.screen === 'start') renderStart(view);
		else if (view.screen === 'session') renderSession(view);
		else renderEnded(view);
		initial = false;
	};

	return { update: batched(render) };
}
