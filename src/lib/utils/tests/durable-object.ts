import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { KeetaAnchorStorageDurableObject } from '../../cloudflare/durable-object.js';
import type { DurableObjectNamespaceLike, DurableObjectSQLStorage } from '../../cloudflare/durable-object.js';

type StorageRow = ReturnType<ReturnType<DurableObjectSQLStorage['sql']['exec']>['toArray']>[number];

/* A Durable Object returns numbers and ArrayBuffers where node:sqlite can return bigints and Uint8Arrays */
function storageRow(row: { [column: string]: SQLOutputValue; }): StorageRow {
	const retval: StorageRow = {};
	for (const [column, value] of Object.entries(row)) {
		if (typeof value === 'bigint') {
			retval[column] = Number(value);
		} else if (value instanceof Uint8Array) {
			retval[column] = value.slice().buffer;
		} else {
			retval[column] = value;
		}
	}

	return(retval);
}

/* The SQLite storage API of a Durable Object, over node:sqlite */
function sqlStorage(database: DatabaseSync): DurableObjectSQLStorage {
	return({
		sql: {
			exec(query, ...bindings) {
				const statement = database.prepare(query);
				const values = bindings.map(function(binding): SQLInputValue {
					return(binding instanceof ArrayBuffer ? new Uint8Array(binding) : binding);
				});

				if (statement.columns().length > 0) {
					const rows = statement.all(...values).map(storageRow);
					return({ toArray: () => rows, rowsWritten: 0 });
				}

				const result = statement.run(...values);
				return({ toArray: () => [], rowsWritten: Number(result.changes) });
			}
		},
		transactionSync(closure) {
			database.exec('BEGIN');
			try {
				const result = closure();
				database.exec('COMMIT');
				return(result);
			} catch (error) {
				database.exec('ROLLBACK');
				throw(error);
			}
		}
	});
}

export function testStorageNamespace(databasePath = ':memory:'): DurableObjectNamespaceLike & Disposable {
	const objects = new Map<string, { object: KeetaAnchorStorageDurableObject; database: DatabaseSync; }>();

	return({
		idFromName(name) {
			return(name);
		},
		get(id) {
			const name = String(id);
			let entry = objects.get(name);
			if (entry === undefined) {
				const database = new DatabaseSync(databasePath === ':memory:' ? databasePath : `${databasePath}.${name}`);
				entry = { object: new KeetaAnchorStorageDurableObject({ storage: sqlStorage(database) }), database };
				objects.set(name, entry);
			}
			const { object } = entry;

			return({
				async fetch(input, init) {
					return(await object.fetch(new Request(input, init)));
				}
			});
		},
		[Symbol.dispose]() {
			for (const { database } of objects.values()) {
				database.close();
			}
			objects.clear();
		}
	});
}
