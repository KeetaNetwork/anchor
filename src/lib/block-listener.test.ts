import { test, expect } from 'vitest';
import { BlockListener, BlockQueueRunner, OperationQueueRunner } from './block-listener.js';
import { createNodeAndClient } from './utils/tests/node.js';
import { KeetaNet } from '../client/index.js';
import { asleep } from './utils/asleep.js';
import { AsyncDisposableStack } from './utils/defer.js';
import { Buffer } from './utils/buffer.js';
import { KeetaAnchorQueueStorageDriverMemory } from './queue/index.js';
import type { Block } from '@keetanetwork/keetanet-client/lib/block/index.js';
import type { BlockOperations } from '@keetanetwork/keetanet-client/lib/block/operations.js';
import type { VoteStaple } from "@keetanetwork/keetanet-client/lib/vote.js";
import type { KeetaAnchorQueueEntry } from './queue/index.js';
import type { Logger } from './log/index.js';

const DEBUG = false;
let logger: Logger | undefined = undefined;
if (DEBUG) {
	logger = console;
}

test('BlockListener - registration, removal, scanning, and work status', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { userClient: client, give } = await createNodeAndClient(account);

	const listener = new BlockListener({
		client: client.client,
		...(logger ? { logger } : {})
	});

	// Track blocks we've seen from this account using a Set
	const seenBlockHashes = new KeetaNet.lib.Block.Hash.Set();
	const callback = async function(data: { block: Block }) {
		// Only track blocks from our account
		if (data.block.account.comparePublicKey(client.account)) {
			seenBlockHashes.add(data.block.hash);
		}
		return({ requiresWork: false });
	};

	const registration = listener.on('block', { callback: callback });

	// Scan to get baseline of existing blocks from our account
	await listener.scan({ searchTo: { extended: true }});
	const initialBlockCount = seenBlockHashes.size;
	// User account starts with no blocks (give() creates block in REP account)
	expect(initialBlockCount).toBe(0);

	// Create a block and scan - track how many new blocks are created
	await client.setInfo({
		name: 'TEST_ACCOUNT',
		description: 'Test Description',
		metadata: ''
	});
	const blockHashAfterFirst = await client.head();

	if (!blockHashAfterFirst) {
		throw(new Error('Failed to retrieve head block hash after creating block'));
	}

	await listener.scan({ searchTo: { extended: true }});
	// Verify the new block was found
	expect(seenBlockHashes.has(blockHashAfterFirst)).toBe(true);
	const countAfterFirst = seenBlockHashes.size;
	const blocksCreatedByFirst = countAfterFirst - initialBlockCount;
	expect(blocksCreatedByFirst).toBeGreaterThan(0);

	// Create another block and scan - should create same number of blocks
	await client.setInfo({
		name: 'TEST_ACCOUNT_TWO',
		description: 'Test Description 2',
		metadata: ''
	});

	await listener.scan({ searchTo: { extended: true }});
	const countAfterSecond = seenBlockHashes.size;
	const blocksCreatedBySecond = countAfterSecond - countAfterFirst;
	// Second operation should create fewer blocks (account already open)
	expect(blocksCreatedBySecond).toBeGreaterThan(0);
	expect(blocksCreatedBySecond).toBeLessThanOrEqual(blocksCreatedByFirst);

	// Test timestamp scan - should find same blocks (no new blocks created)
	const countBeforeTimestampScan = seenBlockHashes.size;
	const oneHourAgo = Date.now() - (60 * 60 * 1000);
	await listener.scan({ searchTo: oneHourAgo });
	expect(seenBlockHashes.size).toBe(countBeforeTimestampScan);

	// Test listener removal - should not receive new blocks
	registration.remove();
	const countBeforeRemoval = seenBlockHashes.size;

	await client.setInfo({
		name: 'AFTER_REMOVAL',
		description: 'Should not be tracked',
		metadata: ''
	});

	await listener.scan({ searchTo: { extended: true }});
	expect(seenBlockHashes.size).toBe(countBeforeRemoval);

	// Test multiple listeners and work status aggregation
	let callback1Called = false;
	let callback2Called = false;

	listener.on('block', {
		callback: async function() {
			callback1Called = true;
			return({ requiresWork: false });
		}
	});

	listener.on('block', {
		callback: async function() {
			callback2Called = true;
			return({ requiresWork: true });
		}
	});

	await client.setInfo({
		name: 'MULTI_LISTENER_TEST',
		description: 'Testing multiple listeners',
		metadata: ''
	});

	const resultWithWork = await listener.scan();
	expect(callback1Called).toBe(true);
	expect(callback2Called).toBe(true);
	expect(resultWithWork.listenersHaveWork).toBe(true);

	// Test error handling - errors in callbacks should not prevent other callbacks
	const anotherAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await give(anotherAccount, 100n);

	const otherClient = new KeetaNet.UserClient({
		client: client.client,
		network: client.network,
		networkAlias: 'test',
		signer: anotherAccount,
		usePublishAid: false
	});

	await otherClient.setInfo({
		name: 'OTHER_ACCOUNT',
		description: 'Other account block',
		metadata: ''
	});
	const otherHead = await otherClient.head();
	if (!otherHead) {
		throw(new Error('Failed to retrieve head block hash after creating other account block'));
	}

	const listener2 = new BlockListener({
		client: client.client,
		account: client.account,
		...(logger ? { logger } : {})
	});

	const scopedSeenHashes = new KeetaNet.lib.Block.Hash.Set();
	let errorCallbackRan = false;
	let successCallbackRan = false;

	listener2.on('block', {
		callback: async function() {
			errorCallbackRan = true;
			throw(new Error('Callback error'));
		}
	});

	listener2.on('block', {
		callback: async function(data) {
			scopedSeenHashes.add(data.block.hash);
			successCallbackRan = true;
			return({ requiresWork: false });
		}
	});

	await client.setInfo({
		name: 'ERROR_TEST',
		description: 'Testing error handling',
		metadata: ''
	});
	const scopedHead = await client.head();
	if (!scopedHead) {
		throw(new Error('Failed to retrieve head block hash after creating scoped account block'));
	}

	const errorResult = await listener2.scan();
	expect(scopedSeenHashes.has(scopedHead)).toBe(true);
	expect(scopedSeenHashes.has(otherHead)).toBe(false);

	const unscopedSeenHashes = new KeetaNet.lib.Block.Hash.Set();
	listener.on('block', {
		callback: async function(data) {
			unscopedSeenHashes.add(data.block.hash);
			return({ requiresWork: false });
		}
	});
	await listener.scan();
	expect(unscopedSeenHashes.has(scopedHead)).toBe(true);
	expect(unscopedSeenHashes.has(otherHead)).toBe(true);

	await otherClient.send(client.account, 5n, otherClient.baseToken);
	const sendHead = await otherClient.head();
	if (!sendHead) {
		throw(new Error('Failed to retrieve head block hash after send'));
	}

	await listener2.scan();
	expect(scopedSeenHashes.has(sendHead)).toBe(true);

	const senderSeenHashes = new KeetaNet.lib.Block.Hash.Set();
	const senderListener = new BlockListener({
		client: client.client,
		account: anotherAccount,
		...(logger ? { logger } : {})
	});
	senderListener.on('block', {
		callback: async function(data) {
			senderSeenHashes.add(data.block.hash);
			return({ requiresWork: false });
		}
	});
	await senderListener.scan();
	expect(senderSeenHashes.has(sendHead)).toBe(true);

	expect(errorCallbackRan).toBe(true);
	expect(successCallbackRan).toBe(true);
	expect(errorResult.listenersHaveWork).toBe(false);
});

