import { test, expect, suite, beforeAll, afterAll, vi } from 'vitest';
import type { Logger } from '../log/index.ts';
import { asleep } from '../utils/asleep.js';
import { AsyncDisposableStack } from '../utils/defer.js';
import type { JSONSerializable } from '../utils/json.ts';
import { hash } from '../utils/tests/hash.js';
import { getTestingPostgresConfig } from '../utils/tests/postgres.js';
import { getTestingRedisConfig } from '../utils/tests/redis.js';

import {
	KeetaAnchorQueueRunnerJSONConfigProc,
	KeetaAnchorQueueStorageDriverMemory
} from './index.js';
import type {
	KeetaAnchorQueueStatus,
	KeetaAnchorQueueEntry,
	KeetaAnchorQueueStorageDriver,
	KeetaAnchorQueueRequestID,
	KeetaAnchorQueueFilter,
	KeetaAnchorPipeableQueueStatus
} from './index.ts';
import { Errors } from './common.js';
import { ConvertStringToRequestID } from './internal.js';

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

import KeetaAnchorQueueStorageDriverFile from './drivers/queue_file.js';
import KeetaAnchorQueueStorageDriverSQLite3 from './drivers/queue_sqlite3.js';
import KeetaAnchorQueueStorageDriverRedis from './drivers/queue_redis.js';
import KeetaAnchorQueueStorageDriverPostgres from './drivers/queue_postgres.js';
import KeetaAnchorQueueStorageDriverFirestore from './drivers/queue_firestore.js';

import { DatabaseSync } from 'node:sqlite';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import * as pg from 'pg';
import { Firestore } from '@google-cloud/firestore';

const DEBUG = false;
let logger: Logger | undefined = undefined;
if (DEBUG) {
	logger = console;
}

const TestingKey = 'bc81abf8-e43b-490b-b486-744fb49a5082';

const RunKey = crypto.randomUUID();
function generateRequestID(): KeetaAnchorQueueRequestID {
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	return(crypto.randomUUID() as unknown as KeetaAnchorQueueRequestID);
}

/*
 * Type guard to check if a queue driver is a PostgreSQL driver.
 * This allows us to access PostgreSQL-specific testing methods safely.
 */
function isPostgresDriver(driver: unknown): driver is KeetaAnchorQueueStorageDriverPostgres {
	return(driver instanceof KeetaAnchorQueueStorageDriverPostgres);
}

function getTestingFirestoreConfig(): { host: string; port: number; } | null {
	const host = process.env['ANCHOR_TESTING_FIRESTORE_HOST'];
	const portStr = process.env['ANCHOR_TESTING_FIRESTORE_PORT'];

	if (!host || !portStr) {
		return(null);
	}

	const port = Number(portStr);
	if (isNaN(port) || port <= 0 || port >= 65536) {
		return(null);
	}

	return({ host: host, port: port });
}

type DriverCreateOptions = {
	leave?: boolean;
	randomBackingName?: boolean;
	path?: string[];
};

const drivers: {
	[driverName: string]: {
		persistent: boolean;
		skip: boolean | (() => Promise<boolean>);
		create: (key: string, options?: DriverCreateOptions) => Promise<{
			queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>;
			[Symbol.asyncDispose]: () => Promise<void>;
		}>;
	}
} = {
	'Memory': {
		persistent: false,
		skip: false,
		create: async function(key: string, options?: DriverCreateOptions) {
			if (options?.leave === true) {
				throw(new Error('Memory driver does not support leave=true option'));
			}

			const queue = new KeetaAnchorQueueStorageDriverMemory({
				id: key,
				logger: logger,
				path: options?.path
			});

			return({
				queue: queue,
				[Symbol.asyncDispose]: async function() {
					return(await queue[Symbol.asyncDispose]());
				}
			});
		}
	},
	'File': {
		persistent: true,
		skip: false,
		create: async function(key: string, options = { leave: false }) {
			const filePath = path.join(os.tmpdir(), `anchor-queue-tests-${RunKey}-${key}.file.json`);

			const queue = new KeetaAnchorQueueStorageDriverFile({
				filePath: filePath,
				id: key,
				logger: logger,
				path: options?.path
			});
			return({
				queue: queue,
				[Symbol.asyncDispose]: async function() {
					await queue[Symbol.asyncDispose]();
					if (options?.leave !== true) {
						try {
							fs.unlinkSync(filePath);
						} catch {
							/* Ignore */
						}
					}
				}
			});
		}
	},
	'SQLite3': {
		persistent: true,
		skip: false,
		create: async function(key: string, options = { leave: false }) {
			const filePath = path.join(os.tmpdir(), `anchor-queue-tests-${RunKey}-${key}.sqlite3.db`);

			const queue = new KeetaAnchorQueueStorageDriverSQLite3({
				db: function() {
					return(new DatabaseSync(filePath));
				},
				id: key,
				logger: logger,
				path: options?.path
			});
			return({
				queue: queue,
				[Symbol.asyncDispose]: async function() {
					await queue[Symbol.asyncDispose]();
					if (options?.leave !== true) {
						for (const addFileSuffix of ['', '-shm', '-wal']) {
							try {
								fs.unlinkSync(`${filePath}${addFileSuffix}`);
							} catch {
								/* Ignore */
							}
						}
					}
				}
			});
		}
	},
	'Redis': {
		persistent: true,
		skip: async function() {
			return(getTestingRedisConfig() === null);
		},
		create: async function(key: string, options = { leave: false }) {
			const redisConfig = getTestingRedisConfig();
			if (!redisConfig) {
				throw(new Error('Redis configuration not available'));
			}

			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			let client = undefined as RedisClientType | undefined;

			const queue = new KeetaAnchorQueueStorageDriverRedis({
				redis: async function(): Promise<RedisClientType> {
					if (!client) {
						const clientOptions: Parameters<typeof createClient>[0] = {
							socket: {
								host: redisConfig.host,
								port: redisConfig.port
							}
						};
						if (redisConfig.password) {
							clientOptions.password = redisConfig.password;
						}
						// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
						client = createClient(clientOptions) as RedisClientType;
						await client.connect();
					}
					return(client);
				},
				id: key,
				path: [`key_${key}_${RunKey}`, ...(options?.path ?? [])],
				logger: logger
			});

			return({
				queue: queue,
				[Symbol.asyncDispose]: async function() {
					await queue[Symbol.asyncDispose]();
					if (client) {
						if (!options?.leave) {
							const keys = await client.keys(`queue:root*`);
							if (keys.length > 0) {
								await client.del(keys);
							}
						}
						await client.quit();
					}
				}
			});
		}
	},
	'PostgreSQL': {
		persistent: true,
		skip: async function() {
			return(getTestingPostgresConfig() === null);
		},
		create: async function(key: string, options = { leave: false }) {
			const postgresConfig = getTestingPostgresConfig();
			if (!postgresConfig) {
				throw(new Error('Postgres configuration not available'));
			}

			let dbNameKey = key;
			if (dbNameKey.length > 14) {
				dbNameKey = dbNameKey.slice(0, 6) + hash(dbNameKey, 8);
			}

			const dbName = `anchor_test_${dbNameKey}_${RunKey.replace(/-/g, '_')}`;
			let pool: pg.Pool | undefined;
			let adminPool: pg.Pool | undefined;

			try {
				adminPool = new pg.Pool({
					host: postgresConfig.host,
					port: postgresConfig.port,
					user: postgresConfig.user,
					password: postgresConfig.password,
					database: undefined
				});

				try {
					await adminPool.query(`CREATE DATABASE "${dbName}"`);
				} catch (error: unknown) {
					if (!(error instanceof Error && error.message.includes('already exists'))) {
						throw(error);
					}
				}

				await adminPool.end();
				adminPool = undefined;

				pool = new pg.Pool({
					host: postgresConfig.host,
					port: postgresConfig.port,
					user: postgresConfig.user,
					password: postgresConfig.password,
					database: dbName
				});

				let tablePrefix: string | undefined;
				if (options?.randomBackingName !== false) {
					const randomKey = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(16).slice(0, 16);

					tablePrefix = `test_${randomKey}`;
				}

				const queue = new KeetaAnchorQueueStorageDriverPostgres({
					id: key,
					logger: logger,
					tablePrefix: tablePrefix,
					path: options?.path,
					pool: async function(): Promise<pg.Pool> {
						if (!pool) {
							throw(new Error('Pool is not available'));
						}
						return(pool);
					}
				});

				return({
					queue: queue,
					[Symbol.asyncDispose]: async function() {
						await queue[Symbol.asyncDispose]();

						await pool?.end();
						pool = undefined;

						if (!options?.leave) {
							try {
								const cleanupPool = new pg.Pool({
									host: postgresConfig.host,
									port: postgresConfig.port,
									user: postgresConfig.user,
									password: postgresConfig.password,
									database: undefined
								});

								await cleanupPool.query(`DROP DATABASE "${dbName}"`);
								await cleanupPool.end();
							} catch {
								/* Ignore */
							}
						}
					}
				});
			} catch (error: unknown) {
				await adminPool?.end();
				adminPool = undefined;

				await pool?.end();
				pool = undefined;
				throw(error);
			}
		}
	},
	'Firestore': {
		persistent: true,
		skip: async function() {
			return(getTestingFirestoreConfig() === null);
		},
		create: async function(key: string, options = { leave: false }) {
			const firestoreConfig = getTestingFirestoreConfig();
			if (!firestoreConfig) {
				throw(new Error('Firestore configuration not available'));
			}

			let firestore: Firestore | undefined;
			const namespace = `test_${key}_${RunKey}`;

			const queue = new KeetaAnchorQueueStorageDriverFirestore({
				firestore: async function(): Promise<Firestore> {
					if (!firestore) {
						firestore = new Firestore({
							projectId: 'test-project',
							host: firestoreConfig.host,
							port: firestoreConfig.port,
							ssl: false,
							credentials: {
								client_email: 'test@example.com',
								// Hard-coded test private key for emulator only - not a security risk
								// as it's only used with the local Firestore emulator and never in production
								private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7W8jT9qqF0GNf\n-----END PRIVATE KEY-----'
							}
						});
					}
					return(firestore);
				},
				id: key,
				namespace: namespace,
				logger: logger,
				path: options?.path
			});

			return({
				queue: queue,
				[Symbol.asyncDispose]: async function() {
					await queue[Symbol.asyncDispose]();
					if (firestore && !options?.leave) {
						// Clean up only the collections created by this test instance
						// Uses the namespace pattern to isolate test data
						try {
							const collections = await firestore.listCollections();
							const prefix = `queue_entries_${namespace}_`;
							const idempotentPrefix = `queue_idempotent_keys_${namespace}_`;
							for (const collection of collections) {
								// Only delete collections that match our test namespace
								if (collection.id.startsWith(prefix) || collection.id.startsWith(idempotentPrefix)) {
									const snapshot = await collection.get();
									for (const doc of snapshot.docs) {
										await doc.ref.delete();
									}
								}
							}
						} catch {
							/* Ignore */
						}
					}

					await firestore?.terminate();
				}
			});
		}
	}
};

test('SQLite3 driver sets up its schema again after the database was busy', async function() {
	const filePath = path.join(os.tmpdir(), `anchor-queue-tests-${RunKey}-busy-schema.sqlite3.db`);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(function() {
		for (const addFileSuffix of ['', '-shm', '-wal']) {
			try {
				fs.unlinkSync(`${filePath}${addFileSuffix}`);
			} catch {
				/* Ignore */
			}
		}
	});

	/*
	 * Another connection holds the write lock on a new database file, so
	 * the driver's first schema setup fails with SQLITE_BUSY
	 */
	const lockHolder = new DatabaseSync(filePath);
	lockHolder.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; CREATE TABLE lock_holder (id INTEGER);');

	await using queue = new KeetaAnchorQueueStorageDriverSQLite3({
		db: function() {
			return(new DatabaseSync(filePath));
		},
		logger: logger
	});

	const added = queue.add({ key: 'value' });
	await asleep(500);
	lockHolder.exec('COMMIT');
	lockHolder.close();

	const id = await added;
	const entry = await queue.get(id);
	expect(entry?.request).toEqual({ key: 'value' });
}, 30_000);

