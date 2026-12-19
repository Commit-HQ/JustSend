// The send page (/to#…), drawn from a SendView. Senders are often on a phone and not technical, so this
// page keeps to one big obvious action per screen.

import { announce, initAnnouncer } from './announce';
import { createBeam, type BeamState } from './beam';
import { createConfirm } from './confirm';
import { h, ref, setHidden, setText } from './dom';
import { FilesPanel } from './files-panel';
import { percent } from './format';
import { hydrateIcons } from './icons';
import { isConnectionProblem, notAddedHint, problemMessage, sendStatus } from './messages';
import { batched, setTitle, showScreen } from './screens';
import type { Mounted, SendActions, SendPhase, SendView } from './view';

const BEAM: Record<SendPhase, BeamState> = {
	connecting: 'handshake',
	'waiting-for-recipient': 'waiting',
	sending: 'flowing',
	reconnecting: 'stalled',
	delivered: 'done'
};

/** Files from a drop, without folders: a dropped folder arrives as an unreadable empty "file". */
function droppedFiles(data: DataTransfer): { files: File[]; skippedFolders: boolean } {
	const files: File[] = [];
	let skippedFolders = false;
	for (const item of data.items) {
		if (item.kind !== 'file') continue;
		if (item.webkitGetAsEntry?.()?.isDirectory) {
			skippedFolders = true;
			continue;
		}
		const file = item.getAsFile();
		if (file) files.push(file);
	}
	return { files, skippedFolders };
}

const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;

