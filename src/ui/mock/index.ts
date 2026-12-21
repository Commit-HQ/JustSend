// The clickable mock, for reviewing the design: `?mock` on / or /to shows a small switcher with every
// screen, phase and problem, filled with fake data. Development only: src/receive.ts and src/send.ts load
// this with a dynamic import behind import.meta.env.DEV, so production builds don't contain it.
//
// URL parameters: `?mock=<state>` opens a state, `&bare` hides the switcher, `&freeze` stops the fake
// transfer at a fixed point (for screenshots).

import './mock.css';
import { nextUtcMidnight } from '../format';
import type {
	FileRow,
	Mounted,
	Problem,
	ReceiveActions,
	ReceiveView,
	SendActions,
	SendView,
	StorageKind
} from '../view';
import { FOLDER, HOSTILE_FILES, LINK, progressFiles, stats, total } from './data';

interface MockState<View> {
	id: string;
	group: string;
	label: string;
	/** `t` is milliseconds since the state was opened; animated states change with it. */
	view(t: number): View;
	animated?: boolean;
}

const params = new URLSearchParams(location.search);
const frozen = params.has('freeze');
/** The point a frozen transfer stops at. */
const FROZEN_T = 9_000;
/** How long the fake transfer takes before it starts over. */
const LOOP_MS = 22_000;

const PROBLEMS: Record<string, Problem> = {
	'cant-connect': { kind: 'cant-connect' },
	'busy-today': { kind: 'busy-today', resetsAt: nextUtcMidnight() },
	offline: { kind: 'offline' },
	'server-unreachable': { kind: 'server-unreachable' },
	'not-answering': { kind: 'not-answering' },
	expired: { kind: 'expired' },
	'link-invalid': { kind: 'link-invalid' },
	'link-ended': { kind: 'link-ended' },
	'link-busy': { kind: 'link-busy' },
	'stopped-you': { kind: 'stopped', by: 'you' },
	'stopped-them': { kind: 'stopped', by: 'them' },
	'unsupported-webrtc': { kind: 'unsupported', what: 'webrtc' },
	'unsupported-storage': { kind: 'unsupported', what: 'storage' },
	'private-window': { kind: 'private-window' },
	'storage-full': { kind: 'storage-full' },
	'permission-lost': { kind: 'permission-lost' },
	failed: { kind: 'failed', detail: 'DataChannel closed: sctp-failure (chunk 1842 of 9310)' }
};

const problem = (id: string): Problem => PROBLEMS[id] ?? { kind: 'failed' };

/** A batch that loops, `t` ms in. */
function transfer(files: readonly Omit<FileRow, 'confirmed' | 'state'>[], t: number) {
	const bytes = total(files);
	const at = frozen ? FROZEN_T : t % LOOP_MS;
	const confirmed = Math.round(bytes * Math.min(1, at / (LOOP_MS - 2000)));
	return {
		files: progressFiles(files, confirmed),
		stats: stats(bytes, confirmed, at, bytes / ((LOOP_MS - 2000) / 1000))
	};
}

const finished = (files = HOSTILE_FILES): FileRow[] =>
	files.map((file) => ({ ...file, confirmed: file.size, state: 'done' }));

const queued = (files = HOSTILE_FILES): FileRow[] =>
	files.map((file) => ({ ...file, confirmed: 0, state: 'queued' }));

// The receive page.

type SessionView = Extract<ReceiveView, { screen: 'session' }>;

function session(
	phase: SessionView['phase'],
	storage: StorageKind,
	t: number,
	extra: Partial<SessionView> = {}
): SessionView {
	const moving = transfer(HOSTILE_FILES, t);
	const files =
		phase === 'receiving' || phase === 'reconnecting'
			? moving.files
			: phase === 'received'
				? finished()
				: [];
	return {
		screen: 'session',
		link: LINK,
		expiresAt: Date.now() + 23 * 3600_000,
		storage,
		folderName: storage === 'folder' ? FOLDER : null,
		phase,
		files,
		stats: phase === 'receiving' || phase === 'reconnecting' ? moving.stats : null,
		notice: null,
		keepAwake: { on: false, refused: false },
		...extra
	};
}