test('Queue Runner Basic Tests', async function() {
	type RequestType = {
		key: string;
		newStatus: KeetaAnchorQueueStatus;
	};

	type ResponseType = string;

	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'basic-tests',
		logger: logger
	});

	const processCallCountByKey = new Map<string, number>();
	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<RequestType, ResponseType>({
		id: 'basic-tests-runner',
		queue: queue,
		logger: logger,
		processor: async function(entry) {
			const key = entry.request.key;
			if (key.startsWith('timedout_early')) {
				await asleep(500);
			}

			const callCount = processCallCountByKey.get(key) ?? 0;
			processCallCountByKey.set(key, callCount + 1);

			if (key.startsWith('throws')) {
				throw(new KeetaAnchorQueueRunnerJSONConfigProc.Errors.KeetaAnchorQueueProcessorResult('As a throw', {
					output: 'OK',
					status: entry.request.newStatus
				}));
			}

			if (key.startsWith('timedout_late')) {
				await asleep(500);
			}

			if (key.startsWith('error')) {
				throw(new Error('Processing error'));
			}

			return({ status: entry.request.newStatus, output: 'OK' });
		}
	});

	/*
	 * Set some lower timeouts and retry counts for testing
	 *
	 * These might move to supported interfaces in the future
	 */
	runner._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 100, maxRetries: 3 });

	{
		logger?.debug('basic', '> Test that jobs complete and fail as expected and that retries are handled correctly');

		/*
		 * Enqueue three jobs:
		 *   - one that will complete successfully
		 *   - one that will fail manually (i.e. the processor returns 'failed_temporarily')
		 *   - one that will fail automatically (i.e. the processor throws an error)
		 */
		const id_completed = await runner.add({ key: 'one', newStatus: 'completed' });
		const id_failed_manually = await runner.add({ key: 'two', newStatus: 'failed_temporarily' });
		const id_failed_auto = await runner.add({ key: 'error_three', newStatus: 'completed' });
		await runner.run();
		{
			const status_completed = await runner.get(id_completed);
			const status_failed_manually = await runner.get(id_failed_manually);
			const status_failed_auto = await runner.get(id_failed_auto);
			expect(status_completed?.status).toBe('completed');
			expect(status_failed_manually?.status).toBe('failed_temporarily');
			expect(status_failed_auto?.status).toBe('failed_temporarily');
			expect(status_completed?.output).toBe('OK');
			expect(status_completed?.lastError).toBe(null);
			expect(status_failed_manually?.output).toBe('OK');
			expect(status_failed_manually?.lastError).toBe(null);
			expect(status_failed_auto?.output).toBe(null);
			expect(status_failed_auto?.lastError).toBe('Error: Processing error');
			expect(processCallCountByKey.get('one')).toBe(1);
			expect(processCallCountByKey.get('two')).toBe(1);
			expect(processCallCountByKey.get('error_three')).toBe(1);
		}

		/*
		 * Verify that re-running without maintenance does not retry
		 * failed (or completed) jobs
		 */
		for (let retries = 0; retries < 10; retries++) {
			vi.advanceTimersByTime(100);
			await runner.run();
		}
		{
			const status_completed = await runner.get(id_completed);
			const status_failed_manually = await runner.get(id_failed_manually);
			const status_failed_auto = await runner.get(id_failed_auto);
			expect(status_completed?.status).toBe('completed');
			expect(status_failed_manually?.status).toBe('failed_temporarily');
			expect(status_failed_auto?.status).toBe('failed_temporarily');
			expect(processCallCountByKey.get('one')).toBe(1);
			expect(processCallCountByKey.get('two')).toBe(1);
			expect(processCallCountByKey.get('error_three')).toBe(1);
		}

		/*
		 * Test that re-running with maintenance will move the failed jobs
		 * back to pending and then they will be retried
		 */
		for (let retries = 0; retries < 30; retries++) {
			vi.advanceTimersByTime(100);
			await runner.maintain();
			await runner.run();
		}
		{
			const status_completed = await runner.get(id_completed);
			const status_failed_manually = await runner.get(id_failed_manually);
			const status_failed_auto = await runner.get(id_failed_auto);
			expect(status_completed?.status).toBe('completed');
			expect(status_failed_manually?.status).toBe('failed_permanently');
			expect(status_failed_auto?.status).toBe('failed_permanently');
			expect(processCallCountByKey.get('one')).toBe(1);
			expect(processCallCountByKey.get('two')).toBe(3);
			expect(processCallCountByKey.get('error_three')).toBe(3);
		}

		/*
		 * Test that the runner knows that there are no more jobs to run
		 */
		expect(await runner.run()).toBe(false);
	}

	{
		logger?.debug('basic', '> Test that jobs that timeout are handled correctly');

		const id_early = await runner.add({ key: 'timedout_early_one', newStatus: 'completed' });
		const id_late = await runner.add({ key: 'timedout_late_one', newStatus: 'completed' });
		vi.useRealTimers();
		await runner.run();
		vi.useFakeTimers();
		{
			const status_early = await runner.get(id_early);
			const status_late = await runner.get(id_late);
			expect(status_early?.status).toBe('aborted');
			expect(status_late?.status).toBe('aborted');
			expect(processCallCountByKey.get('timedout_early_one')).toBe(undefined);
			expect(processCallCountByKey.get('timedout_late_one')).toBe(1);
		}
	}

	{
		logger?.debug('basic', '> Test that stuck jobs are detected ');

		const id = await runner.add({ key: 'stuck', newStatus: 'completed' });

		/* Pretend the job is processing */
		await runner._Testing(TestingKey).queue().setStatus(id, 'processing', { oldStatus: 'pending' });
		vi.advanceTimersByTime(100 * 10 + 200);
		await runner.run();
		{
			const status = await runner.get(id);
			expect(status?.status).toBe('processing');
			expect(processCallCountByKey.get('stuck')).toBe(undefined);
		}

		await runner.maintain();
		{
			const status = await runner.get(id);
			expect(status?.status).toBe('stuck');
			expect(processCallCountByKey.get('stuck')).toBe(undefined);
		}
	}

	{
		logger?.debug('basic', '> Test the runner timeout works correctly');
		const before_any_jobs = await runner.run({ timeoutMs: 0 });
		expect(before_any_jobs).toBe(false);

		const id_1 = await runner.add({ key: 'timedout_late_two', newStatus: 'completed' });
		const id_2 = await runner.add({ key: 'timedout_late_two', newStatus: 'completed' });
		{
			const after_jobs_before_processing = await runner.run({ timeoutMs: 0 });
			expect(after_jobs_before_processing).toBe(true);
			const status_1 = await runner.get(id_1);
			const status_2 = await runner.get(id_2);
			expect(status_1?.status).toBe('pending');
			expect(status_2?.status).toBe('pending');
		}
		{
			vi.useRealTimers();
			const after_jobs = await runner.run({ timeoutMs: 10 });
			vi.useFakeTimers();
			expect(after_jobs).toBe(true);
			const status_1 = await runner.get(id_1);
			const status_2 = await runner.get(id_2);

			/*
			 * Since we do not know which job will be processed first, just
			 * check that one is aborted and one is still pending
			 */
			const statuses = [status_1?.status ?? '<unknown>', status_2?.status ?? '<unknown>'].sort();

			expect(statuses).toEqual(['aborted', 'pending']);
		}
	}

	{
		vi.useRealTimers();
		logger?.debug('basic', '> Test that throwing a processor result works the same as a return value');

		const id_1 = await runner.add({ key: 'throws_1', newStatus: 'completed' });
		const id_2 = await runner.add({ key: 'throws_2', newStatus: 'failed_permanently' });
		await runner.run();
		await runner.maintain();

		const status_1 = await runner.get(id_1);
		const status_2 = await runner.get(id_2);
		expect(status_1?.status).toBe('completed');
		expect(status_2?.status).toBe('failed_permanently');
		expect(status_1?.output).toBe('OK');
		expect(status_2?.output).toBe('OK');
	}
});

test('Queue Runner Aborted and Stuck Jobs Tests', async function() {
	type RequestType = {
		key: string;
		newStatus: KeetaAnchorQueueStatus;
	};

	type ResponseType = string;

	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'aborted-stuck-test',
		logger: logger
	});

	const processCallCountByKey = new Map<string, number>();
	const processAbortedCallCountByKey = new Map<string, number>();
	const processStuckCallCountByKey = new Map<string, number>();
	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<RequestType, ResponseType>({
		id: 'aborted-stuck-test-runner',
		queue: queue,
		logger: logger,
		processor: async function(entry) {
			const key = entry.request.key;
			if (key.startsWith('timedout_early')) {
				await asleep(500);
			}

			const callCount = processCallCountByKey.get(key) ?? 0;
			processCallCountByKey.set(key, callCount + 1);

			if (key.startsWith('timedout_late')) {
				await asleep(500);
			}

			if (key.startsWith('error')) {
				throw(new Error('Processing error'));
			}

			return({ status: entry.request.newStatus, output: 'OK' });
		},
		processorAborted: async function(entry) {
			const callCount = processAbortedCallCountByKey.get(entry.request.key) ?? 0;
			processAbortedCallCountByKey.set(entry.request.key, callCount + 1);

			if (entry.request.key.includes('forward')) {
				return({ status: 'completed', output: 'OK' });
			}

			if (entry.request.key.includes('backward')) {
				return({ status: 'pending', output: null });
			}
			throw(new Error('Got some other kind of aborted job'));
		},
		processorStuck: async function(entry) {
			const callCount = processStuckCallCountByKey.get(entry.request.key) ?? 0;
			processStuckCallCountByKey.set(entry.request.key, callCount + 1);

			if (entry.request.key.includes('forward')) {
				return({ status: 'completed', output: 'OK' });
			}

			if (entry.request.key.includes('backward')) {
				return({ status: 'pending', output: null });
			}
			throw(new Error('Got some other kind of stuck job'));
		}
	});

	runner._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 50, maxRetries: 3 });

	const id_aborted = await runner.add({ key: 'timedout_late_forward_aborted', newStatus: 'completed' });

	/**
	 * Test that aborted jobs are handled by the aborted processor
	 */
	{
		logger?.debug('aborted', '> Test that aborted jobs are handled by the aborted processor');

		/*
		 * Run the job, it should be aborted and then processed by the
		 * aborted processor which will complete it (since the key contains 'forward')
		 */
		{
			/*
			 * First run to pick up the job -- it will timeout and consume the
			 * entire time budget for the `run` call so it will not transition
			 * from aborted to processing to completed in the same run
			 */
			vi.useRealTimers();
			// Keep the run budget well below the 50 ms processTimeout so the aborted job is never reprocessed in the same run().
			await runner.run({ timeoutMs: 25 });
			vi.useFakeTimers();

			const status_aborted = await runner.get(id_aborted);
			expect(status_aborted?.status).toBe('aborted');

			/* The main processor was called once -- resulting a timeout, leading to the aborted status */
			expect(processCallCountByKey.get('timedout_late_forward_aborted')).toBe(1);

			/* We haven't run the queue again so the aborted processor should not have been called yet */
			expect(processAbortedCallCountByKey.get('timedout_late_forward_aborted')).toBe(undefined);
		}

		{
			/*
			 * Next, run the process again and this time it
			 * should be processed by the aborted processor
			 */
			vi.useRealTimers();
			await runner.run();
			vi.useFakeTimers();

			const status_aborted = await runner.get(id_aborted);
			expect(status_aborted?.status).toBe('completed');

			/* The main processor was already called above and not called again, so should remain 1 */
			expect(processCallCountByKey.get('timedout_late_forward_aborted')).toBe(1);

			/* The aborted processor should have been called once */
			expect(processAbortedCallCountByKey.get('timedout_late_forward_aborted')).toBe(1);
		}
	}

	/**
	 * Test that stuck jobs are handled by the stuck processor
	 */
	{
		logger?.debug('stuck', '> Test that stuck jobs are handled by the stuck processor');
		const id_stuck = await runner.add({ key: 'timedout_late_forward_stuck', newStatus: 'completed' });
		/*
		 * Move the job to the stuck status manually.  This
		 * simulates a job that was processing but the worker
		 * died without completing it.
		 */
		await runner.setStatus(id_stuck, 'stuck', { oldStatus: 'pending' });

		/*
		 * Run the job, it should be processed by the
		 * stuck processor which will complete it (since the key contains 'forward')
		 */
		{
			await runner.run();

			const status_stuck = await runner.get(id_stuck);
			expect(status_stuck?.status).toBe('completed');

			/* Since we moved the job directly to stuck, it never ran so processCallCount is undefined */
			expect(processCallCountByKey.get('timedout_late_forward_stuck')).toBe(undefined);

			/* The stuck processor should have been called once */
			expect(processStuckCallCountByKey.get('timedout_late_forward_stuck')).toBe(1);
		}
	}
});

test('Queue Runner Aborted and Stuck Jobs Helpers Tests', async function() {
	type RequestType = {
		key: string;
		newStatus: KeetaAnchorQueueStatus;
	};

	type ResponseType = string;

	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'aborted-stuck-test',
		logger: logger
	});

	const processCallCountByKey = new Map<string, number>();
	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<RequestType, ResponseType>({
		id: 'aborted-stuck-test-runner',
		queue: queue,
		logger: logger,
		processor: async function(entry) {
			const key = entry.request.key;
			if (key.startsWith('timedout_early')) {
				await asleep(5000);
			}

			const callCount = processCallCountByKey.get(key) ?? 0;
			processCallCountByKey.set(key, callCount + 1);

			if (key.startsWith('timedout_late')) {
				await asleep(5000);
			}

			if (key.startsWith('error')) {
				throw(new Error('Processing error'));
			}

			return({ status: entry.request.newStatus, output: 'OK' });
		},
		processorAborted: 'RETRY',
		processorStuck: 'RETRY'
	});

	runner._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 100, maxRetries: 3 });

	const id_aborted = await runner.add({ key: 'timedout_late_forward_aborted', newStatus: 'completed' });

	/**
	 * Test that aborted jobs are handled by the aborted processor (Retry)
	 */
	{
		logger?.debug('aborted', '> Test that aborted jobs are handled by the aborted retry processor');

		/*
		 * Run the job, it should be aborted and then processed by the
		 * aborted processor which will complete it (since the key contains 'forward')
		 */
		{
			/*
			 * First run to pick up the job -- it will timeout and consume the
			 * entire time budget for the `run` call so it will not transition
			 * from aborted to processing to completed in the same run
			 */
			vi.useRealTimers();
			await runner.run({ timeoutMs: 90 });
			vi.useFakeTimers();

			const status_aborted = await runner.get(id_aborted);
			expect(status_aborted?.status).toBe('aborted');

			/* The main processor was called once -- resulting a timeout, leading to the aborted status */
			expect(processCallCountByKey.get('timedout_late_forward_aborted')).toBe(1);
		}

		{
			/*
			 * Next, run the process again and this time it
			 * should be processed by the aborted processor
			 */
			vi.useRealTimers();
			await runner.run();
			vi.useFakeTimers();

			const status_aborted = await runner.get(id_aborted);
			expect(status_aborted?.status).toBe('failed_temporarily');

			/* The main processor was already called above and not called again, so should remain 1 */
			expect(processCallCountByKey.get('timedout_late_forward_aborted')).toBe(1);
		}
	}
});


test('Maintenance writes the runner lock only to release a stale lock', async function() {
	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'runner-lock-maintain-test',
		logger: logger
	});

	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string }, string>({
		id: 'runner-lock-maintain-test-runner',
		queue: queue,
		logger: logger,
		processor: async function() {
			return({ status: 'completed', output: null });
		}
	});

	runner._Testing(TestingKey).setParams({ batchSize: 1, processTimeout: 50, maxRetries: 3, stuckMultiplier: 2 });

	const lockID = ConvertStringToRequestID('@runner-lock:9ba756f0-7aa2-41c7-a1ea-b010dc752ae8.worker.0');
	await runner.maintain();

	const setStatus = vi.spyOn(queue, 'setStatus');
	await runner.maintain();
	expect(setStatus).not.toHaveBeenCalled();

	await queue.setStatus(lockID, 'processing', { oldStatus: '@internal' });
	setStatus.mockClear();
	await runner.maintain();
	expect(setStatus).not.toHaveBeenCalled();
	expect((await queue.get(lockID))?.status).toBe('processing');

	await asleep(150);
	await runner.maintain();
	expect(setStatus).toHaveBeenCalledTimes(1);
	expect((await queue.get(lockID))?.status).toBe('@internal');
});

test('A runner initializes again after its first storage call fails', async function() {
	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'runner-initialize-retry-test',
		logger: logger
	});

	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string }, string>({
		id: 'runner-initialize-retry-test-runner',
		queue: queue,
		logger: logger,
		processor: async function() {
			return({ status: 'completed', output: 'done' });
		}
	});

	/*
	 * The first write (the runner lock entry) fails the way an
	 * unreachable database does; later writes reach the storage
	 */
	const unreachable = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
	const add = vi.spyOn(queue, 'add').mockRejectedValueOnce(unreachable);

	/* Calls made while the first initialization is running share its failure */
	const concurrent = await Promise.allSettled([
		runner.add({ key: 'first' }),
		runner.maintain()
	]);
	expect(concurrent).toMatchObject([
		{ status: 'rejected', reason: unreachable },
		{ status: 'rejected', reason: unreachable }
	]);
	expect(add).toHaveBeenCalledTimes(1);

	const id = await runner.add({ key: 'after-recovery' });
	await runner.run();
	const entry = await runner.get(id);
	expect(entry?.status).toBe('completed');
	expect(entry?.output).toBe('done');
});

