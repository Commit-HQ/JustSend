import { DurableObject } from 'cloudflare:workers';

// The single Stats object: anonymous daily counters of direct connections that could and couldn't be made
// (docs/signaling.md#stats). A stub until the counters are built.
export class Stats extends DurableObject<Env> {}