const RECEIVE: MockState<ReceiveView>[] = [
	{
		id: 'start',
		group: 'Start',
		label: 'Start (folder)',
		view: () => ({ screen: 'start', storage: 'folder', creating: false })
	},
	{
		id: 'start-browser',
		group: 'Start',
		label: 'Start (browser storage)',
		view: () => ({ screen: 'start', storage: 'browser', creating: false })
	},
	{
		id: 'start-creating',
		group: 'Start',
		label: 'Creating the link',
		view: () => ({ screen: 'start', storage: 'folder', creating: true })
	},
	{
		id: 'waiting',
		group: 'Session',
		label: 'Waiting (folder)',
		view: (t) => session('waiting', 'folder', t)
	},
	{
		id: 'waiting-browser',
		group: 'Session',
		label: 'Waiting (browser storage)',
		view: (t) => session('waiting', 'browser', t)
	},
	{
		id: 'waiting-awake',
		group: 'Session',
		label: 'Waiting, screen kept on',
		view: (t) => session('waiting', 'folder', t, { keepAwake: { on: true, refused: false } })
	},
	{
		id: 'waiting-awake-refused',
		group: 'Session',
		label: 'Waiting, screen on refused',
		view: (t) => session('waiting', 'folder', t, { keepAwake: { on: true, refused: true } })
	},
	{
		id: 'waiting-no-wake-lock',
		group: 'Session',
		label: 'Waiting, no Wake Lock',
		view: (t) => session('waiting', 'folder', t, { keepAwake: null })
	},
	{
		id: 'notice',
		group: 'Session',
		label: 'Waiting, sender couldn’t connect',
		view: (t) => session('waiting', 'folder', t, { notice: problem('cant-connect') })
	},
	{
		id: 'notice-permission',
		group: 'Session',
		label: 'Folder permission lost',
		view: (t) => session('waiting', 'folder', t, { notice: problem('permission-lost') })
	},
	{
		id: 'notice-offline',
		group: 'Session',
		label: 'Offline, link open',
		view: (t) => session('waiting', 'folder', t, { notice: problem('offline') })
	},
	{
		id: 'notice-server',
		group: 'Session',
		label: 'Receiving, server unreachable',
		animated: true,
		view: (t) =>
			session('receiving', 'folder', t, {
				notice: { kind: 'server-unreachable', channelOpen: true }
			})
	},
	{
		id: 'notice-server-waiting',
		group: 'Session',
		label: 'Waiting, server unreachable',
		view: (t) => session('waiting', 'folder', t, { notice: problem('server-unreachable') })
	},
	{
		id: 'notice-lost',
		group: 'Session',
		label: 'Connection lost, gave up',
		view: (t) =>
			session('waiting', 'folder', t, { notice: { kind: 'failed', detail: 'connection lost' } })
	},
	{
		id: 'connecting',
		group: 'Session',
		label: 'Connecting',
		view: (t) => session('connecting', 'folder', t)
	},
	{
		id: 'receiving',
		group: 'Session',
		label: 'Receiving (folder)',
		animated: true,
		view: (t) => session('receiving', 'folder', t)
	},
	{
		id: 'receiving-browser',
		group: 'Session',
		label: 'Receiving (browser storage)',
		animated: true,
		view: (t) => session('receiving', 'browser', t)
	},
	{
		id: 'reconnecting',
		group: 'Session',
		label: 'Reconnecting',
		view: () => session('reconnecting', 'folder', FROZEN_T)
	},
	{
		id: 'received',
		group: 'Session',
		label: 'Received (folder)',
		view: (t) => session('received', 'folder', t)
	},
	{
		id: 'received-browser',
		group: 'Session',
		label: 'Received (browser storage)',
		view: (t) =>
			session('received', 'browser', t, {
				files: finished().map((file, index) => ({ ...file, saved: index < 2 }))
			})
	},
	{
		id: 'ready-more',
		group: 'Session',
		label: 'Ready for more',
		view: (t) => session('waiting', 'folder', t, { files: finished().slice(0, 3) })
	},
	...[
		'cant-connect',
		'busy-today',
		'offline',
		'server-unreachable',
		'expired',
		'stopped-you',
		'stopped-them',
		'unsupported-webrtc',
		'unsupported-storage',
		'private-window',
		'storage-full',
		'failed'
	].map((id): MockState<ReceiveView> => ({
		id: `ended-${id}`,
		group: 'Ended',
		label: id,
		view: () => ({
			screen: 'ended',
			reason: problem(id),
			files: id === 'storage-full' || id === 'stopped-them' ? finished().slice(0, 4) : [],
			storage: id === 'storage-full' ? 'browser' : 'folder'
		})
	}))
];

// The send page.