test('BlockQueueRunner - scan control and async filtering', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { userClient: client } = await createNodeAndClient(account);

	await using noScanRunner = new (class extends BlockQueueRunner<null, null> {
		filterBlock(): boolean {
			return(true);
		}

		protected async processor(): Promise<{ status: 'completed'; output: null }> {
			return({ status: 'completed', output: null });
		}
	})({
		listener: { client: client.client },
		queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'test-no-scan' }),
		scanOptions: { scanWhenRunning: false }
	});

	await client.setInfo({
		name: 'NO_SCAN_TEST',
		description: 'Testing with scanning disabled',
		metadata: ''
	});

	const result = await noScanRunner.run();
	expect(result).toBe(false);

	// Test async filtering with automatic scanning
	const asyncProcessedBlocks = new KeetaNet.lib.Block.Hash.Set();

	await using asyncFilterRunner = new (class extends BlockQueueRunner<null, null> {
		async filterBlock(block: Block): Promise<boolean> {
			await asleep(10);
			return(block.operations.length > 0 && block.account.comparePublicKey(client.account));
		}

		protected async processor(entry: KeetaAnchorQueueEntry<{ blockHash: InstanceType<typeof KeetaNet.lib.Block.Hash> }, null>): Promise<{ status: 'completed'; output: null }> {
			asyncProcessedBlocks.add(entry.request.blockHash);
			return({ status: 'completed', output: null });
		}
	})({
		listener: { client: client.client },
		queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'test-async-filter' }),
		scanOptions: {
			scanWhenRunning: true,
			extendedScanIntervalMs: 1000,
			regularScanIntervalMs: 100
		}
	});

	// Create a block and run - first run does extended scan
	await client.setInfo({
		name: 'ASYNC_BLOCK_FILTER_TEST',
		description: 'Testing async block filtering',
		metadata: ''
	});
	const firstBlockHash = await client.head();
	if (!firstBlockHash) {
		throw(new Error('Failed to retrieve head block hash after creating block'));
	}

	await asleep(100);
	await asyncFilterRunner.run();

	// Should have processed the first block
	expect(asyncProcessedBlocks.has(firstBlockHash)).toBe(true);
	const countAfterFirst = asyncProcessedBlocks.size;

	// Wait for regular scan interval to elapse
	await asleep(150);

	// Create another block
	await client.setInfo({
		name: 'ASYNC_BLOCK_FILTER_TEST_TWO',
		description: 'Testing incremental scanning',
		metadata: ''
	});
	const secondBlockHash = await client.head();

	if (!secondBlockHash) {
		throw(new Error('Failed to retrieve head block hash after creating second block'));
	}

	// Run again - should do regular scan from last scan time
	await asyncFilterRunner.run();

	// Should have processed the second block
	expect(asyncProcessedBlocks.has(secondBlockHash)).toBe(true);
	expect(asyncProcessedBlocks.size).toBeGreaterThan(countAfterFirst);
});

