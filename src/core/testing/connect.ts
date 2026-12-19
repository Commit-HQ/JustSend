// Runs real handshakes in memory, so session tests (and the integration tests later) use real keys.
import {
	createHostIdentity,
	HostHandshake,
	SenderHandshake,
	type EstablishedSession,
	type HostIdentity
} from '../handshake';
import type { ReceiverSession } from '../receiver';
import type { SenderSession } from '../sender';
import {
	createTransportPair,
	type TransportPair,
	type TransportPairOptions
} from './memory-transport';

export interface HandshakePair {
	identity: HostIdentity;
	host: EstablishedSession;
	sender: EstablishedSession;
}

/** One complete handshake between a host and a sender, passing the strings directly. */
export async function handshake(identity?: HostIdentity): Promise<HandshakePair> {
	const id = identity ?? (await createHostIdentity());
	const hostSide = new HostHandshake(id);
	const senderSide = new SenderHandshake(id.link);
	const init = await senderSide.receiveHello(hostSide.hello());
	const { accept, session: host } = await hostSide.receiveInit(init);
	const sender = await senderSide.receiveAccept(accept);
	return { identity: id, host, sender };
}

/** A fresh handshake and a fresh transport pair, attached to both sessions: a (re)connection. */
export async function connect(
	sender: SenderSession,
	receiver: ReceiverSession,
	options?: TransportPairOptions & { identity?: HostIdentity }
): Promise<TransportPair & { identity: HostIdentity }> {
	const pair = await handshake(options?.identity);
	const transports = createTransportPair(options);
	receiver.attach(transports.b, pair.host.keys);
	sender.attach(transports.a, pair.sender.keys);
	return { ...transports, identity: pair.identity };
}