const SEND: MockState<SendView>[] = [
	{
		id: 'pick',
		group: 'Pick',
		label: 'Nothing picked',
		view: () => ({ screen: 'pick', files: [], limitReached: false, notAdded: null })
	},
	{
		id: 'pick-files',
		group: 'Pick',
		label: 'Files picked (hostile names)',
		view: () => ({
			screen: 'pick',
			files: queued(),
			limitReached: false,
			notAdded: null
		})
	},
	{
		id: 'pick-one',
		group: 'Pick',
		label: 'One file picked',
		view: () => ({
			screen: 'pick',
			files: queued(HOSTILE_FILES.slice(0, 1)),
			limitReached: false,
			notAdded: null
		})
	},
	{
		id: 'pick-limit',
		group: 'Pick',
		label: 'Limit reached',
		view: () => ({
			screen: 'pick',
			files: queued(),
			limitReached: true,
			notAdded: null
		})
	},
	{
		id: 'pick-not-added',
		group: 'Pick',
		label: 'Limit reached, some not added',
		view: () => ({
			screen: 'pick',
			files: queued(),
			limitReached: true,
			notAdded: { count: 12, max: 1000 }
		})
	},
	...(['connecting', 'waiting-for-recipient', 'sending', 'reconnecting', 'delivered'] as const).map(
		(phase): MockState<SendView> => ({
			id: phase,
			group: 'Transfer',
			label: phase,
			animated: phase === 'sending',
			view: (t) => {
				const moving = transfer(HOSTILE_FILES, phase === 'sending' ? t : FROZEN_T);
				return {
					screen: 'transfer',
					phase,
					files:
						phase === 'delivered'
							? finished()
							: phase === 'connecting' || phase === 'waiting-for-recipient'
								? queued()
								: moving.files,
					stats:
						phase === 'connecting' || phase === 'waiting-for-recipient'
							? { ...moving.stats, confirmedBytes: 0, bytesPerSecond: null, secondsLeft: null }
							: moving.stats,
					notice: null
				};
			}
		})
	),
	{
		id: 'connecting-offline',
		group: 'Transfer',
		label: 'connecting, offline',
		view: () => ({
			screen: 'transfer',
			phase: 'connecting',
			files: queued(),
			stats: {
				totalBytes: total(HOSTILE_FILES),
				confirmedBytes: 0,
				bytesPerSecond: null,
				secondsLeft: null
			},
			notice: problem('offline')
		})
	},
	{
		id: 'sending-server',
		group: 'Transfer',
		label: 'sending, server unreachable',
		animated: true,
		view: (t) => ({
			screen: 'transfer',
			phase: 'sending',
			...transfer(HOSTILE_FILES, t),
			notice: { kind: 'server-unreachable', channelOpen: true }
		})
	},
	{
		id: 'connecting-server',
		group: 'Transfer',
		label: 'connecting, server unreachable',
		view: () => ({
			screen: 'transfer',
			phase: 'connecting',
			files: queued(),
			stats: {
				totalBytes: total(HOSTILE_FILES),
				confirmedBytes: 0,
				bytesPerSecond: null,
				secondsLeft: null
			},
			notice: problem('server-unreachable')
		})
	},
	...[
		'cant-connect',
		'busy-today',
		'offline',
		'server-unreachable',
		'not-answering',
		'expired',
		'link-invalid',
		'link-ended',
		'link-busy',
		'stopped-you',
		'stopped-them',
		'unsupported-webrtc',
		'storage-full',
		'failed'
	].map((id): MockState<SendView> => ({
		id: `problem-${id}`,
		group: 'Problem',
		label: id,
		view: () => {
			const midway = transfer(HOSTILE_FILES, FROZEN_T).files.map((file): FileRow =>
				file.state === 'active' ? { ...file, state: 'failed' } : file
			);
			const withFiles = ['stopped-you', 'stopped-them', 'failed', 'storage-full'].includes(id);
			return {
				screen: 'problem',
				problem: problem(id),
				canRetry: !['link-invalid', 'link-ended', 'expired', 'unsupported-webrtc'].includes(id),
				files: withFiles
					? midway.map((file) =>
							file.state === 'queued' && id.startsWith('stopped')
								? { ...file, state: 'cancelled' }
								: file
						)
					: []
			};
		}
	}))
];

// The switcher.

