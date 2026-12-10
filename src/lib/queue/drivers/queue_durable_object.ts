import type {
	KeetaAnchorQueueStorageDriver,
	KeetaAnchorQueueStorageOptions,
	KeetaAnchorQueueRequest,
	KeetaAnchorQueueRequestID,
	KeetaAnchorQueueEntry,
	KeetaAnchorQueueEntryExtra,
	KeetaAnchorQueueEntryAncillaryData,
	KeetaAnchorQueueStatus,
	KeetaAnchorQueueFilter,
	KeetaAnchorQueueDeleteInput,
	KeetaAnchorQueueWorkerID
} from '../index.ts';
import { MethodLogger } from '../internal.js';
import type { Logger } from '../../log/index.ts';
import type { JSONSerializable } from '../../utils/json.js';
import type { DurableObjectNamespaceLike, StorageEntryJSON } from '../../cloudflare/durable-object.js';
import {
	DEFAULT_STORAGE_OBJECT_NAME,
	assertStorageEntry,
	callStorageDurableObject,
	storageRequestID
} from '../../cloudflare/durable-object.js';

export type KeetaAnchorQueueStorageDriverDurableObjectOptions = KeetaAnchorQueueStorageOptions & {
	namespace: DurableObjectNamespaceLike;
	objectName?: string | undefined;
};

export default class KeetaAnchorQueueStorageDriverDurableObject<QueueRequest extends JSONSerializable = JSONSerializable, QueueResult extends JSONSerializable = JSONSerializable> implements KeetaAnchorQueueStorageDriver<QueueRequest, QueueResult> {
	readonly name = 'KeetaAnchorQueueStorageDriverDurableObject';
	readonly id: string;
	readonly path: string[];
	readonly #pathStr: string;
	readonly #logger: Logger | undefined;
	readonly #objectName: string;
	#namespace: DurableObjectNamespaceLike | null;

	constructor(options: KeetaAnchorQueueStorageDriverDurableObjectOptions) {
		this.id = options.id ?? crypto.randomUUID();
		this.#logger = options.logger;
		this.#namespace = options.namespace;
		this.#objectName = options.objectName ?? DEFAULT_STORAGE_OBJECT_NAME;
		this.path = [...(options.path ?? [])];
		this.#pathStr = ['root', ...this.path].join('.');
		Object.freeze(this.path);
	}

	#methodLogger(method: string): Logger | undefined {
		return(MethodLogger(this.#logger, {
			class: 'KeetaAnchorQueueStorageDriverDurableObject',
			file: 'src/lib/queue/drivers/queue_durable_object.ts',
			method: method,
			instanceID: this.id
		}));
	}

	#namespaceOrThrow(): DurableObjectNamespaceLike {
		if (this.#namespace === null) {
			throw(new Error('The queue storage driver was destroyed'));
		}

		return(this.#namespace);
	}

	#decode(input: unknown): KeetaAnchorQueueEntry<QueueRequest, QueueResult> {
		const entry: StorageEntryJSON = assertStorageEntry(input);

		return({
			id: storageRequestID(entry.id),
			/* The queue stores the request and output that its caller gave it */
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			request: entry.request as QueueRequest,
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			output: entry.output as QueueResult | null,
			lastError: entry.lastError,
			status: entry.status,
			created: new Date(entry.created),
			updated: new Date(entry.updated),
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			worker: entry.worker as KeetaAnchorQueueWorkerID | null,
			failures: entry.failures,
			idempotentKeys: entry.idempotentKeys === undefined ? undefined : new Set(entry.idempotentKeys.map(storageRequestID))
		});
	}

	async add(request: KeetaAnchorQueueRequest<QueueRequest>, info?: KeetaAnchorQueueEntryExtra): Promise<KeetaAnchorQueueRequestID> {
		const result = await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, {
			operation: 'queue.add',
			path: this.#pathStr,
			request,
			...(info?.id !== undefined ? { id: String(info.id) } : {}),
			...(info?.idempotentKeys !== undefined ? { idempotentKeys: [...info.idempotentKeys].map(String) } : {}),
			...(info?.status !== undefined ? { status: info.status } : {})
		});

		if (typeof result !== 'string') {
			throw(new Error('internal error: The storage Durable Object returned no entry ID'));
		}

		this.#methodLogger('add')?.debug(`Enqueued request with id ${result}`);

		return(storageRequestID(result));
	}

	async setStatus(id: KeetaAnchorQueueRequestID, status: KeetaAnchorQueueStatus, ancillary?: KeetaAnchorQueueEntryAncillaryData<QueueResult>): Promise<void> {
		await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, {
			operation: 'queue.setStatus',
			path: this.#pathStr,
			id: String(id),
			status,
			ancillary: {
				...(ancillary?.oldStatus !== undefined ? { oldStatus: ancillary.oldStatus } : {}),
				...(ancillary?.by !== undefined ? { by: ancillary.by } : {}),
				...(ancillary?.output !== undefined ? { output: ancillary.output } : {}),
				...(ancillary?.error !== undefined ? { error: ancillary.error } : {})
			}
		});
	}

	async get(id: KeetaAnchorQueueRequestID): Promise<KeetaAnchorQueueEntry<QueueRequest, QueueResult> | null> {
		const result = await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, { operation: 'queue.get', path: this.#pathStr, id: String(id) });
		if (result === null) {
			return(null);
		}

		return(this.#decode(result));
	}

	async query(filter?: KeetaAnchorQueueFilter): Promise<KeetaAnchorQueueEntry<QueueRequest, QueueResult>[]> {
		const result = await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, {
			operation: 'queue.query',
			path: this.#pathStr,
			...(filter?.status !== undefined ? { status: filter.status } : {}),
			...(filter?.updatedBefore !== undefined ? { updatedBefore: filter.updatedBefore.getTime() } : {}),
			...(filter?.limit !== undefined ? { limit: filter.limit } : {})
		});

		if (!Array.isArray(result)) {
			throw(new Error('internal error: The storage Durable Object returned no entry list'));
		}

		return(result.map((entry) => {
			return(this.#decode(entry));
		}));
	}

	async claimNext(status: KeetaAnchorQueueStatus, worker: KeetaAnchorQueueWorkerID): Promise<KeetaAnchorQueueEntry<QueueRequest, QueueResult> | null> {
		const result = await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, { operation: 'queue.claimNext', path: this.#pathStr, status, worker });
		if (result === null) {
			return(null);
		}

		return(this.#decode(result));
	}

	async delete(input: KeetaAnchorQueueDeleteInput[]): Promise<void> {
		if (input.length === 0) {
			return;
		}

		await callStorageDurableObject(this.#namespaceOrThrow(), this.#objectName, {
			operation: 'queue.delete',
			path: this.#pathStr,
			entries: input.map(function(entry) {
				return({ id: String(entry.id), status: entry.status });
			})
		});
	}

	async partition(path: string): Promise<KeetaAnchorQueueStorageDriver<QueueRequest, QueueResult>> {
		return(new KeetaAnchorQueueStorageDriverDurableObject<QueueRequest, QueueResult>({
			id: `${this.id}::${path}`,
			logger: this.#logger,
			namespace: this.#namespaceOrThrow(),
			objectName: this.#objectName,
			path: [...this.path, path]
		}));
	}

	async destroy(): Promise<void> {
		this.#namespace = null;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.destroy();
	}
}