test('A processor that throws or times out keeps the stored output', async function() {
	await using queue = new KeetaAnchorQueueStorageDriverMemory({
		id: 'keep-output-test',
		logger: logger
	});

	let mode: 'save' | 'throw' | 'timeout' = 'save';
	await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string }, string>({
		id: 'keep-output-test-runner',
		queue: queue,
		logger: logger,
		processor: async function() {
			if (mode === 'throw') {
				throw(new Error('Processing error'));
			}

			if (mode === 'timeout') {
				await asleep(500);
			}

			return({ status: 'pending', output: 'saved state' });
		}
	});

	runner._Testing(TestingKey).setParams({ batchSize: 1, processTimeout: 50, maxRetries: 10, retryDelay: 0 });

	const id = await runner.add({ key: 'keep-output' });

	await runner.run();
	expect((await runner.get(id))?.output).toBe('saved state');

	mode = 'throw';
	await runner.run();
	const thrown = await runner.get(id);
	expect(thrown?.status).toBe('failed_temporarily');
	expect(thrown?.output).toBe('saved state');

	await queue.setStatus(id, 'pending', { oldStatus: 'failed_temporarily' });
	mode = 'timeout';
	await runner.run();
	const aborted = await runner.get(id);
	expect(aborted?.status).toBe('aborted');
	expect(aborted?.output).toBe('saved state');
});

for (const singleWorkerID of [true, false]) {
	let mode = 'Multiple Workers IDs';
	let name = 'multiworker';
	if (singleWorkerID) {
		mode = 'Single Worker ID';
		name = 'singleworker';
	}

	type RequestType = {
		key: string;
		newStatus: KeetaAnchorQueueStatus;
	};

	type ResponseType = string;

	test(`Queue Runner ${mode} Tests`, async function() {
		const runnerCount = 10;
		const messageCount = runnerCount * 5;

		await using cleanup = new AsyncDisposableStack();
		vi.useFakeTimers();
		cleanup.defer(function() {
			vi.useRealTimers();
		});

		await using queue = new KeetaAnchorQueueStorageDriverMemory({
			id: `${name}-test`,
			logger: logger
		});

		const processCallCountByKey = new Map<string, number>();
		let running = false;
		function runnerArgs(index: number): ConstructorParameters<typeof KeetaAnchorQueueRunnerJSONConfigProc<RequestType, ResponseType>>[0] {
			let configuredRunnerCount = runnerCount;
			let configuredWorkerID = index;
			if (singleWorkerID) {
				configuredRunnerCount = 1;
				configuredWorkerID = 0;
			}
			return({
				id: `${name}-test-runner-${index}`,
				queue: queue,
				logger: logger,
				workers: {
					count: configuredRunnerCount,
					id: configuredWorkerID
				},
				processor: async function(entry) {
					await using cleanupProcessor = new AsyncDisposableStack();
					if (singleWorkerID) {
						if (running) {
							throw(new Error('Processor is already running a job, but this runner is supposed to be sequential'));
						}
						running = true;
						cleanupProcessor.defer(function() {
							running = false;
						});
					}

					const calls = processCallCountByKey.get(entry.request.key) ?? 0;
					processCallCountByKey.set(entry.request.key, calls + 1);

					vi.advanceTimersByTime(50);

					return({ status: entry.request.newStatus, output: 'OK' });
				},
				batchSize: 3,
				processTimeout: 100,
				maxRetries: 3
			});
		};

		const runners = Array.from({ length: runnerCount }).map(function(_ignored_value, index) {
			const runner = new KeetaAnchorQueueRunnerJSONConfigProc<RequestType, ResponseType>({
				...runnerArgs(index)
			});
			cleanup.defer(async function() {
				await runner.destroy();
			});

			runner._Testing(TestingKey).setParams({ maxRunners: 1 });

			return(runner);
		});

		function getRunnerFromIndex(index: number) {
			const runner = runners[index % runners.length];
			if (!runner) {
				throw(new Error('internal error: runner is undefined'));
			}
			return(runner);
		}

		const ids = await Promise.all(Array.from({ length: messageCount }).map(async function(_ignored_key, index) {
			const runner = getRunnerFromIndex(index);
			return(await runner.add({ key: `key_${index}`, newStatus: 'completed' }));
		}));

		/**
		 * Helper function to call `runner.run` in parallel multiple times, with a specified timeout
		 */
		async function runInParallel(count: number, maxRetries: number, timeoutMs?: number): Promise<{ completed: number; failed: number; result: boolean | undefined; error: unknown; }> {
			const results = await Promise.allSettled(Array.from({ length: count }).map(async function(_ignored_key, index) {
				const runner = getRunnerFromIndex(index);

				let retval = false;
				for (let retries = 0; retries < maxRetries; retries++) {
					retval = await runner.run({ timeoutMs });
				}

				return(retval);
			}));

			let completedCount = 0;
			let failedCount = 0;
			let resultValue: boolean | undefined = undefined;
			let resultError: unknown = undefined;
			for (const result of results) {
				if (result.status === 'fulfilled') {
					completedCount++;
					resultValue = result.value;
				} else if (result.status === 'rejected') {
					failedCount++;
					resultError = result.reason;
				}
			}

			return({ completed: completedCount, failed: failedCount, result: resultValue, error: resultError });
		}

		/**
		 * Test that a sequential queue processes jobs one at a time
		 */
		{
			logger?.debug(name, '> Test that no workers run the same job concurrently');

			const maxRunAttempts = 20;

			const results = await runInParallel(maxRunAttempts, 8, 100);
			expect({ completed: results.completed, failed: results.failed }).toEqual({ completed: maxRunAttempts, failed: 0 });

			/*
			 * Ensure that every job is processed either 0 or 1 times only
			 */
			for (const [key, count] of processCallCountByKey.entries()) {
				if (count !== 1) {
					expect.fail(`Key ${key} was processed ${count} times, expected only once`);
				}
			}

			/*
			 * Ensure that the expected number of jobs were
			 * processed since this is a deterministic process
			 * because the timers are being faked.  The counts
			 * also depend on how the runners' awaits interleave,
			 * so a change to run() that adds or removes an await
			 * can move them.  With separate worker IDs the
			 * workers start on different entries, so they get
			 * through many more jobs than one shared worker ID.
			 */
			if (singleWorkerID) {
				expect(processCallCountByKey.size).toBe(8);
			} else {
				expect(processCallCountByKey.size).toBe(40);
			}

			const id0 = ids[0];
			if (id0 === undefined) {
				throw(new Error('internal error: ids[0] is undefined'));
			}

			/*
			 * Check that all runners see the same status for the
			 * first job.  A single worker processes one job at a
			 * time, so the first job completes.  Separate worker
			 * IDs process jobs side by side, and every processor
			 * advances the one shared fake clock, so the first job
			 * can run past its processTimeout and be aborted; that
			 * is a property of the fake clock, not of the queue.
			 */
			const firstRunnerEntry = await getRunnerFromIndex(0).get(id0);
			if (singleWorkerID) {
				expect(firstRunnerEntry?.status).toBe('completed');
				expect(firstRunnerEntry?.output).toBe('OK');
			} else {
				expect(['completed', 'aborted']).toContain(firstRunnerEntry?.status);
			}
			for (let runnerIndex = 1; runnerIndex < runners.length; runnerIndex++) {
				const runner = getRunnerFromIndex(runnerIndex);
				const entry = await runner.get(id0);
				expect(entry?.status).toBe(firstRunnerEntry?.status);
				expect(entry?.output).toEqual(firstRunnerEntry?.output);
			}
		}
	});
}

test('Pipeline Basic Tests', async function() {
	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	function createStage<INPUT extends JSONSerializable, OUTPUT extends JSONSerializable>(name: string, processor: (entry: KeetaAnchorQueueEntry<INPUT, OUTPUT>) => Promise<{ status: KeetaAnchorPipeableQueueStatus; output: OUTPUT; }>) {
		return(new KeetaAnchorQueueRunnerJSONConfigProc<INPUT, OUTPUT>({
			id: `${name}_runner`,
			processor: processor,
			queue: new KeetaAnchorQueueStorageDriverMemory({
				id: `${name}_queue`,
				logger: logger
			}),
			logger: logger
		}));
	}

	/*
	 * Define some stages, we will later create a pipeline
	 *
	 * Each stage is a queue that has a processor function that
	 * is faulty on purpose to simulate processing errors.
	 *
	 * Each request creates an entry that is processed by the
	 * processor for that runner and the output is stored
	 * in the entry output.
	 */
	const stage1 = createStage<string, number>('stage1', async function(entry) {
		if (Math.random() < 0.5) {
			throw(new Error('Simulated random processing error'));
		}
		return({ status: 'completed', output: entry.request.length });
	});
	const stage2 = createStage<number, boolean>('stage2', async function(entry) {
		if (Math.random() < 0.9) {
			throw(new Error('Simulated random processing error'));
		}
		return({ status: 'completed', output: entry.request % 2 === 0 });
	});
	const stage3 = createStage<boolean, string>('stage3', async function(entry) {
		if (Math.random() < 0.01) {
			throw(new Error('Simulated random processing error'));
		}
		return({ status: 'completed', output: entry.request ? 'even' : 'odd' });
	});
	const stage4 = createStage<string[], string>('stage4', async function(entry) {
		if (Math.random() < 0.05) {
			throw(new Error('Simulated random processing error'));
		}
		return({ status: 'completed', output: `Results: ${entry.request.sort().join(', ')}` });
	});

	/*
	 * Helper function to run the queues until they are no longer
	 * runnable after advancing time forward to deal with failure
	 * retries
	 */
	async function runAndMaintainQueues() {
		let sequentialFalseCount = 0;
		for (let retry = 0; retry < 10000; retry++) {
			await stage1.run();
			await stage1.maintain();
			const runResult = await stage1.runnable();

			/* Advance time by 10x the process timeout to simulate time passing */
			vi.advanceTimersByTime(300_000 * 10);

			if (!runResult) {
				sequentialFalseCount++;
			} else {
				sequentialFalseCount = 0;
			}

			if (sequentialFalseCount >= 5) {
				/* Assume the pipeline is done if we have multiple empty runs */
				break;
			}
		}
	}

	/*
	 * Set the retry parameters to be more aggressive for testing
	 */
	stage1._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 300_000, maxRetries: 10_000 });
	stage2._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 300_000, maxRetries: 10_000 });
	stage3._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 300_000, maxRetries: 10_000 });
	stage4._Testing(TestingKey).setParams({ batchSize: 100, processTimeout: 300_000, maxRetries: 10_000 });

	/*
	 * Create a pipeline: stage1 -> stage2 -> stage3 -> stage4 (batched, 2 min/2 max)
	 */
	stage1.pipe(stage2).pipe(stage3).pipeBatch(stage4, 2, 2);
	const id1 = await stage1.add('hello');
	const id2 = await stage1.add('a');
	const id3 = await stage1.add('abc');
	const id4 = await stage1.add('def');
	const id5 = await stage1.add('blah');

	/*
	 * Run the queues until they are no longer runnable, simulating
	 * time passing to allow for failed entries to be set back to
	 * pending and become runnable again
	 */
	await runAndMaintainQueues();

	/*
	 * Ensure that the initial stages have the expected number of
	 * moved/completed entries
	 */
	expect(await stage1.query({ status: 'completed' })).toHaveLength(0);
	expect(await stage1.query({ status: 'moved' })).toHaveLength(5);
	expect(await stage2.query({ status: 'completed' })).toHaveLength(0);
	expect(await stage2.query({ status: 'moved' })).toHaveLength(5);
	expect(await stage3.query({ status: 'completed' })).toHaveLength(1);
	expect(await stage3.query({ status: 'moved' })).toHaveLength(4);
	expect(await stage4.query({ status: 'completed' })).toHaveLength(2);
	expect(await stage4.query({ status: 'moved' })).toHaveLength(0);

	/*
	 * Make sure the final entries comprise 4 of the original 5 entries,
	 * and store the left over one
	 */
	let finalLeftoverID: typeof id1 | undefined;
	const seenFinalIDs = new Set<typeof id1>();
	{
		/*
		 * Get the entries for the final stage
		 */
		const finalEntries = await stage4.query({ status: 'completed' });
		expect(finalEntries).toHaveLength(2);

		/*
		 * Add the final entry IDs to a set for later checking
		 */
		for (const entry of finalEntries) {
			seenFinalIDs.add(entry.id);
		}

		/*
		 * Extract the idempotent IDs from the final entries and ensure that
		 * they cover 4 of the original 5 IDs
		 */
		const finalEntryIDs = finalEntries.map(function(entry) {
			return([...(entry.idempotentKeys ?? [])]);
		}).flat();
		expect(finalEntryIDs).toHaveLength(4);
		const idsAfterRemovingDuplicates = new Set([id1, id2, id3, id4, id5]);
		for (const id of finalEntryIDs) {
			expect(idsAfterRemovingDuplicates.has(id)).toBe(true);
			idsAfterRemovingDuplicates.delete(id);
		}

		/*
		 * There should be only one ID left over, store it for later
		 */
		expect(idsAfterRemovingDuplicates.size).toBe(1);
		finalLeftoverID = idsAfterRemovingDuplicates.values().next().value;
	}
	if (!finalLeftoverID) {
		throw(new Error('internal error: No final leftover ID'));
	}

	/*
	 * Now add another entry and run it through the pipeline
	 */
	const id6 = await stage1.add('');
	await runAndMaintainQueues();

	{
		const finalEntries = (await stage4.query({ status: 'completed' })).filter(function(entry) {
			return(!seenFinalIDs.has(entry.id));
		});
		expect(finalEntries).toHaveLength(1);
		const finalEntryIDs = finalEntries.map(function(entry) {
			return([...(entry.idempotentKeys ?? [])]);
		}).flat();
		expect(finalEntryIDs).toHaveLength(2);
		expect(finalEntryIDs).toContain(finalLeftoverID);
		expect(finalEntryIDs).toContain(id6);
	}

	/*
	 * Validate that failed jobs can be piped to another stage as well
	 */
	await using failedStage1 = createStage<string, string>('failed_stage1', async function(entry) {
		return({ status: 'failed_permanently', output: `failed:${entry.request}` });
	});
	await using failedStage2 = createStage<string, string>('failed_stage2', async function(entry) {
		return({ status: 'completed', output: `handled:${entry.request}` });
	});

	failedStage1._Testing(TestingKey).setParams({ batchSize: 10, processTimeout: 100, maxRetries: 0 });
	failedStage2._Testing(TestingKey).setParams({ batchSize: 10, processTimeout: 100, maxRetries: 0 });

	failedStage1.pipeFailed(failedStage2);

	const failedId = await failedStage1.add('job-fail');

	await failedStage1.run();

	const failedEntry = await failedStage1.get(failedId);
	if (!failedEntry) {
		throw(new Error('internal error: failed entry not found'));
	}
	expect(failedEntry.status).toBe('failed_permanently');
	expect(failedEntry.output).toBe('failed:job-fail');

	await failedStage1.maintain();

	const movedFailedEntry = await failedStage1.get(failedId);
	if (!movedFailedEntry) {
		throw(new Error('internal error: failed entry missing after maintain'));
	}
	expect(movedFailedEntry.status).toBe('moved');

	const pendingFailedEntry = await failedStage2.get(failedId);
	if (!pendingFailedEntry) {
		throw(new Error('internal error: failed pipe entry not found in next stage'));
	}
	expect(pendingFailedEntry.status).toBe('pending');
	expect(pendingFailedEntry.request).toBe('job-fail');

	await failedStage2.run();

	const completedFailedEntry = await failedStage2.get(failedId);
	if (!completedFailedEntry) {
		throw(new Error('internal error: completed pipe entry not found in next stage'));
	}
	expect(completedFailedEntry.status).toBe('completed');
	expect(completedFailedEntry.output).toBe('handled:job-fail');
});