function switcher<View>(
	states: MockState<View>[],
	ui: Mounted<View>,
	initial: string | null
): { open(id: string): void; show(view: View): void } {
	let current: MockState<View> | undefined;
	let openedAt = 0;
	let ticker: ReturnType<typeof setInterval> | undefined;

	const select = document.createElement('select');
	select.setAttribute('aria-label', 'Mock state');
	const groups = new Map<string, HTMLOptGroupElement>();
	for (const state of states) {
		let group = groups.get(state.group);
		if (!group) {
			group = document.createElement('optgroup');
			group.label = state.group;
			groups.set(state.group, group);
			select.append(group);
		}
		const option = document.createElement('option');
		option.value = state.id;
		option.textContent = state.label;
		group.append(option);
	}

	const step = (by: number) => {
		const index = states.findIndex((state) => state === current);
		const next = states[(index + by + states.length) % states.length];
		if (next) open(next.id);
	};
	const button = (text: string, label: string, by: number) => {
		const element = document.createElement('button');
		element.type = 'button';
		element.textContent = text;
		element.setAttribute('aria-label', label);
		element.addEventListener('click', () => step(by));
		return element;
	};

	const bar = document.createElement('div');
	bar.className = 'mock-bar';
	const title = document.createElement('span');
	title.className = 'mock-title';
	title.textContent = 'Mock';
	bar.append(title, button('‹', 'Previous state', -1), select, button('›', 'Next state', 1));
	if (!params.has('bare')) document.body.append(bar);

	select.addEventListener('change', () => open(select.value));
	document.addEventListener('keydown', (event) => {
		if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey) return;
		if (event.key === '[') step(-1);
		if (event.key === ']') step(1);
	});

	function open(id: string) {
		const state = states.find((candidate) => candidate.id === id) ?? states[0];
		if (!state) return;
		current = state;
		openedAt = performance.now();
		select.value = state.id;
		const url = new URL(location.href);
		url.searchParams.set('mock', state.id);
		history.replaceState(null, '', url);
		clearInterval(ticker);
		ui.update(state.view(0));
		if (state.animated && !frozen) {
			ticker = setInterval(() => ui.update(state.view(performance.now() - openedAt)), 100);
		}
	}

	open(initial ?? states[0]?.id ?? '');
	(globalThis as { __justsendMock?: { states: string[] } }).__justsendMock = {
		states: states.map((state) => state.id)
	};

	return {
		open,
		show(view) {
			clearInterval(ticker);
			ui.update(view);
		}
	};
}

const wanted = () => params.get('mock') || null;

export function mockReceive(ui: Mounted<ReceiveView>, actions: ReceiveActions): void {
	const mock = switcher(RECEIVE, ui, wanted());
	let saved = new Set<string>();
	const stored = () => finished().map((file) => ({ ...file, saved: saved.has(file.id) }));
	const showStored = () =>
		mock.show({
			...session('received', 'browser', 0),
			files: stored()
		});
	Object.assign(actions, {
		createLink() {
			mock.open('start-creating');
			setTimeout(() => mock.open('waiting'), 900);
		},
		closeLink: () => mock.open('ended-stopped-you'),
		newLink: () => mock.open('start'),
		retry: () => mock.open('start'),
		save(id: string) {
			saved.add(id);
			showStored();
		},
		saveAll() {
			saved = new Set(HOSTILE_FILES.map((file) => file.id));
			showStored();
		},
		clearStored: () => mock.show({ ...session('waiting', 'browser', 0), files: [] }),
		regrant: () => mock.open('waiting'),
		setKeepAwake: (on: boolean) => mock.open(on ? 'waiting-awake' : 'waiting')
	} satisfies ReceiveActions);
}

export function mockSend(ui: Mounted<SendView>, actions: SendActions): void {
	const mock = switcher(SEND, ui, wanted());
	let picked: Omit<FileRow, 'confirmed' | 'state'>[] = [];
	let next = 0;
	const showPicked = () =>
		mock.show({
			screen: 'pick',
			files: queued(picked),
			limitReached: picked.length >= 50,
			notAdded: null
		});
	Object.assign(actions, {
		addFiles(files: File[]) {
			picked = [
				...picked,
				...files.map((file) => ({ id: `p${next++}`, name: file.name, size: file.size }))
			];
			showPicked();
		},
		removeFile(id: string) {
			picked = picked.filter((file) => file.id !== id);
			showPicked();
		},
		send() {
			mock.open('connecting');
			setTimeout(() => mock.open('sending'), 1200);
		},
		stop: () => mock.open('problem-stopped-you'),
		sendMore() {
			picked = [];
			mock.open('pick');
		},
		retry: () => mock.open('connecting')
	} satisfies SendActions);
}
