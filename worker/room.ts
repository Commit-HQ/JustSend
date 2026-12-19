import { DurableObject } from 'cloudflare:workers';

// One Room per link: the matchmaker between the host's browser and one sender's (docs/signaling.md).
// A stub until the signaling is built.
export class Room extends DurableObject<Env> {}
