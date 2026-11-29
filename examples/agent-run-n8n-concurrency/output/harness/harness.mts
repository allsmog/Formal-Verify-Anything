import { EventEmitter } from 'node:events';
class TypedEmitter<T> extends EventEmitter { debouncedEmit(e: string, p: unknown) {} }

type ConcurrencyEvents = {
	'execution-throttled': { executionId: string };
	'execution-released': string;
	'concurrency-check': { capacity: number };
};

export class ConcurrencyQueue extends TypedEmitter<ConcurrencyEvents> {
	private readonly queue: Array<{
		executionId: string;
		resolve: () => void;
	}> = [];

	private capacity: number;
	constructor(capacity: number) {
		super();
		this.capacity = capacity;
	}

	async enqueue(executionId: string) {
		this.capacity--;

		this.debouncedEmit('concurrency-check', { capacity: this.capacity });

		if (this.capacity < 0) {
			this.emit('execution-throttled', { executionId });

			// eslint-disable-next-line @typescript-eslint/return-await
			return new Promise<void>((resolve) => this.queue.push({ executionId, resolve }));
		}
	}

	get currentCapacity() {
		return this.capacity;
	}

	dequeue() {
		this.capacity++;

		this.resolveNext();
	}

	remove(executionId: string) {
		const index = this.queue.findIndex((item) => item.executionId === executionId);

		if (index > -1) {
			this.queue.splice(index, 1);

			this.capacity++;

			this.resolveNext();
		}
	}

	getAll() {
		return new Set(this.queue.map((item) => item.executionId));
	}

	has(executionId: string) {
		return this.queue.some((item) => item.executionId === executionId);
	}

	private resolveNext() {
		const item = this.queue.shift();

		if (!item) return;

		const { resolve, executionId } = item;

		this.emit('execution-released', executionId);

		resolve();
	}
}

async function scenario(name: string, limit: number, body: (q: ConcurrencyQueue, start: (id: string) => void) => Promise<void>) {
	const q = new ConcurrencyQueue(limit);
	let running = 0, maxRunning = 0;
	const started: string[] = [];
	const start = (id: string) => {
		void q.enqueue(id).then(() => { running++; maxRunning = Math.max(maxRunning, running); started.push(id); });
	};
	await body(q, start);
	await new Promise((r) => setImmediate(r));
	console.log(`${name}: limit=${limit} running=${running} maxRunning=${maxRunning} started=[${started}] waiting=[${[...q.getAll()]}] capacity=${q.currentCapacity}`);
}
const tick = () => new Promise((r) => setImmediate(r));
await scenario('A remove waiting', 1, async (q, start) => {
	start('1'); start('2'); start('3'); await tick();
	q.remove('3');
});
await scenario('B removeAll loop', 1, async (q, start) => {
	for (const id of ['1', '2', '3', '4', '5']) start(id);
	await tick();
	for (const id of q.getAll()) q.remove(id);
});
