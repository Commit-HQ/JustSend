// Small helpers to await session events in tests.
import type { ReceiverSession } from '../receiver';
import type { SenderSession } from '../sender';
import type { SessionEvent } from '../session';

type Session = SenderSession | ReceiverSession;

/** Resolves with the first event of one of `types`, or a fatal failure, whichever comes first. */
export function nextEvent<T extends SessionEvent['type']>(
	session: Session,
	...types: T[]
): Promise<Extract<SessionEvent, { type: T }> | Extract<SessionEvent, { type: 'failed' }>> {
	return new Promise((resolve) => {
		const off = session.on((event) => {
			if ((types as string[]).includes(event.type) || (event.type === 'failed' && event.fatal)) {
				off();
				resolve(
					event as Extract<SessionEvent, { type: T }> | Extract<SessionEvent, { type: 'failed' }>
				);
			}
		});
	});
}

/** Records every event a session emits. */
export function recordEvents(session: Session): SessionEvent[] {
	const events: SessionEvent[] = [];
	session.on((event) => events.push(event));
	return events;
}

/** Lets every queued microtask and pending macrotask run, so in-memory deliveries settle. */
export async function settle(rounds = 5): Promise<void> {
	for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}
