// The contract between the app and the interface. The app computes these plain objects from the real
// protocol state and hands them to `update(view)`; the interface only draws them and reports what the
// person pressed through the actions. Plain data only: no DOM, no classes, no functions, so a view can be
// logged, compared or built in a test.

/** Where the host's files go: a folder they picked (Chrome, Edge) or the browser's private storage. */
export type StorageKind = 'folder' | 'browser';

export interface FileRow {
	/** Stable for the page's life: the interface keys its rows by it. */
	id: string;
	/** Untrusted: it came from a stranger. Rendered with textContent only. */
	name: string;
	/** Bytes. */
	size: number;
	/** Bytes confirmed on the receiver's disk. */
	confirmed: number;
	state: 'queued' | 'active' | 'done' | 'failed' | 'cancelled';
	/** Browser storage only: the person pressed Save for this file. */
	saved?: boolean;
}

export interface TransferStats {
	totalBytes: number;
	confirmedBytes: number;
	/** Null until there's a fair estimate. */
	bytesPerSecond: number | null;
	/** Null until there's a fair estimate. */
	secondsLeft: number | null;
}

export type Problem =
	/** The two networks can't connect directly (no relay). */
	| { kind: 'cant-connect' }
	/** The free daily capacity is used up. It resets at 00:00 UTC, shown in local time. */
	| { kind: 'busy-today'; resetsAt: number }
	| { kind: 'offline' }
	/**
	 * The signaling server doesn't answer right now, though this browser is online: busy or briefly down.
	 * A direct connection that is already open doesn't need it and carries on; `channelOpen` says, for a
	 * notice, whether there is one, so the page only says files keep going when they can.
	 */
	| { kind: 'server-unreachable'; channelOpen?: boolean }
	/** Send page: the host's page is in the room but doesn't answer, as when it's asleep or frozen. */
	| { kind: 'not-answering' }
	| { kind: 'expired' }
	/** Send page: the link is incomplete or malformed. */
	| { kind: 'link-invalid' }
	/**
	 * Send page: no such room, the host closed it, or the host never came back. `detail` is for
	 * developers, as for `failed`.
	 */
	| { kind: 'link-ended'; detail?: string }
	/** Send page: someone else is sending right now. */
	| { kind: 'link-busy' }
	| { kind: 'stopped'; by: 'you' | 'them' }
	| { kind: 'unsupported'; what: 'webrtc' | 'storage' }
	/** Receive page: private windows can't hold files (Firefox). */
	| { kind: 'private-window' }
	| { kind: 'storage-full' }
	/** The host's browser no longer lets JustSend write into the folder. The host can allow it again. */
	| { kind: 'permission-lost' }
	/** `detail` is for developers: shown small and in mono, never as the main message. */
	| { kind: 'failed'; detail?: string };

export type ReceivePhase = 'waiting' | 'connecting' | 'receiving' | 'reconnecting' | 'received';

export type ReceiveView =
	| {
			screen: 'start';
			storage: StorageKind;
			/** Between pressing Create link and the session: the button shows it's busy. */
			creating: boolean;
	  }
	| {
			screen: 'session';
			/** The full link, `…/to#v1.…`. Shown middle-truncated, copied in full. */
			link: string;
			/** Ms since epoch. */
			expiresAt: number;
			storage: StorageKind;
			/** The subfolder files are written into, when storage is 'folder'. */
			folderName: string | null;
			phase: ReceivePhase;
			/** Every file of this session, oldest first. */
			files: FileRow[];
			/** The current batch, or null between batches. */
			stats: TransferStats | null;
			/** Shown inline while the link stays open, for example cant-connect. */
			notice: Problem | null;
			/**
			 * The switch that keeps the screen on while the link waits, so the device doesn't sleep before
			 * files come. Null where the browser can't keep the screen on. `refused`: it's on, but the browser
			 * said no.
			 */
			keepAwake: { on: boolean; refused: boolean } | null;
	  }
	| {
			screen: 'ended';
			reason: Problem;
			/** Files from the session, so stored ones can still be saved. */
			files: FileRow[];
			storage: StorageKind | null;
	  };

export type SendPhase =
	'connecting' | 'waiting-for-recipient' | 'sending' | 'reconnecting' | 'delivered';

export type SendView =
	| {
			screen: 'pick';
			files: FileRow[];
			/** No more files can be added to this transfer. */
			limitReached: boolean;
			/** Files just picked that weren't added because the transfer was full, and the most it takes. */
			notAdded: { count: number; max: number } | null;
	  }
	| {
			screen: 'transfer';
			phase: SendPhase;
			files: FileRow[];
			stats: TransferStats;
			/** Shown inline while the transfer goes on, for example offline. */
			notice: Problem | null;
	  }
	| {
			screen: 'problem';
			problem: Problem;
			/** Show "Try again", which calls `retry()`. */
			canRetry: boolean;
			files: FileRow[];
	  };

export interface ReceiveActions {
	/**
	 * Called synchronously inside the click, with no await or animation frame in between, so it may open
	 * the folder picker (`showDirectoryPicker()` needs the click's user activation).
	 */
	createLink(): void;
	/** Already confirmed by the person (two-step). */
	closeLink(): void;
	/** Browser storage: save one stored file to the person's downloads. */
	save(fileId: string): void;
	saveAll(): void;
	/** Browser storage: delete what this session stored. */
	clearStored(): void;
	newLink(): void;
	retry(): void;
	/**
	 * Folder storage, after a permission-lost notice: ask to write into the folder again. Called
	 * synchronously inside the click, since the browser only asks during one.
	 */
	regrant(): void;
	/** The keep-the-screen-on switch was turned on or off. It stays as set for the page's life. */
	setKeepAwake(on: boolean): void;
}

export interface SendActions {
	/** Files the person picked or dropped. Folders are filtered out before this. */
	addFiles(files: File[]): void;
	removeFile(id: string): void;
	send(): void;
	/** Already confirmed by the person (two-step). */
	stop(): void;
	sendMore(): void;
	retry(): void;
}

export interface Mounted<View> {
	/** Cheap and idempotent: call it as often as the state changes, even many times a second. */
	update(view: View): void;
}
