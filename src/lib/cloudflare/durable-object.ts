import { createAssert } from 'typia';
import type {
	KeetaAnchorQueueEntryAncillaryData,
	KeetaAnchorQueueRequestID,
	KeetaAnchorQueueStatus,
	KeetaAnchorQueueWorkerID
} from '../queue/index.ts';
import { ManageStatusUpdates, ConvertStringToRequestID } from '../queue/internal.js';
import { Errors } from '../queue/common.js';
import type { JSONSerializable } from '../utils/json.js';

type SQLValue = string | number | null | ArrayBuffer;

/**
 * The part of the Durable Object storage API (`ctx.storage`) that
 * {@link KeetaAnchorStorageDurableObject} uses: the SQLite storage backend
 */
export interface DurableObjectSQLStorage {
	sql: {
		exec(query: string, ...bindings: SQLValue[]): { toArray(): { [column: string]: SQLValue; }[]; readonly rowsWritten: number; };
	};
	transactionSync<T>(closure: () => T): T;
}

/**
 * The part of a Durable Object namespace binding that the storage
 * clients use
 */
export interface DurableObjectNamespaceLike {
	idFromName(name: string): unknown;
	get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response>; };
}

export const DEFAULT_STORAGE_OBJECT_NAME = 'keeta-anchor-storage';

type AncillaryJSON = {
	oldStatus?: KeetaAnchorQueueStatus;
	by?: number;
	output?: JSONSerializable | null;
	error?: string;
};

type StorageOperation = {
	operation: 'queue.add';
	path: string;
	request: JSONSerializable;
	id?: string;
	idempotentKeys?: string[];
	status?: KeetaAnchorQueueStatus;
} | {
	operation: 'queue.setStatus';
	path: string;
	id: string;
	status: KeetaAnchorQueueStatus;
	ancillary?: AncillaryJSON;
} | {
	operation: 'queue.get';
	path: string;
	id: string;
} | {
	operation: 'queue.query';
	path: string;
	status?: KeetaAnchorQueueStatus;
	updatedBefore?: number;
	limit?: number;
} | {
	operation: 'queue.claimNext';
	path: string;
	status: KeetaAnchorQueueStatus;
	worker: number;
} | {
	operation: 'queue.delete';
	path: string;
	entries: { id: string; status: KeetaAnchorQueueStatus; }[];
} | {
	operation: 'replay.claim';
	key: string;
	expiresAt: number;
};

/** @internal */
export type StorageEntryJSON = {
	id: string;
	request: JSONSerializable;
	output: JSONSerializable | null;
	lastError: string | null;
	status: KeetaAnchorQueueStatus;
	created: number;
	updated: number;
	worker: number | null;
	failures: number;
	idempotentKeys?: string[];
};

type StorageErrorJSON = {
	type: 'IdempotentExists';
	message: string;
	idempotentIDs: string[];
} | {
	type: 'IncorrectState';
	id: string;
	expected: KeetaAnchorQueueStatus;
	actual: KeetaAnchorQueueStatus;
} | {
	type: 'Error';
	message: string;
};

type StorageResponseJSON = { ok: true; result: JSONSerializable; } | { ok: false; error: StorageErrorJSON; };

const assertStorageOperation: (input: unknown) => StorageOperation = createAssert<StorageOperation>();
const assertStorageResponse: (input: unknown) => StorageResponseJSON = createAssert<StorageResponseJSON>();

