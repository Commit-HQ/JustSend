// The protocol: keys, the link, encryption of the transfer (docs/protocol.md). Pure logic, no DOM: it runs
// unchanged in browsers and in Node.

export { CoreError, isCoreError, type CoreErrorCode } from './errors';
export * from './limits';
export {
	formatLink,
	formatLinkFragment,
	parseLink,
	parseLinkFragment,
	roomIdFor,
	pinFor,
	LINK_PATH,
	type LinkParts,
	type LinkErrorCode,
	type LinkParseResult
} from './link';
export { roomMessageType, type RoomMessageType } from './room';
export {
	createHostIdentity,
	HostHandshake,
	SenderHandshake,
	type HostIdentity,
	type EstablishedSession,
	type SessionKeys,
	type Role
} from './handshake';
export type { SignalChannel } from './signal';
export type { Transport, TransportHandlers } from './transport';
export type {
	AnnouncedFile,
	FileProgress,
	FileState,
	SessionEvent,
	SessionListener,
	SessionSnapshot
} from './session';
export {
	SenderSession,
	type Source,
	type SourceFile,
	type SenderOptions,
	type SenderPhase,
	type SenderSnapshot
} from './sender';
export { ReceiverSession, type ReceiverPhase } from './receiver';
export * from './sink';