test('completed retention cleanup is skipped for piped queues', async function() {
	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	function createStage<INPUT extends JSONSerializable, OUTPUT extends JSONSerializable>(
		queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>,
		processor: (entry: KeetaAnchorQueueEntry<INPUT, OUTPUT>) => Promise<{ status: KeetaAnchorQueueStatus; output: OUTPUT; }>
	) {
		return(new KeetaAnchorQueueRunnerJSONConfigProc<INPUT, OUTPUT>({
			queue: queue,
			processor: processor
		}));
	}

	const queue = new KeetaAnchorQueueStorageDriverMemory({ id: 'retention-pipe-test' });

	const source = createStage<{ key: string; }, string>(queue, async function() {
		return({ status: 'completed', output: 'ok' });
	});
	const target = createStage<string, string>(await queue.partition('stage2'), async function() {
		return({ status: 'completed', output: 'ok' });
	});

	source.pipe(target);

	const id = await source.add({ key: 'piped' });
	await source.run();

	vi.advanceTimersByTime(31 * 86_400_000);
	await source.maintain();

	expect(await source.get(id)).not.toBeNull();
});

test('completed retention cleanup preserves pipelined jobs in all stages', async function() {
	await using cleanup = new AsyncDisposableStack();
	vi.useFakeTimers();
	cleanup.defer(function() {
		vi.useRealTimers();
	});

	function createStage<INPUT extends JSONSerializable, OUTPUT extends JSONSerializable>(
		queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>,
		processor: (entry: KeetaAnchorQueueEntry<INPUT, OUTPUT>) => Promise<{ status: KeetaAnchorQueueStatus; output: OUTPUT; }>
	) {
		return(new KeetaAnchorQueueRunnerJSONConfigProc<INPUT, OUTPUT>({
			queue: queue,
			processor: processor
		}));
	}

	const queue = new KeetaAnchorQueueStorageDriverMemory({ id: 'pipeline-retention-test' });
	const stage2Queue = await queue.partition('stage2');
	const stage3Queue = await queue.partition('stage3');

	await using stage1 = createStage<{ key: string; }, string>(queue, async function() {
		return({ status: 'completed', output: 'stage1' });
	});
	await using stage2 = createStage<string, string>(stage2Queue, async function() {
		return({ status: 'completed', output: 'stage2' });
	});
	await using stage3 = createStage<string, string>(stage3Queue, async function() {
		return({ status: 'completed', output: 'stage3' });
	});

	stage1.pipe(stage2).pipe(stage3);

	const id = await stage1.add({ key: 'piped' });
	await stage1.run();
	await stage1.maintain();
	await stage2.run();
	await stage1.maintain();
	await stage3.run();
	await stage1.maintain();

	expect((await queue.get(id))?.status).toBe('moved');
	expect((await stage2Queue.get(id))?.status).toBe('moved');
	expect((await stage3Queue.get(id))?.status).toBe('completed');

	vi.advanceTimersByTime(31 * 86_400_000);

	await stage3.maintain();

	expect(await stage3Queue.get(id)).not.toBeNull();
	expect((await stage3Queue.get(id))?.status).toBe('completed');
	expect(await stage2Queue.get(id)).not.toBeNull();
	expect((await stage2Queue.get(id))?.status).toBe('moved');
	expect(await queue.get(id)).not.toBeNull();
	expect((await queue.get(id))?.status).toBe('moved');

	await stage1.maintain();

	expect(await stage3Queue.get(id)).not.toBeNull();
	expect(await stage2Queue.get(id)).not.toBeNull();
	expect(await queue.get(id)).not.toBeNull();
});

test('Errors', async function() {
	const id1 = generateRequestID();
	const id2 = generateRequestID();
	{
		const error = new Errors.IdempotentExistsError('Test idempotent exists error', new Set([id1, id2]));
		expect(error.message).toBe('Test idempotent exists error');
		expect(error.idempotentIDsFound).toEqual(new Set([id1, id2]));
		expect(error.retryable).toBe(false);
		expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
		expect(Errors.IncorrectStateAssertedError.isInstance(error)).toBe(false);
	}

	{
		const error = new Errors.IncorrectStateAssertedError(id1, 'pending', 'processing', 'Test incorrect state asserted error');
		expect(error.message).toBe('Test incorrect state asserted error');
		expect(error.retryable).toBe(true);
		expect(Errors.IncorrectStateAssertedError.isInstance(error)).toBe(true);
		expect(Errors.IdempotentExistsError.isInstance(error)).toBe(false);
	}

});

/**
 * Wait long enough on the real clock that the next write gets a later
 * "updated" time than the last one
 */
async function nextUpdatedTime(): Promise<void> {
	await asleep(5);
}

async function queryIDs(queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>, filter: KeetaAnchorQueueFilter): Promise<KeetaAnchorQueueRequestID[]> {
	const entries = await queue.query(filter);
	return(entries.map(function(entry) {
		return(entry.id);
	}));
}

/**
 * Whether a request handed to a pipe target is one the target rejects:
 * a "poison" entry, or a batch that contains one
 */
function isPoisonRequest(request: string | string[]): boolean {
	if (Array.isArray(request)) {
		return(request.some(isPoisonRequest));
	}
	return(request.startsWith('poison'));
}

/**
 * A pipe target that rejects poison requests, standing in for a next
 * stage that cannot accept some entries.  A single-item pipe hands it
 * a string; a batch pipe hands it an array, which is rejected when it
 * contains a poison request.
 */
class RejectingPipeTargetRunner<Request extends string | string[]> extends KeetaAnchorQueueRunnerJSONConfigProc<Request, string> {
	override async add(request: Request, info?: Parameters<KeetaAnchorQueueRunnerJSONConfigProc<Request, string>['add']>[1]): Promise<KeetaAnchorQueueRequestID> {
		if (isPoisonRequest(request)) {
			throw(new Error('Simulated pipe target rejection'));
		}
		return(await super.add(request, info));
	}
}

type RejectingPipeKind = 'single' | 'batch';

/**
 * Create a source stage piped into a rejecting target, each on its own
 * partition of the given queue.  The batch pipe uses batches of one so
 * each entry is accepted or skipped (via the runner's skip list) on its
 * own.
 */
async function createRejectingPipe(queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>, name: string, kind: RejectingPipeKind): Promise<{
	source: KeetaAnchorQueueRunnerJSONConfigProc<string, string>;
	pipeMoveFetchLimit: number;
	targetRequests: () => Promise<JSONSerializable[]>;
	[Symbol.asyncDispose]: () => Promise<void>;
}> {
	const source = new KeetaAnchorQueueRunnerJSONConfigProc<string, string>({
		id: `${name}-${kind}-source`,
		queue: await queue.partition('source'),
		logger: logger,
		processor: async function(entry) {
			return({ status: 'completed', output: entry.request });
		}
	});

	/*
	 * Read the page size from the runner so the tests stay in step
	 * with it, and let one run() complete more than a whole page
	 */
	const pipeMoveFetchLimit = source._Testing(TestingKey).pipeMoveFetchLimit;
	source._Testing(TestingKey).setParams({ batchSize: pipeMoveFetchLimit * 2 });

	const targetConfig = {
		id: `${name}-${kind}-target`,
		queue: await queue.partition('target'),
		logger: logger,
		processor: async function() {
			return({ status: 'completed' as const, output: 'ok' });
		}
	};

	const targets = {
		single: function() {
			const target = new RejectingPipeTargetRunner<string>(targetConfig);
			source.pipe(target);
			return(target);
		},
		batch: function() {
			const target = new RejectingPipeTargetRunner<string[]>(targetConfig);
			source.pipeBatch(target, 1, 1);
			return(target);
		}
	} satisfies { [key in RejectingPipeKind]: () => KeetaAnchorQueueRunnerJSONConfigProc<string, string> | KeetaAnchorQueueRunnerJSONConfigProc<string[], string>; };
	const target = targets[kind]();

	return({
		source: source,
		pipeMoveFetchLimit: pipeMoveFetchLimit,
		targetRequests: async function() {
			/*
			 * The target never runs, so everything piped into it is
			 * still pending (this also leaves out its runner lock entry)
			 */
			const entries = await target.query({ status: 'pending' });
			return(entries.map(function(entry) {
				return(entry.request);
			}));
		},
		[Symbol.asyncDispose]: async function() {
			await source.destroy();
			await target.destroy();
		}
	});
}

/**
 * How the good entry's request appears in each kind of pipe target
 */
const GoodRequestInTarget: { [key in RejectingPipeKind]: JSONSerializable } = {
	single: 'good',
	batch: ['good']
};