type QueueEntryRow = {
	id: string;
	request: string;
	output: string | null;
	lastError: string | null;
	status: KeetaAnchorQueueStatus;
	created: number;
	updated: number;
	worker: number | null;
	failures: number;
};

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS queue_entries (
		id TEXT NOT NULL,
		path TEXT NOT NULL,
		request TEXT NOT NULL,
		output TEXT,
		lastError TEXT,
		status TEXT NOT NULL,
		created INTEGER NOT NULL,
		updated INTEGER NOT NULL,
		worker INTEGER,
		failures INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (id, path)
	)`,
	`CREATE TABLE IF NOT EXISTS queue_idempotent_keys (
		entry_id TEXT NOT NULL,
		idempotent_id TEXT NOT NULL,
		path TEXT NOT NULL,
		UNIQUE (idempotent_id, path),
		PRIMARY KEY (entry_id, idempotent_id, path),
		FOREIGN KEY (entry_id, path) REFERENCES queue_entries(id, path)
	)`,
	'CREATE INDEX IF NOT EXISTS idx_queue_entries_path_status_updated_id ON queue_entries(path, status, updated, id)',
	'CREATE INDEX IF NOT EXISTS idx_queue_idempotent_keys_entry ON queue_idempotent_keys(entry_id, path)',
	'CREATE TABLE IF NOT EXISTS replay_claims (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
	'CREATE INDEX IF NOT EXISTS idx_replay_claims_expires_at ON replay_claims(expires_at)'
];

class StorageOperationError extends Error {
	readonly json: StorageErrorJSON;

	constructor(json: StorageErrorJSON) {
		super(json.type);
		this.json = json;
	}
}

class StorageStore {
	readonly #storage: DurableObjectSQLStorage;
	#schemaReady = false;

	constructor(storage: DurableObjectSQLStorage) {
		this.#storage = storage;
	}

	#rows<T>(query: string, ...bindings: SQLValue[]): T[] {
		/* Callers supply T for the row shape; the storage API types rows as maps of SQL values */
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		return(this.#storage.sql.exec(query, ...bindings).toArray() as T[]);
	}

	#write(query: string, ...bindings: SQLValue[]): number {
		return(this.#storage.sql.exec(query, ...bindings).rowsWritten);
	}

	run(operation: StorageOperation): JSONSerializable {
		if (!this.#schemaReady) {
			this.#storage.transactionSync(() => {
				for (const statement of SCHEMA) {
					this.#write(statement);
				}
			});
			this.#schemaReady = true;
		}

		return(this.#storage.transactionSync(() => {
			switch (operation.operation) {
				case 'queue.add':
					return(this.#add(operation));
				case 'queue.setStatus':
					this.#setStatus(operation.path, operation.id, operation.status, operation.ancillary);
					return(null);
				case 'queue.get':
					return(this.#get(operation.path, operation.id));
				case 'queue.query':
					return(this.#query(operation));
				case 'queue.claimNext':
					return(this.#claimNext(operation.path, operation.status, operation.worker));
				case 'queue.delete':
					this.#delete(operation.path, operation.entries);
					return(null);
				case 'replay.claim':
					return(this.#claimReplay(operation.key, operation.expiresAt));
			}
		}));
	}

	#add(operation: Extract<StorageOperation, { operation: 'queue.add'; }>): string {
		const { path } = operation;
		if (operation.id !== undefined) {
			const existing = this.#rows<{ id: string; }>('SELECT id FROM queue_entries WHERE id = ? AND path = ?', operation.id, path);
			if (existing.length > 0) {
				return(operation.id);
			}
		}

		const idempotentKeys = operation.idempotentKeys ?? [];
		const found = idempotentKeys.filter((idempotentID) => {
			return(this.#rows('SELECT idempotent_id FROM queue_idempotent_keys WHERE idempotent_id = ? AND path = ?', idempotentID, path).length > 0);
		});
		if (found.length > 0) {
			throw(new StorageOperationError({ type: 'IdempotentExists', message: 'One or more idempotent entries already exist in the queue', idempotentIDs: found }));
		}

		const id = operation.id ?? crypto.randomUUID();
		const now = Date.now();
		this.#write(
			`INSERT INTO queue_entries (id, path, request, output, lastError, status, created, updated, worker, failures)
			 VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, NULL, 0)`,
			id, path, JSON.stringify(operation.request), operation.status ?? 'pending', now, now
		);

		for (const idempotentID of idempotentKeys) {
			this.#write('INSERT INTO queue_idempotent_keys (entry_id, path, idempotent_id) VALUES (?, ?, ?)', id, path, idempotentID);
		}

		return(id);
	}

	#setStatus(path: string, id: string, status: KeetaAnchorQueueStatus, ancillary: AncillaryJSON | undefined): void {
		const [existing] = this.#rows<{ status: KeetaAnchorQueueStatus; failures: number; lastError: string | null; output: string | null; }>(
			'SELECT status, failures, lastError, output FROM queue_entries WHERE id = ? AND path = ?', id, path
		);
		if (existing === undefined) {
			throw(new Error(`Request with ID ${id} not found`));
		}

		if (ancillary?.oldStatus !== undefined && existing.status !== ancillary.oldStatus) {
			throw(new StorageOperationError({ type: 'IncorrectState', id, expected: ancillary.oldStatus, actual: existing.status }));
		}

		const ancillaryData: KeetaAnchorQueueEntryAncillaryData<JSONSerializable> = {
			oldStatus: ancillary?.oldStatus,
			/* Worker IDs are branded numbers */
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			by: ancillary?.by as KeetaAnchorQueueWorkerID | undefined,
			output: ancillary?.output,
			error: ancillary?.error
		};
		const changed = ManageStatusUpdates<JSONSerializable>(ConvertStringToRequestID(id), existing, status, ancillaryData);

		let output = existing.output;
		if (changed.output !== undefined) {
			output = JSON.stringify(changed.output);
		}

		this.#write(
			'UPDATE queue_entries SET status = ?, updated = ?, worker = ?, failures = ?, lastError = ?, output = ? WHERE id = ? AND path = ?',
			status, changed.updated.getTime(), changed.worker, changed.failures ?? existing.failures,
			changed.lastError !== undefined ? changed.lastError : existing.lastError, output, id, path
		);
	}

	#decode(path: string, row: QueueEntryRow): StorageEntryJSON {
		const idempotentRows = this.#rows<{ idempotent_id: string; }>('SELECT idempotent_id FROM queue_idempotent_keys WHERE entry_id = ? AND path = ?', row.id, path);

		const entry: StorageEntryJSON = {
			id: row.id,
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
			request: JSON.parse(row.request),
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
			output: row.output !== null ? JSON.parse(row.output) : null,
			lastError: row.lastError,
			status: row.status,
			created: row.created,
			updated: row.updated,
			worker: row.worker,
			failures: row.failures
		};

		if (idempotentRows.length > 0) {
			entry.idempotentKeys = idempotentRows.map(function(idempotentRow) {
				return(idempotentRow.idempotent_id);
			});
		}

		return(entry);
	}

	#get(path: string, id: string): StorageEntryJSON | null {
		const [row] = this.#rows<QueueEntryRow>(
			'SELECT id, request, output, lastError, status, created, updated, worker, failures FROM queue_entries WHERE id = ? AND path = ?', id, path
		);
		if (row === undefined) {
			return(null);
		}

		return(this.#decode(path, row));
	}

	#query(operation: Extract<StorageOperation, { operation: 'queue.query'; }>): StorageEntryJSON[] {
		const conditions = ['path = ?'];
		const bindings: SQLValue[] = [operation.path];
		if (operation.status !== undefined) {
			conditions.push('status = ?');
			bindings.push(operation.status);
		}
		if (operation.updatedBefore !== undefined) {
			conditions.push('updated < ?');
			bindings.push(operation.updatedBefore);
		}

		let query = `SELECT id, request, output, lastError, status, created, updated, worker, failures FROM queue_entries WHERE ${conditions.join(' AND ')} ORDER BY updated, id`;
		if (operation.limit !== undefined) {
			query += ' LIMIT ?';
			bindings.push(operation.limit);
		}

		return(this.#rows<QueueEntryRow>(query, ...bindings).map((row) => {
			return(this.#decode(operation.path, row));
		}));
	}

	#claimNext(path: string, status: KeetaAnchorQueueStatus, worker: number): StorageEntryJSON | null {
		const [row] = this.#rows<QueueEntryRow>(
			`SELECT id, request, output, lastError, status, created, updated, worker, failures FROM queue_entries
			 WHERE path = ? AND status = ? ORDER BY updated, id LIMIT 1`, path, status
		);
		if (row === undefined) {
			return(null);
		}

		const entry = this.#decode(path, row);
		this.#setStatus(path, row.id, 'processing', { oldStatus: status, by: worker });

		return(entry);
	}

	#delete(path: string, entries: { id: string; status: KeetaAnchorQueueStatus; }[]): void {
		for (const entry of entries) {
			const matches = this.#rows('SELECT id FROM queue_entries WHERE id = ? AND path = ? AND status = ?', entry.id, path, entry.status);
			if (matches.length === 0) {
				continue;
			}

			this.#write('DELETE FROM queue_idempotent_keys WHERE entry_id = ? AND path = ?', entry.id, path);
			this.#write('DELETE FROM queue_entries WHERE id = ? AND path = ?', entry.id, path);
		}
	}

	#claimReplay(key: string, expiresAt: number): boolean {
		const now = Date.now();
		this.#write('DELETE FROM replay_claims WHERE expires_at <= ?', now);

		return(this.#write('INSERT INTO replay_claims (key, expires_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', key, expiresAt) > 0);
	}
}

function encodeError(error: unknown): StorageErrorJSON {
	if (error instanceof StorageOperationError) {
		return(error.json);
	}

	if (error instanceof Error) {
		return({ type: 'Error', message: error.message });
	}

	return({ type: 'Error', message: String(error) });
}

function decodeError(error: StorageErrorJSON): Error {
	switch (error.type) {
		case 'IdempotentExists':
			return(new Errors.IdempotentExistsError(error.message, new Set(error.idempotentIDs.map(function(idempotentID) {
				return(ConvertStringToRequestID(idempotentID));
			}))));
		case 'IncorrectState':
			return(new Errors.IncorrectStateAssertedError(ConvertStringToRequestID(error.id), error.expected, error.actual));
		case 'Error':
			return(new Error(error.message));
	}
}

/** Keeps queue entries and replay guard claims in SQLite; bind it with a `new_sqlite_classes` migration */
export class KeetaAnchorStorageDurableObject {
	readonly #store: StorageStore;

	constructor(state: { storage: DurableObjectSQLStorage; }, _ignore_env?: unknown) {
		this.#store = new StorageStore(state.storage);
	}

	async fetch(request: Request): Promise<Response> {
		if (request.method !== 'POST') {
			return(new Response('Method Not Allowed', { status: 405 }));
		}

		let operation: StorageOperation;
		try {
			operation = assertStorageOperation(await request.json());
		} catch {
			const invalid: StorageResponseJSON = { ok: false, error: { type: 'Error', message: 'Invalid storage operation' }};
			return(Response.json(invalid, { status: 400 }));
		}

		let response: StorageResponseJSON;
		try {
			response = { ok: true, result: this.#store.run(operation) };
		} catch (error) {
			response = { ok: false, error: encodeError(error) };
		}

		return(Response.json(response));
	}
}

/** @internal */
export async function callStorageDurableObject(namespace: DurableObjectNamespaceLike, objectName: string, operation: StorageOperation): Promise<JSONSerializable> {
	const stub = namespace.get(namespace.idFromName(objectName));
	const response = await stub.fetch('https://keeta-anchor-storage/', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(operation)
	});

	const body = assertStorageResponse(await response.json());
	if (!body.ok) {
		throw(decodeError(body.error));
	}

	return(body.result);
}

/** @internal */
export const assertStorageEntry: (input: unknown) => StorageEntryJSON = createAssert<StorageEntryJSON>();

/** @internal */
export function storageRequestID(id: string): KeetaAnchorQueueRequestID {
	return(ConvertStringToRequestID(id));
}