export function mountSend(actions: SendActions): Mounted<SendView> {
	const root = document.querySelector<HTMLElement>('[data-app="send"]');
	if (!root) throw new Error('The send page has no [data-app="send"]');
	hydrateIcons(document);
	initAnnouncer();

	// Pick.
	const dropzone = ref(root, 'dropzone');
	const choose = ref<HTMLButtonElement>(root, 'choose');
	const chooseLabel = ref(root, 'chooseLabel');
	const input = ref<HTMLInputElement>(root, 'input');
	const pickHint = ref(root, 'pickHint');
	const sendBar = ref(root, 'sendBar');
	const sendButton = ref<HTMLButtonElement>(root, 'send');
	const sendLabel = ref(root, 'sendLabel');
	let limitReached = false;

	const showHint = (text: string) => {
		setText(pickHint, text);
		setHidden(pickHint, !text);
		if (text) announce(text);
	};
	const add = (files: File[]) => {
		if (files.length) actions.addFiles(files);
	};

	// A real button opens the system picker: it's focusable, works with Enter and Space, and is a big
	// target on a phone. The input itself stays out of the way.
	choose.addEventListener('click', () => {
		if (limitReached) return;
		input.click();
	});
	input.addEventListener('change', () => {
		add([...(input.files ?? [])]);
		// So picking the same file again still counts as a change.
		input.value = '';
	});
	sendButton.addEventListener('click', () => actions.send());

	// Dropping files anywhere on the page adds them while picking. Everywhere else, a stray drop must not
	// open the file in this tab, which would end the transfer.
	let dragDepth = 0;
	const picking = () => root.dataset.screen === 'pick' && !limitReached;
	document.addEventListener('dragenter', (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		dragDepth += 1;
		if (picking()) dropzone.dataset.drag = '';
	});
	document.addEventListener('dragover', (event) => {
		if (!hasFiles(event) || !event.dataTransfer) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = picking() ? 'copy' : 'none';
	});
	document.addEventListener('dragleave', () => {
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) delete dropzone.dataset.drag;
	});
	document.addEventListener('drop', (event) => {
		if (!hasFiles(event) || !event.dataTransfer) return;
		event.preventDefault();
		dragDepth = 0;
		delete dropzone.dataset.drag;
		if (!picking()) return;
		const { files, skippedFolders } = droppedFiles(event.dataTransfer);
		showHint(
			skippedFolders ? 'Folders can’t be sent. Open the folder and choose the files inside.' : ''
		);
		add(files);
	});

	const pickFiles = new FilesPanel({
		remove: (id) => actions.removeFile(id),
		focusAfterLastRemoved: () => choose.focus()
	});
	ref(root, 'pickFiles').append(pickFiles.element);

	// Transfer.
	const beam = createBeam('Recipient', 'out');
	ref(root, 'beam').append(beam.element);
	const status = ref(root, 'status');
	const statusBody = ref(root, 'statusBody');
	const statusCheck = ref(root, 'statusCheck');
	const stop = createConfirm({
		label: 'Stop',
		question: 'Stop sending?',
		confirmLabel: 'Stop',
		cancelLabel: 'Keep sending',
		icon: 'x',
		onConfirm: () => actions.stop()
	});
	const sendMore = h(
		'button',
		{ class: 'btn btn-primary', attrs: { type: 'button' } },
		h('span', { text: 'Send more files' })
	);
	sendMore.addEventListener('click', () => actions.sendMore());
	ref(root, 'transferActions').append(stop.element, sendMore);
	const transferFiles = new FilesPanel();
	ref(root, 'transferFiles').append(transferFiles.element);
	const notice = ref(root, 'notice');
	const noticeTitle = ref(root, 'noticeTitle');
	const noticeBody = ref(root, 'noticeBody');

	// Problem.
	const problemBeam = createBeam('Recipient', 'out');
	const problemBeamSlot = ref(root, 'problemBeam');
	problemBeamSlot.append(problemBeam.element);
	problemBeam.set('broken');
	const problemIcon = ref(root, 'problemIcon');
	const problemTitle = ref(root, 'problemTitle');
	const problemBody = ref(root, 'problemBody');
	const problemDetail = ref(root, 'problemDetail');
	const retry = h('button', {
		class: 'btn btn-primary',
		text: 'Try again',
		attrs: { type: 'button' }
	});
	retry.addEventListener('click', () => actions.retry());
	const startOver = h('button', {
		class: 'btn btn-secondary',
		text: 'Choose files again',
		attrs: { type: 'button' }
	});
	startOver.addEventListener('click', () => actions.sendMore());
	ref(root, 'problemActions').append(retry, startOver);
	const problemFiles = new FilesPanel();
	ref(root, 'problemFiles').append(problemFiles.element);

	let spoken = '';
	const say = (key: string, message: string) => {
		if (key === spoken) return;
		spoken = key;
		if (message) announce(message);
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

	function renderPick(view: Extract<SendView, { screen: 'pick' }>) {
		limitReached = view.limitReached;
		const count = view.files.length;
		dropzone.dataset.compact = String(count > 0);
		choose.setAttribute('aria-disabled', String(view.limitReached));
		setText(
			chooseLabel,
			view.limitReached
				? 'That’s the most for one transfer'
				: count
					? 'Add more files'
					: 'Choose files'
		);
		pickFiles.render({ files: view.files, mode: 'pick', stats: null });
		setHidden(pickFiles.element, count === 0);
		setHidden(sendBar, count === 0);
		setText(sendLabel, count === 1 ? 'Send 1 file' : `Send ${count} files`);
		// Only when this pick went over: the hint about folders, from the drop, stays otherwise.
		if (view.notAdded) showHint(notAddedHint(view.notAdded.count, view.notAdded.max));
		setTitle(['Send files']);
		say('pick', '');
	}

	function renderTransfer(view: Extract<SendView, { screen: 'transfer' }>) {
		const delivered = view.files.filter((file) => file.state === 'done').length;
		const message = sendStatus(
			view.phase,
			view.phase === 'delivered' ? delivered : view.files.length
		);
		beam.set(BEAM[view.phase], view.stats.bytesPerSecond);
		setText(status, message.title);
		setText(statusBody, message.body);
		setHidden(statusCheck, view.phase !== 'delivered');
		setHidden(stop.element, view.phase === 'delivered');
		setHidden(sendMore, view.phase !== 'delivered');
		if (view.phase === 'delivered') stop.reset();
		setHidden(notice, view.notice === null);
		const noticeMessage = view.notice ? problemMessage(view.notice, 'send', 'notice') : null;
		setText(noticeTitle, noticeMessage?.title ?? '');
		setText(noticeBody, noticeMessage?.body ?? '');
		transferFiles.render({
			files: view.files,
			mode: 'send',
			stats: view.phase === 'delivered' ? null : view.stats
		});
		const progress = percent(view.stats.confirmedBytes, view.stats.totalBytes);
		setTitle(
			view.phase === 'delivered'
				? ['Delivered']
				: view.phase === 'sending'
					? [`${progress}%`, 'Sending']
					: [message.title]
		);
		say(`transfer:${view.phase}`, `${message.title}. ${message.body}`);
		sayNotice(view.notice?.kind ?? '', noticeMessage?.title ?? '');
	}

	function renderProblem(view: Extract<SendView, { screen: 'problem' }>) {
		const message = problemMessage(view.problem, 'send');
		const connection = isConnectionProblem(view.problem);
		setHidden(problemBeamSlot, !connection);
		setHidden(problemIcon, connection);
		setText(problemTitle, message.title);
		setText(problemBody, message.body);
		setHidden(problemDetail, !message.detail);
		setText(problemDetail, message.detail ?? '');
		setHidden(retry, !view.canRetry);
		// Starting over makes sense once files were chosen and the link itself still works.
		const linkWorks = !['link-invalid', 'link-ended', 'expired', 'unsupported'].includes(
			view.problem.kind
		);
		setHidden(startOver, !(linkWorks && view.files.length > 0));
		startOver.className = view.canRetry ? 'btn btn-secondary' : 'btn btn-primary';
		problemFiles.render({ files: view.files, mode: 'send', stats: null });
		setHidden(problemFiles.element, view.files.length === 0);
		setTitle([message.title]);
		say(`problem:${JSON.stringify(view.problem)}`, `${message.title}. ${message.body}`);
	}

	const render = (view: SendView) => {
		const changed = showScreen(root, view.screen, initial);
		if (changed) {
			stop.reset();
			if (view.screen !== 'pick') showHint('');
		}
		if (view.screen === 'pick') renderPick(view);
		else if (view.screen === 'transfer') renderTransfer(view);
		else renderProblem(view);
		initial = false;
	};

	return { update: batched(render) };
}