suite('Driver Tests', async function() {
	for (const driver in drivers) {
		const driverConfig = drivers[driver];
		if (driverConfig === undefined) {
			throw(new Error(`internal error: Missing driver config for driver '${driver}'`));
		}

		let shouldSkip = false;
		if (driverConfig.skip !== undefined) {
			if (typeof driverConfig.skip === 'function') {
				shouldSkip = await driverConfig.skip();
			} else {
				shouldSkip = driverConfig.skip;
			}
		}

		let suiteRunner: typeof suite | typeof suite.skip = suite;
		let testRunner: typeof test | typeof test.skip = test;
		if (shouldSkip) {
			suiteRunner = suite.skip;
			testRunner = test.skip;
		}

		suiteRunner(driver, function(): void {
			suite(`Basic Tests`, async function(): Promise<void> {
				let queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>;
				let driverInstance: Awaited<ReturnType<typeof driverConfig.create>>;
				beforeAll(async function() {
					driverInstance = await driverConfig.create('basic_test');
					queue = driverInstance.queue;
				});

				afterAll(async function() {
					await driverInstance[Symbol.asyncDispose]();
				});

				/* Test that we can add and get an entry */
				testRunner('Add and Get Entry', async function() {
					for (const createWithStatus of [undefined, 'pending', 'processing'] as const) {
						const id = await queue.add({ key: 'test1' }, { status: createWithStatus });
						expect(id).toBeDefined();
						const entry = await queue.get(id);
						expect(entry).toBeDefined();
						expect(entry?.id).toBe(id);
						expect(entry?.request).toEqual({ key: 'test1' });
						expect(entry?.status).toBe(createWithStatus ?? 'pending');
						expect(entry?.output).toBeNull();
						expect(entry?.lastError).toBeNull();
						expect(entry?.failures).toBe(0);
						expect(entry?.worker).toBeNull();
						expect(entry?.created).toBeInstanceOf(Date);
						expect(entry?.updated).toBeInstanceOf(Date);
					}

					/*
					 * Test getting a non-existent entry
					 */
					{
						const entry = await queue.get(generateRequestID());
						expect(entry).toBeNull();
					}
				});

				/* Test that we can set status of an entry */
				testRunner('Set Status', async function() {
					const id = await queue.add({ key: 'test2' });
					await queue.setStatus(id, 'processing');
					const entry = await queue.get(id);
					expect(entry?.status).toBe('processing');

					await queue.setStatus(id, 'completed', { output: 'result' });
					const updatedEntry = await queue.get(id);
					expect(updatedEntry?.status).toBe('completed');
					expect(updatedEntry?.output).toBe('result');

					await queue.setStatus(id, 'failed_temporarily', { output: 'result_failed' });
					const failedEntry = await queue.get(id);
					expect(failedEntry?.status).toBe('failed_temporarily');
					expect(failedEntry?.output).toBe('result_failed');
					expect(failedEntry?.failures).toBe(1);
				});

				/* Test that we can set status of an entry and that locking works (i.e. oldStatus must match) */
				testRunner('Set Status with oldStatus', async function() {
					await using queueLocal = await queue.partition('set-status-with-oldstatus');

					/*
					 * Add a Time-of-Check to Time-of-Use delay to simulate
					 * a network delay that would cause some clients to be
					 * able to compete to add the same ID
					 */
					queueLocal._Testing?.(TestingKey).setToctouDelay?.(300);

					const id = await queueLocal.add({ key: 'test3' });
					await queueLocal.setStatus(id, 'processing', { oldStatus: 'pending' });
					const entry = await queueLocal.get(id);
					expect(entry?.status).toBe('processing');

					await expect(async function() {
						return(await queueLocal.setStatus(id, 'completed', { oldStatus: 'pending' }));
					}).rejects.toThrow(Errors.IncorrectStateAssertedError);

					await queueLocal.setStatus(id, 'completed', { oldStatus: 'processing' });
					const completedEntry = await queueLocal.get(id);
					expect(completedEntry?.status).toBe('completed');
				}, 300_000);

				/* Test that we can add and get an entry with a specific status */
				testRunner('Add Entry with Initial Status', async function() {
					const id = await queue.add({ key: 'with_status' }, { status: 'moved' });
					const entry = await queue.get(id);
					expect(entry?.status).toBe('moved');

					await queue.setStatus(id, 'completed', { output: 'result' });
					const updatedEntry = await queue.get(id);
					expect(updatedEntry?.status).toBe('completed');
					expect(updatedEntry?.output).toBe('result');
				});

				/* Test that we can add an entry with an ID that already exists and it does nothing (idempotent add) */
				testRunner('Idempotent Add', async function() {
					const customID = generateRequestID();
					const id1 = await queue.add({ key: 'first' }, { id: customID });
					expect(id1).toBe(customID);

					const id2 = await queue.add({ key: 'second' }, { id: customID });
					expect(id2).toBe(customID);

					const entry = await queue.get(customID);
					expect(entry?.request).toEqual({ key: 'first' });

					/*
					 * Test adding the same ID concurrently
					 */
					{
						await using queueLocal = await queue.partition('idempotent-add-concurrently');

						/*
						 * Add a Time-of-Check to Time-of-Use delay to simulate
						 * a network delay that would cause some clients to be
						 * able to compete to add the same ID
						 */
						queueLocal._Testing?.(TestingKey).setToctouDelay?.(300);

						const allIds = await Promise.all(Array.from({ length: 20 }).map(async function(_ignored_value, index) {
							return(await queueLocal.add({ key: `test${index + 1}` }, { id: 'custom_id_123' }));
						}));

						for (const id of allIds) {
							expect(id).toBe('custom_id_123');
						}
						const id1 = allIds[0];
						if (id1 === undefined) {
							throw(new Error('internal error: id1 is undefined'));
						}
						const entry = await queueLocal.get(id1);

						expect(entry).toBeDefined();
						// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
						expect(entry?.request).toEqual({ key: expect.stringMatching(/^test/) });

						const id1_again = await queueLocal.add({ key: 'test1' }, { id: 'custom_id_123' });
						expect(id1_again).toBe('custom_id_123');
						const entry_again = await queueLocal.get(id1_again);
						expect(entry_again).toBeDefined();
					}
				});

				/* Test that we can add an entry with idempotent ID and it fails if the idempotent key exists with the appropriate error */
				testRunner('Add with Idempotent Keys', async function() {
					const parentID1 = generateRequestID();
					const parentID2 = generateRequestID();
					const parentID3 = generateRequestID();
					await queue.add({ key: 'parent1' }, { id: parentID1 });
					await queue.add({ key: 'parent2' }, { id: parentID2 });
					await queue.add({ key: 'parent3' }, { id: parentID3 });

					// Add first child with one parent - should succeed
					const childID1 = generateRequestID();
					await queue.add({ key: 'child1' }, { id: childID1, idempotentKeys: new Set([parentID1]) });

					// Try to add second child with same parent - should fail with parentID1 in idempotentIDsFound
					const childID2 = generateRequestID();
					try {
						await queue.add({ key: 'child2' }, { id: childID2, idempotentKeys: new Set([parentID1]) });
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}

						expect(error.idempotentIDsFound).toBeDefined();
						expect(error.idempotentIDsFound?.size).toBe(1);
						expect(error.idempotentIDsFound?.has(parentID1)).toBe(true);
					}

					// Add third child with multiple idempotent keys where none conflict - should succeed
					const childID3 = generateRequestID();
					await queue.add({ key: 'child3' }, { id: childID3, idempotentKeys: new Set([parentID2, parentID3]) });

					// Try to add fourth child where one idempotent ID conflicts - should fail with only conflicting idempotent ID in idempotentIDsFound
					const childID4 = generateRequestID();
					const parentID4 = generateRequestID();
					await queue.add({ key: 'parent4' }, { id: parentID4 });
					try {
						await queue.add({ key: 'child4' }, { id: childID4, idempotentKeys: new Set([parentID2, parentID4]) });
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}

						expect(error.idempotentIDsFound).toBeDefined();
						expect(error.idempotentIDsFound?.size).toBe(1);
						expect(error.idempotentIDsFound?.has(parentID2)).toBe(true);
						expect(error.idempotentIDsFound?.has(parentID4)).toBe(false);
					}

					// Try to add fifth child where multiple idempotent keys conflict - should fail with all conflicting idempotent IDs in idempotentIDsFound
					const childID5 = generateRequestID();
					try {
						await queue.add({ key: 'child5' }, { id: childID5, idempotentKeys: new Set([parentID1, parentID2, parentID3]) });
						expect.fail('Should have thrown an error');
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (Errors.IdempotentExistsError.isInstance(error)) {
							expect(error.idempotentIDsFound).toBeDefined();
							expect(error.idempotentIDsFound?.size).toBe(3);
							expect(error.idempotentIDsFound?.has(parentID1)).toBe(true);
							expect(error.idempotentIDsFound?.has(parentID2)).toBe(true);
							expect(error.idempotentIDsFound?.has(parentID3)).toBe(true);
						}
					}
				});

				/* Test that we can query entries in various ways */
				testRunner('Query Entries', async function() {
					await using queueInfo = await driverConfig.create('query-entries');
					const localQueue = queueInfo.queue;

					const id1 = await localQueue.add({ key: 'query1' });
					const id2 = await localQueue.add({ key: 'query2' });
					const id3 = await localQueue.add({ key: 'query3' });
					const id4 = await localQueue.add({ key: 'query4' });

					await localQueue.setStatus(id2, 'completed', { output: 'done' });
					await localQueue.setStatus(id3, 'failed_temporarily');
					await localQueue.setStatus(id4, 'processing');

					for (const withLimit of [undefined, 10]) {
						const addQueryArgs: Parameters<typeof localQueue.query>[0] = {};
						if (withLimit !== undefined) {
							addQueryArgs.limit = withLimit;
						}

						const allEntries = await localQueue.query({ ...addQueryArgs });
						expect(allEntries.length).toEqual(4);

						const pendingEntries = await localQueue.query({ status: 'pending', ...addQueryArgs });
						expect(pendingEntries.length).toBe(1);
						expect(pendingEntries[0]?.id).toBe(id1);

						const completedEntries = await localQueue.query({ status: 'completed', ...addQueryArgs });
						expect(completedEntries.length).toBe(1);
						expect(completedEntries[0]?.id).toBe(id2);

						const failedEntries = await localQueue.query({ status: 'failed_temporarily', ...addQueryArgs });
						expect(failedEntries.length).toBe(1);
						expect(failedEntries[0]?.id).toBe(id3);

						const processingEntries = await localQueue.query({ status: 'processing', ...addQueryArgs });
						expect(processingEntries.length).toBe(1);
						expect(processingEntries[0]?.id).toBe(id4);
					}

					const limitedEntries = await localQueue.query({ limit: 2 });
					expect(limitedEntries.length).toBe(2);

					const futureDate = new Date(Date.now() + 100000);
					const updatedBeforeEntries = await localQueue.query({ updatedBefore: futureDate });
					expect(updatedBeforeEntries.length).toBe(4);

					const pastDate = new Date(Date.now() - 100000);
					const noEntriesBeforePast = await localQueue.query({ updatedBefore: pastDate });
					expect(noEntriesBeforePast.length).toBe(0);
				});

				/*
				 * Every driver must return entries oldest-updated first, so
				 * that a status change (which bumps "updated") moves an
				 * entry to the back of the line
				 */
				testRunner('Query Order Is Oldest Updated First', async function() {
					await using queueInfo = await driverConfig.create('query-order');
					const localQueue = queueInfo.queue;

					const firstID = await localQueue.add({ key: 'order0' });
					await nextUpdatedTime();
					const secondID = await localQueue.add({ key: 'order1' });
					await nextUpdatedTime();
					const thirdID = await localQueue.add({ key: 'order2' });
					await nextUpdatedTime();

					expect(await queryIDs(localQueue, { status: 'pending' })).toEqual([firstID, secondID, thirdID]);
					expect(await queryIDs(localQueue, { status: 'pending', limit: 1 })).toEqual([firstID]);
					expect(await queryIDs(localQueue, { status: 'pending', limit: 2 })).toEqual([firstID, secondID]);

					/*
					 * Touching the first entry moves it to the back
					 */
					await localQueue.setStatus(firstID, 'pending', { oldStatus: 'pending' });

					expect(await queryIDs(localQueue, { status: 'pending' })).toEqual([secondID, thirdID, firstID]);
					expect(await queryIDs(localQueue, { status: 'pending', limit: 1 })).toEqual([secondID]);
					expect(await queryIDs(localQueue, { limit: 3 })).toEqual([secondID, thirdID, firstID]);

					/*
					 * "updatedBefore" is exclusive: an entry updated exactly
					 * at the cutoff is left out
					 */
					const thirdEntry = await localQueue.get(thirdID);
					expect(thirdEntry).not.toBeNull();
					const thirdUpdated = thirdEntry?.updated ?? new Date(0);
					expect(await queryIDs(localQueue, { status: 'pending', updatedBefore: thirdUpdated })).toEqual([secondID]);
					expect(await queryIDs(localQueue, { status: 'pending', limit: 1, updatedBefore: new Date(thirdUpdated.getTime() + 1) })).toEqual([secondID]);
				});

				for (const pipeKind of ['single', 'batch'] as const) {
					/*
					 * A pipe target that keeps rejecting the oldest completed
					 * entries must not stop newer entries from moving
					 */
					testRunner(`Pipe Failures Do Not Block Newer Entries (${pipeKind} pipe)`, async function() {
						await using queueInfo = await driverConfig.create(`pipe-failures-no-block-${pipeKind}`);
						await using stages = await createRejectingPipe(queueInfo.queue, 'pipe-failures', pipeKind);

						/*
						 * Fill a whole maintenance page with rejected entries,
						 * then add one good entry behind them
						 */
						for (let index = 0; index < stages.pipeMoveFetchLimit; index++) {
							await stages.source.add(`poison${index}`);
						}
						await stages.source.run();
						await nextUpdatedTime();

						const goodID = await stages.source.add('good');
						await stages.source.run();
						await nextUpdatedTime();

						for (let pass = 0; pass < 2; pass++) {
							await stages.source.maintain();
							await nextUpdatedTime();
						}

						const goodEntry = await stages.source.get(goodID);
						expect(goodEntry?.status).toBe('moved');
						expect(await stages.targetRequests()).toEqual([GoodRequestInTarget[pipeKind]]);

						const stillCompleted = await stages.source.query({ status: 'completed' });
						expect(stillCompleted).toHaveLength(stages.pipeMoveFetchLimit);
					}, 120_000);

					/*
					 * When the maintenance pass saw every waiting entry there
					 * is nothing behind the rejected ones, so they are left as
					 * they are rather than written on every pass
					 */
					testRunner(`Pipe Failures Below A Full Page Are Not Rewritten (${pipeKind} pipe)`, async function() {
						await using queueInfo = await driverConfig.create(`pipe-failures-partial-page-${pipeKind}`);
						await using stages = await createRejectingPipe(queueInfo.queue, 'pipe-partial', pipeKind);

						const poisonID = await stages.source.add('poison-only');
						await stages.source.run();
						await nextUpdatedTime();

						const before = await stages.source.get(poisonID);
						await stages.source.maintain();
						await nextUpdatedTime();
						const after = await stages.source.get(poisonID);

						expect(after?.status).toBe('completed');
						expect(after?.updated).toEqual(before?.updated);
						expect(after?.worker).toEqual(before?.worker);
						expect(await stages.targetRequests()).toEqual([]);
					});
				}

				/*
				 * With several workers sharing a queue, the oldest-first
				 * order must not make them all race for the same entry:
				 * every running worker should fill its whole batch.  When
				 * a worker ID is not running, the others must still reach
				 * the oldest entry.
				 */
				for (const runningWorkerIDs of [[0, 1, 2], [1, 2]]) {
					testRunner(`Concurrent Workers Each Process A Full Batch (worker IDs ${runningWorkerIDs.join(', ')} of 3)`, async function() {
						await using queueInfo = await driverConfig.create(`concurrent-workers-full-batch-${runningWorkerIDs.join('-')}`);
						const workerCount = 3;
						/*
						 * A worker tries a different slot on each attempt,
						 * so a batch of workerCount attempts reaches the
						 * oldest entry whatever order the workers run in
						 */
						const batchSize = workerCount;

						const processedKeys: string[] = [];
						const runners = runningWorkerIDs.map(function(workerID) {
							return(new KeetaAnchorQueueRunnerJSONConfigProc<string, string>({
								id: `concurrent-workers-${workerID}`,
								queue: queueInfo.queue,
								logger: logger,
								workers: { count: workerCount, id: workerID },
								batchSize: batchSize,
								processor: async function(entry) {
									processedKeys.push(entry.request);
									/*
									 * Yield so the workers interleave
									 */
									await asleep(1);
									return({ status: 'completed', output: entry.request });
								}
							}));
						});
						await using cleanup = new AsyncDisposableStack();
						for (const runner of runners) {
							cleanup.defer(async function() {
								await runner.destroy();
							});
						}

						const firstRunner = runners[0];
						if (firstRunner === undefined) {
							throw(new Error('internal error: no runners'));
						}

						const keys = Array.from({ length: workerCount * batchSize }).map(function(_ignored_value, index) {
							return(`job${index}`);
						});
						for (const key of keys) {
							await firstRunner.add(key);
							await nextUpdatedTime();
						}

						await Promise.all(runners.map(async function(runner) {
							return(await runner.run());
						}));

						const expectedProcessed = runningWorkerIDs.length * batchSize;
						expect(processedKeys).toHaveLength(expectedProcessed);
						expect(new Set(processedKeys).size).toBe(expectedProcessed);
						expect(processedKeys).toContain(keys[0]);
						expect(await firstRunner.query({ status: 'pending' })).toHaveLength(keys.length - expectedProcessed);
					}, 60_000);
				}

				/*
				 * Losing entries to other workers must not use up the
				 * batch, even when it happens more often than the
				 * batch size
				 */
				testRunner('Losing Entries To Other Workers Does Not Use Up The Batch', async function() {
					await using queueInfo = await driverConfig.create('contended-batch');
					const batchSize = 2;
					const stolenCount = batchSize * 2;
					let stolen = 0;

					/*
					 * Make the first entries the runner tries to lock
					 * be taken by another worker just before it gets
					 * there
					 */
					const queue = queueInfo.queue;
					const contendedQueue = new Proxy(queue, {
						get(target, property, receiver): unknown {
							/*
							 * Hide atomic claiming (Postgres), which
							 * cannot be lost, so every driver goes
							 * through the lock-by-setStatus path
							 */
							if (property === 'claimNext') {
								return(undefined);
							}

							if (property !== 'setStatus') {
								const value: unknown = Reflect.get(target, property, receiver);
								if (typeof value === 'function') {
									return(value.bind(target));
								}

								return(value);
							}

							return(async function(id: Parameters<typeof queue.setStatus>[0], status: Parameters<typeof queue.setStatus>[1], ancillary?: Parameters<typeof queue.setStatus>[2]): Promise<void> {
								if (status === 'processing' && ancillary?.oldStatus === 'pending' && stolen < stolenCount) {
									stolen++;
									await target.setStatus(id, 'completed', { oldStatus: 'pending' });
								}

								await target.setStatus(id, status, ancillary);
							});
						}
					});

					const processedKeys: string[] = [];
					const runner = new KeetaAnchorQueueRunnerJSONConfigProc<string, string>({
						id: 'contended-batch',
						queue: contendedQueue,
						logger: logger,
						batchSize: batchSize,
						processor: async function(entry) {
							processedKeys.push(entry.request);
							return({ status: 'completed', output: entry.request });
						}
					});
					await using cleanup = new AsyncDisposableStack();
					cleanup.defer(async function() {
						await runner.destroy();
					});

					const entryCount = stolenCount + batchSize;
					for (let index = 0; index < entryCount; index++) {
						await runner.add(`job${index}`);
						await nextUpdatedTime();
					}

					await runner.run();

					expect(stolen).toBe(stolenCount);
					expect(processedKeys).toHaveLength(batchSize);
				}, 60_000);

				/*
				 * Moving an entry to the back of the line sets its status
				 * without an output, which must leave the stored output
				 * untouched
				 */
				testRunner('Status Change Without Output Preserves Output', async function() {
					await using queueInfo = await driverConfig.create('status-without-output');
					const localQueue = queueInfo.queue;

					const output = { nested: 'value', list: [1, 2, 3] };
					const id = await localQueue.add({ key: 'keep-output' });
					await localQueue.setStatus(id, 'completed', { output: output });

					for (let pass = 0; pass < 3; pass++) {
						await localQueue.setStatus(id, 'completed', { oldStatus: 'completed' });
					}
					await localQueue.setStatus(id, 'moved', { oldStatus: 'completed' });

					const entry = await localQueue.get(id);
					expect(entry?.status).toBe('moved');
					expect(entry?.output).toEqual(output);

					const withoutOutputID = await localQueue.add({ key: 'no-output' });
					for (const status of ['processing', 'failed_temporarily', 'pending', 'processing'] as const) {
						await localQueue.setStatus(withoutOutputID, status);
					}
					const withoutOutput = await localQueue.get(withoutOutputID);
					expect(withoutOutput?.output).toBeNull();
				});

				if (driver === 'PostgreSQL') {
					/*
					 * The Postgres query must be served by the queue order index
					 * without sorting the matching rows
					 */
					testRunner('Query Uses Order Index', async function() {
						await using queueInfo = await driverConfig.create('query-uses-order-index');
						const localQueue = queueInfo.queue;
						if (!isPostgresDriver(localQueue)) {
							throw(new Error('internal error: expected a PostgreSQL driver'));
						}

						await localQueue.add({ key: 'index-check' });

						const testing = localQueue._Testing(TestingKey);
						testing.enableDebugForceIndexScan();
						try {
							for (const filter of [
								{ status: 'pending', limit: 1 },
								{ status: 'failed_temporarily', limit: 100, updatedBefore: new Date() }
							] as const) {
								const plan = await testing.explainQuery(filter);
								expect(plan).toMatch(/Index (Only )?Scan using idx_\w+_path_status_updated_id/);
								expect(plan).not.toMatch(/Sort/);
							}
						} finally {
							testing.disableDebugForceIndexScan();
						}
					});
				}

				testRunner('Delete Expired Completed', async function() {
					/*
					 * Must exceed the time from setStatus(completed) through
					 * deleteExpiredCompleted inside maintain() (init, lock,
					 * stuck/retry queries, then retention cleanup). Slow
					 * backends like Firestore can take hundreds of ms here.
					 */
					const retentionMs = 1000;
					await using queueInfo = await driverConfig.create('delete-expired-completed');
					const localQueue = queueInfo.queue;

					await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string; }, null>({
						id: 'delete-expired-completed-runner',
						queue: localQueue,
						completedRetentionDays: retentionMs / 86_400_000,
						processor: async function() {
							return({ status: 'completed', output: null });
						}
					});

					const expiredID = await localQueue.add({ key: 'old-completed' });
					await localQueue.setStatus(expiredID, 'completed');
					const completedEntry = await localQueue.get(expiredID);
					if (completedEntry === null) {
						throw(new Error('internal error: completed entry not found after setStatus'));
					}
					const completedAt = completedEntry.updated.getTime();

					const pendingID = await localQueue.add({ key: 'pending' });

					/*
					 * maintain() before expiry must leave non-expired completed
					 * entries and pending entries alone (pending is only handled
					 * by run()). Fail clearly if setup already burned the
					 * retention window so a flake is not mistaken for a
					 * retention-logic bug.
					 */
					expect(Date.now() - completedAt).toBeLessThan(retentionMs);
					await runner.maintain();
					expect(await localQueue.get(expiredID)).not.toBeNull();
					expect(await localQueue.get(pendingID)).not.toBeNull();

					await asleep(Math.max(0, (completedAt + retentionMs * 2) - Date.now()));

					const recentID = await localQueue.add({ key: 'recent-completed' });
					await localQueue.setStatus(recentID, 'completed');

					await runner.maintain();
					expect(await localQueue.get(expiredID)).toBeNull();
					expect(await localQueue.get(recentID)).not.toBeNull();
					expect(await localQueue.get(pendingID)).not.toBeNull();
				});

				testRunner('Delete Expired Completed Does Not Affect Same Job ID In Other Partitions', async function() {
					const retentionMs = 100;
					await using queueInfo = await driverConfig.create('delete-expired-completed-partition');
					const localQueue = queueInfo.queue;
					await using partitionA = await localQueue.partition('partition-a');
					await using partitionB = await localQueue.partition('partition-b');

					await using runnerA = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string; }, null>({
						id: 'delete-expired-completed-partition-a-runner',
						queue: partitionA,
						completedRetentionDays: retentionMs / 86_400_000,
						processor: async function() {
							return({ status: 'completed', output: null });
						}
					});

					const sharedID = generateRequestID();

					const expiredPartitionAID = await partitionA.add({ key: 'completed-in-a' }, { id: sharedID });
					await partitionA.setStatus(expiredPartitionAID, 'completed');

					const pendingPartitionBID = await partitionB.add({ key: 'pending-in-b' }, { id: sharedID });
					expect(pendingPartitionBID).toBe(sharedID);

					const otherSharedID = generateRequestID();
					const expiredPartitionAOtherID = await partitionA.add({ key: 'completed-in-a-2' }, { id: otherSharedID });
					await partitionA.setStatus(expiredPartitionAOtherID, 'completed');

					const expiredPartitionBOtherID = await partitionB.add({ key: 'completed-in-b-2' }, { id: otherSharedID });
					await partitionB.setStatus(expiredPartitionBOtherID, 'completed');
					expect(expiredPartitionBOtherID).toBe(otherSharedID);

					await asleep(retentionMs * 2);

					await runnerA.maintain();

					expect(await partitionA.get(sharedID)).toBeNull();
					expect(await partitionA.get(otherSharedID)).toBeNull();

					const pendingInB = await partitionB.get(sharedID);
					expect(pendingInB).not.toBeNull();
					expect(pendingInB?.status).toBe('pending');
					expect(pendingInB?.request).toEqual({ key: 'pending-in-b' });

					const completedInB = await partitionB.get(otherSharedID);
					expect(completedInB).not.toBeNull();
					expect(completedInB?.status).toBe('completed');
					expect(completedInB?.request).toEqual({ key: 'completed-in-b-2' });
				});

				/*
				 * Retention cleanup must free idempotent keys for deleted
				 * completed entries, without freeing keys still held by
				 * surviving entries in the same partition.
				 */
				testRunner('Delete Expired Completed Cleans Idempotent Keys Without Over/Under Delete', async function() {
					/*
					 * Must exceed the time from setStatus(completed) on the
					 * kept entry through deleteExpiredCompleted inside
					 * maintain(). Slow backends like Firestore can take
					 * hundreds of ms here.
					 */
					const retentionMs = 1000;
					await using queueInfo = await driverConfig.create('delete-expired-completed-idempotent');
					const localQueue = queueInfo.queue;

					await using runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string; }, null>({
						id: 'delete-expired-completed-idempotent-runner',
						queue: localQueue,
						completedRetentionDays: retentionMs / 86_400_000,
						processor: async function() {
							return({ status: 'completed', output: null });
						}
					});

					const expiredKey1 = generateRequestID();
					const expiredKey2 = generateRequestID();
					const keptKey = generateRequestID();

					/*
					 * Create a queue entry at T=0 which will be expired
					 * when maintain is called (after `asleep()`).
					 */
					const expiredID = await localQueue.add(
						{ key: 'old-completed' },
						{ idempotentKeys: new Set([expiredKey1, expiredKey2]) }
					);
					await localQueue.setStatus(expiredID, 'completed');

					/*
					 * Create a queue entry at T=0 which will NOT be
					 * expired when maintain is called because the
					 * status isn't changed to `completed` until
					 * T=retentionMs * 2, which is after the `asleep()` call.
					 */
					const keptCompletedID = await localQueue.add(
						{ key: 'kept-completed' },
						{ idempotentKeys: new Set([keptKey]) }
					);

					await asleep(retentionMs * 2);

					await localQueue.setStatus(keptCompletedID, 'completed');

					const pendingKey = generateRequestID();
					const pendingID = await localQueue.add(
						{ key: 'pending' },
						{ idempotentKeys: new Set([pendingKey]) }
					);

					await runner.maintain();

					/*
					 * This is expired because it was set to completed before
					 * the `asleep()` call, and should have been deleted by the
					 * retention cleanup in `runner.maintain()`.
					 */
					expect(await localQueue.get(expiredID)).toBeNull();
					/*
					 * This is not expired because it was set to completed after
					 * the `asleep()` call, so is more recent than the retention
					 * period
					 */
					expect(await localQueue.get(keptCompletedID)).not.toBeNull();
					/*
					 * This is not expired because it's still pending
					 */
					expect(await localQueue.get(pendingID)).not.toBeNull();

					/*
					 * Under-delete would leave expiredKey1/expiredKey2
					 * reserved and cause IdempotentExistsError here.
					 */
					const reusedID = await localQueue.add(
						{ key: 'reused-expired-keys' },
						{ idempotentKeys: new Set([expiredKey1, expiredKey2]) }
					);
					expect(await localQueue.get(reusedID)).not.toBeNull();

					/*
					 * Over-delete would free keptKey/pendingKey and let
					 * these adds succeed.
					 */
					try {
						await localQueue.add(
							{ key: 'should-conflict-kept' },
							{ idempotentKeys: new Set([keptKey]) }
						);
						expect.unreachable('Expected IdempotentExistsError for kept completed key');
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}
						expect(error.idempotentIDsFound).toEqual(new Set([keptKey]));
					}

					try {
						await localQueue.add(
							{ key: 'should-conflict-pending' },
							{ idempotentKeys: new Set([pendingKey]) }
						);
						expect.unreachable('Expected IdempotentExistsError for pending key');
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}
						expect(error.idempotentIDsFound).toEqual(new Set([pendingKey]));
					}
				});

				/*
				 * Status-guarded delete must not free idempotent keys when
				 * the entry status does not match the delete target.
				 */
				testRunner('Delete With Mismatched Status Does Not Remove Idempotent Keys', async function() {
					await using queueInfo = await driverConfig.create('delete-mismatched-status-idempotent');
					const localQueue = queueInfo.queue;

					const idempotentKey = generateRequestID();
					const entryID = await localQueue.add(
						{ key: 'status-guarded' },
						{ idempotentKeys: new Set([idempotentKey]) }
					);
					await localQueue.setStatus(entryID, 'completed');

					await localQueue.delete([{ id: entryID, status: 'pending' }]);

					expect(await localQueue.get(entryID)).not.toBeNull();
					expect((await localQueue.get(entryID))?.status).toBe('completed');

					try {
						await localQueue.add(
							{ key: 'should-still-conflict' },
							{ idempotentKeys: new Set([idempotentKey]) }
						);
						expect.unreachable('Expected IdempotentExistsError after mismatched-status delete');
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}
						expect(error.idempotentIDsFound).toEqual(new Set([idempotentKey]));
					}

					await localQueue.delete([{ id: entryID, status: 'completed' }]);
					expect(await localQueue.get(entryID)).toBeNull();

					const reusedID = await localQueue.add(
						{ key: 'reused-after-matching-delete' },
						{ idempotentKeys: new Set([idempotentKey]) }
					);
					expect(await localQueue.get(reusedID)).not.toBeNull();
				});

				/*
				 * Cleaning a completed entry in one partition must free that
				 * partition's idempotent keys without touching the same keys
				 * held by another partition.
				 */
				testRunner('Delete Expired Completed Idempotent Keys Are Partition Scoped', async function() {
					const retentionMs = 100;
					await using queueInfo = await driverConfig.create('delete-expired-completed-idempotent-partition');
					const localQueue = queueInfo.queue;
					await using partitionA = await localQueue.partition('partition-a');
					await using partitionB = await localQueue.partition('partition-b');

					await using runnerA = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string; }, null>({
						id: 'delete-expired-completed-idempotent-partition-a-runner',
						queue: partitionA,
						completedRetentionDays: retentionMs / 86_400_000,
						processor: async function() {
							return({ status: 'completed', output: null });
						}
					});

					const sharedIdempotentKey = generateRequestID();

					const expiredAID = await partitionA.add(
						{ key: 'completed-in-a' },
						{ idempotentKeys: new Set([sharedIdempotentKey]) }
					);
					await partitionA.setStatus(expiredAID, 'completed');

					const pendingBID = await partitionB.add(
						{ key: 'pending-in-b' },
						{ idempotentKeys: new Set([sharedIdempotentKey]) }
					);

					await asleep(retentionMs * 2);
					await runnerA.maintain();

					expect(await partitionA.get(expiredAID)).toBeNull();
					expect(await partitionB.get(pendingBID)).not.toBeNull();

					const reusedAID = await partitionA.add(
						{ key: 'reused-in-a' },
						{ idempotentKeys: new Set([sharedIdempotentKey]) }
					);
					expect(await partitionA.get(reusedAID)).not.toBeNull();

					try {
						await partitionB.add(
							{ key: 'should-conflict-in-b' },
							{ idempotentKeys: new Set([sharedIdempotentKey]) }
						);
						expect.unreachable('Expected IdempotentExistsError in other partition');
					} catch (error: unknown) {
						expect(Errors.IdempotentExistsError.isInstance(error)).toBe(true);
						if (!Errors.IdempotentExistsError.isInstance(error)) {
							throw(new Error('internal error: Error is not IdempotentExistsError'));
						}
						expect(error.idempotentIDsFound).toEqual(new Set([sharedIdempotentKey]));
					}
				});

				/* Test that mutating the entry results does not affect the stored entry */
				testRunner('Entry Immutability', async function() {
					const id = await queue.add({ key: 'immutable', nested: { value: 42 }});
					const entry1 = await queue.get(id);
					expect(entry1).toBeDefined();

					if (entry1) {
						// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
						const req1 = entry1.request as { key: string; nested: { value: number }};
						req1.key = 'modified';
						req1.nested.value = 99;
						entry1.status = 'completed';
					}

					const entry2 = await queue.get(id);
					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
					const req2 = entry2?.request as { key: string; nested: { value: number }};
					expect(req2.key).toBe('immutable');
					expect(req2.nested.value).toBe(42);
					expect(entry2?.status).toBe('pending');

					const entries = await queue.query({ status: 'pending' });
					if (entries.length > 0 && entries[0]) {
						// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
						const req = entries[0].request as { key: string };
						req.key = 'altered';
						entries[0].status = 'aborted';
					}

					const entry3 = await queue.get(id);
					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
					const req3 = entry3?.request as { key: string };
					expect(req3.key).toBe('immutable');
					expect(entry3?.status).toBe('pending');
				});

				/* Test that errors are recorded in the entry correctly */
				testRunner('Error Recording', async function() {
					const entryID = await queue.add({ key: 'error_test' });
					await queue.setStatus(entryID, 'failed_temporarily', { error: 'Something went wrong' });

					const entryWithError = await queue.get(entryID);
					expect(entryWithError?.lastError).toBe('Something went wrong');
					expect(entryWithError?.status).toBe('failed_temporarily');
				});

				/* Test that marking a entry as `failed_temporarily` increments the failure count */
				testRunner('Failure Count Increment', async function() {
					const entryID = await queue.add({ key: 'failure_count_test' });
					const initialEntry = await queue.get(entryID);
					expect(initialEntry?.failures).toBe(0);

					await queue.setStatus(entryID, 'failed_temporarily');
					const afterFirstFailure = await queue.get(entryID);
					expect(afterFirstFailure?.failures).toBe(1);

					await queue.setStatus(entryID, 'pending');
					await queue.setStatus(entryID, 'failed_temporarily');
					const afterSecondFailure = await queue.get(entryID);
					expect(afterSecondFailure?.failures).toBe(2);

					await queue.setStatus(entryID, 'pending');
					await queue.setStatus(entryID, 'failed_temporarily');
					const afterThirdFailure = await queue.get(entryID);
					expect(afterThirdFailure?.failures).toBe(3);
				});

				/* Test that marking an entry as pending/completed does not reset the failure count */
				testRunner('Failure Count Persistence', async function() {
					const entryID = await queue.add({ key: 'failure_persist_test' });

					await queue.setStatus(entryID, 'failed_temporarily');
					await queue.setStatus(entryID, 'failed_temporarily');
					const afterFailures = await queue.get(entryID);
					expect(afterFailures?.failures).toBe(2);

					await queue.setStatus(entryID, 'pending');
					const afterPending = await queue.get(entryID);
					expect(afterPending?.failures).toBe(2);

					await queue.setStatus(entryID, 'completed', { output: 'done' });
					const afterCompleted = await queue.get(entryID);
					expect(afterCompleted?.failures).toBe(2);
				});

				/* Test that marking an entry as pending/completed clears the lastError */
				testRunner('Error Clearing', async function() {
					const entryID = await queue.add({ key: 'error_clear_test' });

					await queue.setStatus(entryID, 'failed_temporarily', { error: 'First error' });
					const afterFirstError = await queue.get(entryID);
					expect(afterFirstError?.lastError).toBe('First error');

					await queue.setStatus(entryID, 'pending');
					const afterPending = await queue.get(entryID);
					expect(afterPending?.lastError).toBeNull();

					await queue.setStatus(entryID, 'failed_temporarily', { error: 'Second error' });
					const afterSecondError = await queue.get(entryID);
					expect(afterSecondError?.lastError).toBe('Second error');

					await queue.setStatus(entryID, 'completed', { output: 'success' });
					const afterCompleted = await queue.get(entryID);
					expect(afterCompleted?.lastError).toBeNull();
				});

				/* Test that updating the status of a non-existent entry throws an error */
				testRunner('Set Status Non-Existent Entry', async function() {
					const nonExistentID = generateRequestID();

					await expect(queue.setStatus(nonExistentID, 'completed')).rejects.toThrow();
				});

				/* Test that the entry `updated` changes when the entry is modified */
				testRunner('Updated Timestamp Change', async function() {
					const entryID = await queue.add({ key: 'updated_test' });
					const initialEntry = await queue.get(entryID);
					expect(initialEntry).toBeDefined();
					const initialUpdated = initialEntry?.updated;
					expect(initialUpdated).toBeInstanceOf(Date);

					await asleep(10);

					await queue.setStatus(entryID, 'processing');
					const afterStatusChange = await queue.get(entryID);
					const updatedAfterChange = afterStatusChange?.updated;
					expect(updatedAfterChange).toBeInstanceOf(Date);
					expect(updatedAfterChange?.getTime()).toBeGreaterThan(initialUpdated?.getTime() ?? 0);
				});

				/* Test that the entry `created` is not changed */
				testRunner('Created Timestamp Immutability', async function() {
					const entryID = await queue.add({ key: 'created_test' });
					const initialEntry = await queue.get(entryID);
					expect(initialEntry).toBeDefined();
					const initialCreated = initialEntry?.created;
					expect(initialCreated).toBeInstanceOf(Date);

					await asleep(10);

					await queue.setStatus(entryID, 'processing');
					const afterFirstChange = await queue.get(entryID);
					expect(afterFirstChange?.created).toEqual(initialCreated);

					await queue.setStatus(entryID, 'completed', { output: 'result' });
					const afterSecondChange = await queue.get(entryID);
					expect(afterSecondChange?.created).toEqual(initialCreated);

					await queue.setStatus(entryID, 'failed_temporarily', { error: 'error' });
					const afterThirdChange = await queue.get(entryID);
					expect(afterThirdChange?.created).toEqual(initialCreated);
				});

				/* Test that many concurrent adds to different keys work correctly */
				testRunner('Concurrent Adds', async function() {
					const concurrentAdds = 50;
					const addPromises: Promise<KeetaAnchorQueueRequestID>[] = [];

					for (let index = 0; index < concurrentAdds; index++) {
						addPromises.push(queue.add({ key: `concurrent_add_${index}`, value: index }));
					}

					const ids = await Promise.all(addPromises);
					expect(ids).toHaveLength(concurrentAdds);

					const uniqueIDs = new Set(ids);
					expect(uniqueIDs.size).toBe(concurrentAdds);

					for (let index = 0; index < concurrentAdds; index++) {
						// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
						const entry = await queue.get(ids[index] as KeetaAnchorQueueRequestID);
						expect(entry).toBeDefined();
						// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
						const req = entry?.request as { key: string; value: number };
						expect(req.key).toMatch(/^concurrent_add_\d+$/);
						expect(req.value).toBeGreaterThanOrEqual(0);
						expect(req.value).toBeLessThan(concurrentAdds);
					}
				}, 60_000);

				/* Test that after adding a key, many concurrent changes to the same key are handled correctly (i.e., exactly one succeeds when using oldStatus all others fail) */
				testRunner('Concurrent Status Changes', async function() {
					await using queueLocal = await queue.partition('concurrent-status-changes');
					queueLocal._Testing?.(TestingKey).setToctouDelay?.(300);

					const entryID = await queueLocal.add({ key: 'concurrent_status_change' });
					const initialEntry = await queueLocal.get(entryID);
					expect(initialEntry?.status).toBe('pending');

					const concurrentUpdates = 20;
					const updatePromises: Promise<{ success: boolean; error?: unknown }>[] = [];

					for (let index = 0; index < concurrentUpdates; index++) {
						updatePromises.push((async function() {
							try {
								await queueLocal.setStatus(entryID, 'processing', { oldStatus: 'pending' });
								return({ success: true });
							} catch (error: unknown) {
								return({ success: false, error: error });
							}
						})());
					}

					const results = await Promise.all(updatePromises);

					const successCount = results.filter(function(result) {
						return(result.success);
					}).length;
					const failureCount = results.filter(function(result) {
						return(!result.success);
					}).length;

					expect(successCount).toBe(1);
					expect(failureCount).toBe(concurrentUpdates - 1);

					/*
					 * The runner treats only this error as a lost claim,
					 * and any other error as a failure of the entry it
					 * does not own
					 */
					for (const result of results) {
						if (!result.success) {
							expect(Errors.IncorrectStateAssertedError.isInstance(result.error)).toBe(true);
						}
					}

					const finalEntry = await queueLocal.get(entryID);
					expect(finalEntry?.status).toBe('processing');
				}, 30_000);

				/* Test that inserting new keys with a common idempotent ID is handled correctly (i.e., only one insert succeeds, others fail with IdempotentExistsError) */
				testRunner('Concurrent Adds with Common Idempotent Key', async function() {
					const parentID = generateRequestID();
					await queue.add({ key: 'parent' }, { id: parentID });

					const concurrentAdds = 20;
					const addPromises: Promise<{ success: boolean; id?: KeetaAnchorQueueRequestID | undefined; idempotentIDsFound?: Set<KeetaAnchorQueueRequestID> | undefined }>[] = [];

					for (let index = 0; index < concurrentAdds; index++) {
						addPromises.push((async function() {
							try {
								const childID = generateRequestID();
								const id = await queue.add({ key: `child_${index}` }, { id: childID, idempotentKeys: new Set([parentID]) });
								return({ success: true, id: id, idempotentIDsFound: undefined });
							} catch (error: unknown) {
								if (Errors.IdempotentExistsError.isInstance(error)) {
									return({ success: false, id: undefined, idempotentIDsFound: error.idempotentIDsFound });
								}
								throw(error);
							}
						})());
					}

					const results = await Promise.all(addPromises);

					const successCount = results.filter(function(result) {
						return(result.success);
					}).length;
					const failureCount = results.filter(function(result) {
						return(!result.success);
					}).length;

					expect(successCount).toBe(1);
					expect(failureCount).toBe(concurrentAdds - 1);

					for (const result of results) {
						if (!result.success) {
							expect(result.idempotentIDsFound).toBeDefined();
							expect(result.idempotentIDsFound?.size).toBe(1);
							expect(result.idempotentIDsFound?.has(parentID)).toBe(true);
						}
					}
				}, 60_000);

				testRunner('Add by String ID', async function() {
					await using driverInstance = await driverConfig.create('string_id_test');
					const localQueue = driverInstance.queue;

					const runner = new KeetaAnchorQueueRunnerJSONConfigProc<{ key: string; }, null>({
						id: 'string_id_runner',
						processor: async function() {
							return({ status: 'completed', output: null });
						},
						queue: localQueue,
						logger: logger
					});
					const id = await runner.add({ key: 'string_id_one' }, { id: 'custom-string-id-one' });
					while (await runner.run()) {
						await asleep(50);
					}
					expect(id).toBe('custom-string-id-one');
					const status = await runner.get(id);
					expect(status?.status).toBe('completed');
				});

				/* Test that partitioning works and we can add and get entries from different partitions */
				testRunner('Partitioning', async function() {
					/* Ensure we can add and get from different partitions and they do not conflict */
					const id1 = await queue.add({ key: 'partition_test_1' });
					let id2: typeof id1;
					{
						await using partition1 = await queue.partition('partition1');
						await using partition2 = await queue.partition('partition2');
						await using partition11 = await partition1.partition('partition1');
						await using partition111 = await partition11.partition('partition1');

						expect(partition1.path).toEqual([...queue.path, 'partition1']);
						expect(partition2.path).toEqual([...queue.path, 'partition2']);
						expect(partition11.path).toEqual([...queue.path, 'partition1', 'partition1']);
						expect(partition111.path).toEqual([...queue.path, 'partition1', 'partition1', 'partition1']);

						id2 = await partition1.add({ key: 'partition_test_2' });
						const id3 = await partition2.add({ key: 'partition_test_3' });
						const id4 = await partition11.add({ key: 'partition_test_1_1' });
						const id5 = await partition111.add({ key: 'partition_test_1_1_1' });

						async function shouldNotHave(queueToCheck: typeof queue, id: typeof id1) {
							const value = await queueToCheck.get(id);
							expect(value).toBeNull();
						}

						const entry1 = await queue.get(id1);
						expect(entry1?.request).toEqual({ key: 'partition_test_1' });
						const entry2 = await partition1.get(id2);
						expect(entry2?.request).toEqual({ key: 'partition_test_2' });
						const entry3 = await partition2.get(id3);
						expect(entry3?.request).toEqual({ key: 'partition_test_3' });
						const entry4 = await partition11.get(id4);
						expect(entry4?.request).toEqual({ key: 'partition_test_1_1' });
						const entry5 = await partition111.get(id5);
						expect(entry5?.request).toEqual({ key: 'partition_test_1_1_1' });

						await shouldNotHave(partition1, id1);
						await shouldNotHave(partition2, id1);
						await shouldNotHave(partition11, id1);
						await shouldNotHave(partition111, id1);
						await shouldNotHave(queue, id2);
						await shouldNotHave(partition2, id2);
						await shouldNotHave(partition11, id2);
						await shouldNotHave(partition111, id2);
						await shouldNotHave(queue, id3);
						await shouldNotHave(partition1, id3);
						await shouldNotHave(partition11, id3);
						await shouldNotHave(partition111, id3);
						await shouldNotHave(queue, id4);
						await shouldNotHave(partition1, id4);
						await shouldNotHave(partition2, id4);
						await shouldNotHave(partition111, id4);
						await shouldNotHave(queue, id5);
						await shouldNotHave(partition1, id5);
						await shouldNotHave(partition2, id5);
						await shouldNotHave(partition11, id5);

						/* Ensure we can access the partition while the parent queue is still in use */
						const partition1_again = await queue.partition('partition1');
						const entry2_again = await partition1_again.get(id2);
						expect(entry2_again?.request).toEqual({ key: 'partition_test_2' });
					}

					/* Ensure we can access the partition again after all access has been closed */
					{
						const partition1_again = await queue.partition('partition1');
						const entry2_again = await partition1_again.get(id2);
						expect(entry2_again?.request).toEqual({ key: 'partition_test_2' });
					}

					/* Ensure we can use the same ID in two different partitions and they do not conflict */
					{
						await using partition3 = await queue.partition('partition3');

						const entry1 = await queue.get(id1);
						expect(entry1?.request).toEqual({ key: 'partition_test_1' });

						const id1_again = await partition3.add({ key: 'partition_test_1_again' }, { id: id1 });
						expect(id1_again).toBe(id1);

						const entry1_again = await queue.get(id1_again);
						expect(entry1_again?.request).toEqual({ key: 'partition_test_1' });

						const entry1_partition = await partition3.get(id1);
						expect(entry1_partition?.request).toEqual({ key: 'partition_test_1_again' });
					}
				});
			});

			if (driverConfig.persistent) {
				testRunner('Persistence Tests', async function() {
					const id1 = await (async function() {
						await using driverInstance = await driverConfig.create('persistence_test', { leave: true, randomBackingName: false });
						const queue = driverInstance.queue;

						const id = await queue.add({ foo: 'bar' });

						return(id);
					})();

					const entry = await (async function() {
						await using driverInstance = await driverConfig.create('persistence_test', { randomBackingName: false });
						const queue = driverInstance.queue;
						const entry = await queue.get(id1);
						return(entry);
					})();

					expect(entry).toBeDefined();
					expect(entry?.request).toEqual({ foo: 'bar' });
					expect(entry?.status).toBe('pending');
					expect(entry?.id).toBe(id1);

					const [ part0_id1, part1_id1, part11_id1, part111_id1 ] = await (async function() {
						await using driverInstance = await driverConfig.create('partition_persistence_test', { leave: true, randomBackingName: false });
						const queue = driverInstance.queue;

						await using partition = await queue.partition('part1');
						await using subpartition = await partition.partition('part1');
						await using subsubpartition = await subpartition.partition('part1');

						return([
							await queue.add({ partition: 'part0' }),
							await partition.add({ partition: 'part1' }),
							await subpartition.add({ partition: 'part1.1' }),
							await subsubpartition.add({ partition: 'part1.1.1' })
						]);
					})();

					expect(part0_id1).toBeDefined();
					expect(part1_id1).toBeDefined();
					expect(part11_id1).toBeDefined();
					expect(part111_id1).toBeDefined();

					const [ part0_entry, part1_entry, part11_entry, part111_entry ] = await (async function() {
						await using driverInstance = await driverConfig.create('partition_persistence_test', { randomBackingName: false });
						const queue = driverInstance.queue;

						await using partition = await queue.partition('part1');
						await using subpartition = await partition.partition('part1');
						await using subsubpartition = await subpartition.partition('part1');

						return([
							await queue.get(part0_id1),
							await partition.get(part1_id1),
							await subpartition.get(part11_id1),
							await subsubpartition.get(part111_id1)
						]);
					})();
					expect(part0_entry).toBeDefined();
					expect(part0_entry?.request).toEqual({ partition: 'part0' });
					expect(part1_entry).toBeDefined();
					expect(part1_entry?.request).toEqual({ partition: 'part1' });
					expect(part11_entry).toBeDefined();
					expect(part11_entry?.request).toEqual({ partition: 'part1.1' });
					expect(part111_entry).toBeDefined();
					expect(part111_entry?.request).toEqual({ partition: 'part1.1.1' });
				});

				/*
				 * Test that partitioning works and we can
				 * add and get entries from same partition
				 * either using `partition` or `path`
				 */
				testRunner('Partitioning and Opening Work the same', async function() {
					await using driverInstance1 = await driverConfig.create('partition_reopen', {
						randomBackingName: false
					});
					await using partition1 = await driverInstance1.queue.partition('partition1');
					const entry1_id = await partition1.add({ key: 'partition_test_1' });

					await using driverInstance2 = await driverConfig.create('partition_reopen', {
						randomBackingName: false,
						path: ['partition1']
					});

					const check_entry1 = await driverInstance2.queue.get(entry1_id);
					expect(check_entry1?.id).toBe(entry1_id);
				}, 60_000);
			}

			/*
			 * Test for serialization conflict prevention with multiple partitions.
			 * Only run for PostgreSQL driver as it's the one with SERIALIZABLE isolation.
			 */
			if (driver === 'PostgreSQL') {
				for (const kind of ['single', 'multiple'] as const) {
					testRunner(`Multi-Partition Concurrent Operations No Serialization Errors (${kind} worker${kind === 'multiple' ? 's' : ''})`, async function() {
						await using driverInstance = await driverConfig.create(`multi_partition_serial_${kind}`);
						const rootQueue = driverInstance.queue;

						/* Create 3 partitioned queues sharing the same root table */
						await using partition1 = await rootQueue.partition('partition1');
						await using partition2 = await rootQueue.partition('partition2');
						await using partition3 = await rootQueue.partition('partition3');

						const queues = [partition1, partition2, partition3];
						const queueNames = ['partition1', 'partition2', 'partition3'];

						/*
						 * Verify all queue instances are PostgreSQL drivers so we can use
						 * PostgreSQL-specific testing methods.
						 */
						if (!isPostgresDriver(rootQueue)) {
							throw(new Error('Root queue is not a PostgreSQL driver'));
						}
						if (!isPostgresDriver(partition1)) {
							throw(new Error('Partition1 is not a PostgreSQL driver'));
						}
						if (!isPostgresDriver(partition2)) {
							throw(new Error('Partition2 is not a PostgreSQL driver'));
						}
						if (!isPostgresDriver(partition3)) {
							throw(new Error('Partition3 is not a PostgreSQL driver'));
						}

						/* Add multiple entries to each partition */
						const entriesPerPartition = 200;
						for (let queueIdx = 0; queueIdx < queues.length; queueIdx++) {
							const queue = queues[queueIdx];
							const queueName = queueNames[queueIdx];
							if (!queue || !queueName) {
								throw(new Error(`Queue ${queueIdx} not found`));
							}
							for (let i = 0; i < entriesPerPartition; i++) {
								await queue.add({
									partition: queueName,
									item: i
								});
							}
						}

						/*
						 * Ensure all drivers disable sequential scans (force index scans)
						 *
						 * Because of the small amount of test data, sometimes PostgreSQL
						 * decides a sequential scan is better than an index scan, which
						 * can break our test assumptions and causes serialization conflicts
						 */
						rootQueue._Testing(TestingKey).enableDebugForceIndexScan();
						partition1._Testing(TestingKey).enableDebugForceIndexScan();
						partition2._Testing(TestingKey).enableDebugForceIndexScan();
						partition3._Testing(TestingKey).enableDebugForceIndexScan();

						/* Reset counters after setup, before concurrent processing test */
						rootQueue._Testing(TestingKey).resetSerializationRetryCount();
						partition1._Testing(TestingKey).resetSerializationRetryCount();
						partition2._Testing(TestingKey).resetSerializationRetryCount();
						partition3._Testing(TestingKey).resetSerializationRetryCount();

						/* Track processed items */
						const processedItems: { partition: string; item: number; workerID: number }[] = [];

						/* Process function that simulates work */
						const processEntry = async (queue: KeetaAnchorQueueStorageDriver<JSONSerializable, JSONSerializable>, workerID: number): Promise<number> => {
							let processed = 0;
							for (let i = 0; i < 10; i++) {
								/* Query for pending items */
								const entries = await queue.query({ status: 'pending', limit: 1 });
								if (entries.length === 0) {
									break;
								}

								const entry = entries[0];
								if (!entry) {
									break;
								}

								/* Simulate some work being done */
								await asleep(Math.random() * 5);

								/* Update status to processing */
								try {
									await queue.setStatus(entry.id, 'processing', {
										oldStatus: 'pending'
									});
								} catch (error: unknown) {
									/* Another worker may have grabbed it, skip */
									if (error instanceof Errors.IncorrectStateAssertedError) {
										continue;
									}
									throw(error);
								}

								/* Simulate more work */
								await asleep(Math.random() * 5);

								/* Complete the work */
								await queue.setStatus(entry.id, 'completed', {
									oldStatus: 'processing',
									output: { processed: true, by: workerID }
								});

								// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
								const req = entry.request as { partition: string; item: number };
								processedItems.push({
									partition: req.partition,
									item: req.item,
									workerID: workerID
								});
								processed++;
							}
							return(processed);
						};

						/* Run workers concurrently on all partitions */
						const workerCount = kind === 'single' ? 1 : 3;
						const promises: Promise<number>[] = [];

						for (let queueIdx = 0; queueIdx < queues.length; queueIdx++) {
							const queue = queues[queueIdx];
							if (!queue) {
								throw(new Error(`Queue or name ${queueIdx} not found`));
							}

							for (let workerID = 0; workerID < workerCount; workerID++) {
								promises.push(processEntry(queue, queueIdx * workerCount + workerID));
							}
						}

						/* Wait for all workers to complete */
						const results = await Promise.all(promises);
						const totalProcessed = results.reduce((sum, count) => sum + count, 0);

						/* Get serialization retry counts from all queues */
						const rootRetries = rootQueue._Testing(TestingKey).getSerializationRetryCount();
						const p1Retries = partition1._Testing(TestingKey).getSerializationRetryCount();
						const p2Retries = partition2._Testing(TestingKey).getSerializationRetryCount();
						const p3Retries = partition3._Testing(TestingKey).getSerializationRetryCount();
						const totalRetries = rootRetries + p1Retries + p2Retries + p3Retries;

						/*
						 * With our fixes (partition-specific indexes, FOR UPDATE, random ordering),
						 * cross-partition serialization conflicts are eliminated completely.
						 * However, within a single partition, some conflicts are still possible when:
						 * - Multiple workers query() for pending items (creates read dependency)
						 * - Then one worker's setStatus() with FOR UPDATE conflicts with another's read
						 */
						const maxExpectedRetries = kind === 'single' ? 4 : 11;
						if (totalRetries > maxExpectedRetries) {
							/* Log detailed information to help diagnose excessive retries */
							console.error(`Excessive serialization retries detected!`);
							console.error(`  Root: ${rootRetries}, P1: ${p1Retries}, P2: ${p2Retries}, P3: ${p3Retries}`);
							console.error(`  Total: ${totalRetries} (max expected: ${maxExpectedRetries})`);
							console.error(`  Worker type: ${kind}`);
							console.error(`  Total processed: ${totalProcessed}`);
						}
						expect(totalRetries).toBeLessThanOrEqual(maxExpectedRetries);

						/* Verify items were processed */
						expect(totalProcessed).toBeGreaterThan(0);
						expect(processedItems.length).toBe(totalProcessed);

						/* Verify each partition processed some items */
						const itemsByPartition = processedItems.reduce<{ [key: string]: number }>((acc, item) => {
							acc[item.partition] = (acc[item.partition] ?? 0) + 1;
							return(acc);
						}, {});

						for (const queueName of queueNames) {
							expect(itemsByPartition[queueName]).toBeGreaterThan(0);
						}

						/* Verify no duplicate processing (each item processed exactly once) */
						const processedItemKeys = processedItems.map(item => `${item.partition}-${item.item}`);
						const uniqueKeys = new Set(processedItemKeys);
						expect(uniqueKeys.size).toBe(processedItemKeys.length);

						/* Verify entries are in completed state */
						for (const queue of queues) {
							if (!queue) {
								continue;
							}
							const completedEntries = await queue.query({ status: 'completed' });
							expect(completedEntries.length).toBeGreaterThan(0);
						}

						if (kind === 'single') {
							/*
							 * Now test operations that should have ZERO serialization conflicts.
							 * When operations don't include query() (which creates read dependencies),
							 * and each partition operates independently, there should be no conflicts.
							 */

							/* Reset counters before minimal-conflict test */
							rootQueue._Testing(TestingKey).resetSerializationRetryCount();
							partition1._Testing(TestingKey).resetSerializationRetryCount();
							partition2._Testing(TestingKey).resetSerializationRetryCount();
							partition3._Testing(TestingKey).resetSerializationRetryCount();

							/*
							 * Concurrent add + setStatus operations on different partitions.
							 * This should have minimal conflicts because:
							 * - No query() operations (no read dependencies)
							 * - Each partition operates on its own data
							 * - add() uses SERIALIZABLE but with partition-specific indexes
							 * - setStatus() uses FOR UPDATE on specific IDs
							 */
							const minimalConflictPromises: Promise<void>[] = [];
							const itemsPerPartition = 20;

							for (let queueIdx = 0; queueIdx < queues.length; queueIdx++) {
								const queue = queues[queueIdx];
								const queueName = queueNames[queueIdx];
								if (!queue || !queueName) {
									throw(new Error(`Queue ${queueIdx} not found`));
								}

								/* Each partition adds items and updates status concurrently */
								for (let workerIdx = 0; workerIdx < (kind === 'single' ? 1 : 3); workerIdx++) {
									minimalConflictPromises.push((async () => {
										for (let i = 0; i < itemsPerPartition; i++) {
											/* Add a new item */
											const id = await queue.add({
												partition: queueName,
												minimalConflictTest: true,
												item: i,
												worker: workerIdx
											});

											/* Immediately update its status - no query involved */
											await queue.setStatus(id, 'processing');
											await queue.setStatus(id, 'completed', {
												output: { worker: workerIdx }
											});
										}
									})());
								}
							}

							/* Wait for all minimal-conflict operations to complete */
							await Promise.all(minimalConflictPromises);

							/* Get serialization retry counts after minimal-conflict test */
							const minimalRootRetries = rootQueue._Testing(TestingKey).getSerializationRetryCount();
							const minimalP1Retries = partition1._Testing(TestingKey).getSerializationRetryCount();
							const minimalP2Retries = partition2._Testing(TestingKey).getSerializationRetryCount();
							const minimalP3Retries = partition3._Testing(TestingKey).getSerializationRetryCount();
							const minimalTotalRetries = minimalRootRetries + minimalP1Retries + minimalP2Retries + minimalP3Retries;

							/*
							 * With partition-specific indexes and no query() operations,
							 * serialization conflicts should be minimal or zero.
							 * Note: Even with different partitions and no query() operations,
							 * PostgreSQL's SERIALIZABLE isolation can still produce occasional
							 * false-positive conflicts due to predicate locking at the table level,
							 * especially across different PostgreSQL versions (behavior varies
							 * between PG 13, 14, 15, 16, 17, 18, etc.).
							 * Allow a small number of retries to account for this.
							 */
							const maxMinimalConflictRetries = 2;
							if (minimalTotalRetries > maxMinimalConflictRetries) {
								console.error(`Unexpected serialization retries in minimal-conflict test!`);
								console.error(`  Root: ${minimalRootRetries}, P1: ${minimalP1Retries}, P2: ${minimalP2Retries}, P3: ${minimalP3Retries}`);
								console.error(`  Total: ${minimalTotalRetries} (max expected: ${maxMinimalConflictRetries})`);
								console.error(`  Worker type: ${kind}`);
							}
							expect(minimalTotalRetries).toBeLessThanOrEqual(maxMinimalConflictRetries);
						}
					}, 60_000); /* Longer timeout for concurrent operations */
				}
			}
		});
	}
});
