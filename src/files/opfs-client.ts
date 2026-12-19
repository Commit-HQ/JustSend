// The page's side of the browser-storage Worker (src/workers/opfs.ts): one request at a time per file,
// each answered once the Worker has done it.
import { startWorker } from '../workers';
import type { OpfsRequest, OpfsResponse } from '../workers/opfs-protocol';
import opfsWorkerUrl from '../workers/opfs.ts?worker&url';

/** An error the Worker reported, with the DOMException name it had there. */
export class WorkerError extends Error {
	constructor(name: string, message: string) {
		super(message);
		this.name = name;
	}
}

type Pending = { resolve: () => void; reject: (error: Error) => void };

// Distributes Omit over the union, so each request keeps its own fields.
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

export class OpfsWorker {
	readonly #worker: Worker;
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	#failed: Error | null = null;

	constructor() {
		this.#worker = startWorker(opfsWorkerUrl, 'justsend-storage');
		this.#worker.addEventListener('message', (event: MessageEvent<OpfsResponse>) => {
			const response = event.data;
			const pending = this.#pending.get(response.id);
			if (!pending) return;
			this.#pending.delete(response.id);
			if (response.ok) pending.resolve();
			else pending.reject(new WorkerError(response.name, response.message));
		});
		// The script didn't load or threw at the top level. Nothing it was asked will be answered.
		this.#worker.addEventListener('error', (event) => {
			event.preventDefault();
			this.#fail(new WorkerError('UnknownError', `The storage worker failed: ${event.message}`));
		});
		this.#worker.addEventListener('messageerror', () => {
			this.#fail(new WorkerError('DataCloneError', 'The storage worker got an unreadable message'));
		});
	}

	#fail(error: Error): void {
		this.#failed ??= error;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}

	/** Sends `request`, transferring `transfer`, and resolves when the Worker has done it. */
	request(request: WithoutId<OpfsRequest>, transfer: Transferable[] = []): Promise<void> {
		if (this.#failed) return Promise.reject(this.#failed);
		const id = this.#nextId++;
		return new Promise<void>((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			try {
				this.#worker.postMessage({ ...request, id }, transfer);
			} catch (error) {
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Stops the Worker. Unanswered requests fail; the browser closes any handle still open. */
	terminate(): void {
		this.#worker.terminate();
		this.#fail(new WorkerError('AbortError', 'The storage worker was stopped'));
	}
}