test('BlockQueueRunner - a failed scan does not hide blocks from the next scan', async function() {
	/*
	 * A history the test controls, so that reading it can fail
	 */
	const history: { voteStaple: VoteStaple; }[] = [];
	let historyAvailable = true;
	const historyClient = {
		getHistory: async function(_ignore_account: unknown, options?: { startBlocksHash?: unknown; }) {
			if (!historyAvailable) {
				throw(new Error('Simulated network error'));
			}
			if (options?.startBlocksHash !== undefined) {
				return([]);
			}
			return([...history]);
		}
	};

	function settleBlock(timestamp: Date): string {
		const hash = new KeetaNet.lib.Block.Hash(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'));
		history.unshift({
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			voteStaple: {
				timestamp: function() { return(timestamp); },
				blocks: [{ hash: hash }],
				blocksHash: hash
			} as unknown as VoteStaple
		});
		return(hash.toString());
	}

	function createRunner(id: string) {
		const processed: string[] = [];
		const runner = new (class extends BlockQueueRunner<null, null> {
			filterBlock(): boolean {
				return(true);
			}

			protected async processor(entry: KeetaAnchorQueueEntry<{ blockHash: InstanceType<typeof KeetaNet.lib.Block.Hash> }, null>): Promise<{ status: 'completed'; output: null }> {
				processed.push(entry.request.blockHash.toString());
				return({ status: 'completed', output: null });
			}
		})({
			listener: {
				// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
				client: historyClient as unknown as KeetaNet.Client,
				...(logger ? { logger } : {})
			},
			queue: new KeetaAnchorQueueStorageDriverMemory({ id: id }),
			scanOptions: { extendedScanIntervalMs: 60 * 60 * 1000, regularScanIntervalMs: 20 }
		});

		return({ runner, processed });
	}

	/* A regular scan fails after a new block settled */
	{
		await using cleanup = new AsyncDisposableStack();
		const { runner, processed } = createRunner('test-failed-regular-scan');
		cleanup.use(runner);

		await runner.run();
		expect(processed).toEqual([]);

		await asleep(50);
		const blockHash = settleBlock(new Date());

		await asleep(50);
		historyAvailable = false;
		await runner.run();
		expect(processed).toEqual([]);

		await asleep(50);
		historyAvailable = true;
		await runner.run();
		expect(processed).toEqual([blockHash]);
	}

	/* The first scan of a new runner fails, with an older block to catch up on */
	{
		await using cleanup = new AsyncDisposableStack();
		history.length = 0;
		const blockHash = settleBlock(new Date(Date.now() - (24 * 60 * 60 * 1000)));

		const { runner, processed } = createRunner('test-failed-first-scan');
		cleanup.use(runner);

		historyAvailable = false;
		await runner.run();
		expect(processed).toEqual([]);

		await asleep(50);
		historyAvailable = true;
		await runner.run();
		expect(processed).toEqual([blockHash]);
	}
});

test('Block Operation Runner shared Listener', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const anotherAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { userClient: client, give } = await createNodeAndClient(account);

	await give(anotherAccount, 100n);

	// Create a shared listener
	const listener = new BlockListener({
		client: client.client,
		...(logger ? { logger } : {})
	});

	// Create some blocks to process
	await client.setInfo({
		name: 'BLOCK_HASH_TEST',
		description: 'Testing block hash tracking',
		metadata: ''
	});

	await client.send(anotherAccount, 5n, client.baseToken);
	await asleep(100);

	// Get the head block hash (the send block we just created)
	const headBlockHash = await client.head();

	if (!headBlockHash) {
		throw(new Error('Failed to retrieve head block hash'));
	}

	const blockHashes = new KeetaNet.lib.Block.Hash.Set();
	const operationHashes = new Set<string>();

	const blockRunner = new (class extends BlockQueueRunner<null, null> {
		filterBlock(block: Block): boolean {
			// Only process the head block (send block)
			return(block.hash.compareHexString(headBlockHash));
		}

		protected async processor(entry: KeetaAnchorQueueEntry<{ blockHash: InstanceType<typeof KeetaNet.lib.Block.Hash> }, null>): Promise<{ status: 'completed'; output: null }> {
			blockHashes.add(entry.request.blockHash);
			return({ status: 'completed', output: null });
		}
	})({
		listener: listener,
		queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'test-block-request-id' }),
		scanOptions: { scanWhenRunning: false }
	});

	const operationRunner = new (class extends OperationQueueRunner<null, null> {
		filterOperation(operation: BlockOperations, context: { block: Block; operationIndex: number; }): boolean {
			// Only process operations from the head block
			return(context.block.hash.compareHexString(headBlockHash));
		}

		protected async processor(entry: KeetaAnchorQueueEntry<{ voteStaple: VoteStaple; blockHash: InstanceType<typeof KeetaNet.lib.Block.Hash>; operationIndex: number }, null>): Promise<{ status: 'completed'; output: null }> {
			operationHashes.add(`${entry.request.blockHash.toString()}:${entry.request.operationIndex}`);
			return({ status: 'completed', output: null });
		}
	})({
		listener: listener,
		queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'test-op-request-id' }),
		scanOptions: { scanWhenRunning: false }
	});

	// Trigger scanning via the shared listener
	await listener.scan({ searchTo: { extended: true }});
	await blockRunner.run();
	await operationRunner.run();

	// Should process exactly 1 block (the send block)
	expect(blockHashes.size).toBe(1);
	// The send block has 1 SEND operation
	expect(operationHashes.size).toBe(1);

	// Verify the head block was processed using BlockHash.compareHexString()
	expect(blockHashes.has(headBlockHash)).toBe(true);

	try {
		await blockRunner.add({ blockHash: headBlockHash }, { id: 'wrong-id' });
		expect.fail('Should have thrown an error for mismatched ID');
	} catch (error) {
		if (!error || !(error instanceof Error)) {
			throw(new Error('Expected an error to be thrown'));
		}
		expect(error.message).toContain('must match the blockHash');
	}

	try {
		await operationRunner.add({ blockHash: headBlockHash, operationIndex: 0 }, { id: 'wrong-id' });
		expect.fail('Should have thrown an error for mismatched ID');
	} catch (error) {
		if (!error || !(error instanceof Error)) {
			throw(new Error('Expected an error to be thrown'));
		}
		expect(error.message).toContain('must match the blockHash');
	}
});
