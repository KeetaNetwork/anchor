/**
 * The contract sequencer: an anchor service that orders calls to the
 * contracts it sequences. It does not run them: representatives do, and
 * vote on the outcome (see the node's `docs/CONTRACTS.md`).
 *
 * Callers submit blocks they signed, carrying `CONTRACT_CALL` operations
 * that all call one contract. For each submission the sequencer:
 *
 * 1. Publishes the blocks, a staple of their own on the callers' chains:
 *    the calls become final, and nothing runs. A caller that forked its
 *    chain only holds its own. Each call's funds wait in its escrow
 *    account. A caller may publish its block itself, paying the network's
 *    vote fees, and submit it once final: the sequencer then only runs its
 *    calls, for a lower fee, unless they have run already.
 * 2. Runs the calls, before they expire: it gathers the submissions
 *    calling one contract that became final within a short window, and
 *    publishes a staple of its own blocks only: the take of each call's
 *    funds from its escrow, that contract's `CONTRACT_ORDER` (listing the
 *    calls in the order they run, and the contract revision they run
 *    with) and an empty one pinning every contract whose state the calls
 *    list. No one else can build a competing staple from them, and nothing
 *    outside them changes what the calls do, so no caller can hold a
 *    contract. A call its contract refuses still runs, as a failed call
 *    that pays its gas and changes nothing. A call it never runs, its
 *    caller refunds a little after it expires, with no sequencer. It takes
 *    only calls that may run long enough for the run always to come first.
 * 3. Delivers what the calls paid anyone outside the staple, from the
 *    holding accounts it waits in, each in a staple of its own. A delivery
 *    the token's permissions refuse waits there for the payee to collect.
 *
 * If the representatives refuse a batch outright, each submission is
 * retried alone, so one bad call does not hold up the rest.
 *
 * The sequencer is trusted for ordering only: it can delay or refuse a
 * call, but it cannot change what the call does, and it holds no funds.
 */
import * as KeetaNet from '@keetanetwork/keetanet-client';
import type * as KeetaAnchorHTTPServer from '../../lib/http-server/index.js';
import type { KeetaAnchorMetadataServerConfig } from '../../lib/anchor-metadata-server.js';
import { KeetaAnchorMetadataServer } from '../../lib/anchor-metadata-server.js';
import type { ServiceMetadata } from '../../lib/resolver.ts';
import type { Routes } from '../../lib/http-server/index.ts';
import { assertAccountCertificateChain } from '../../lib/utils/certificate-network.js';
import type { KeetaContractsAnchorCallOutcome, KeetaContractsAnchorSubmitResult } from './common.js';
import { Errors, feeFor } from './common.js';
import { assertKeetaContractsAnchorSubmitRequestJSON } from './common.server.generated.js';
import { Buffer } from '../../lib/utils/buffer.js';
import type { BlockJSONOperations } from '@keetanetwork/keetanet-client/lib/block/operations.js';

type ContractsServiceMetadata = NonNullable<ServiceMetadata['services']['contracts']>[string];
type KeetaNetAccount = InstanceType<typeof KeetaNet.lib.Account>;
type KeetaNetBlock = InstanceType<typeof KeetaNet.lib.Block>;
type KeetaNetBlockHash = KeetaNetBlock['hash'];
type KeetaNetVoteStaple = Awaited<ReturnType<KeetaNet.Client['transmit']>>['voteStaple'];
type KeetaNetVote = KeetaNetVoteStaple['votes'][number];
type KeetaNetRepresentative = KeetaNet.Client['representatives'][number];

/** One representative's answer: its vote or quote, or its error. */
interface Answer<T> {
	representative: KeetaNetAccount;
	weight: bigint;
	result: T | null;
	error: unknown;
}

const OperationType = KeetaNet.lib.Block.OperationType;

/** How long to gather calls into one staple by default, in milliseconds. */
const DEFAULT_BATCH_WINDOW_MS = 25;

/** Most blocks submitted by callers in one staple, by default. */
const DEFAULT_MAX_BATCH_BLOCKS = 32;

/** Most blocks submitted by callers waiting to be ordered, by default. */
const DEFAULT_MAX_QUEUED_BLOCKS = 1_024;

/** Most calls one `CONTRACT_ORDER` operation lists. */
const MAX_CALLS_PER_ORDER = 64;

/** Most blocks one submission may carry. */
const MAX_SUBMITTED_BLOCKS = 8;

/** How long to wait for representatives that are behind to catch up, by default, in milliseconds. */
const DEFAULT_CATCH_UP_MS = 3_000;

/**
 * How long past its expiry a vote still counts, for clock skew between
 * nodes (the node's `Vote.allowedSlop`), in milliseconds.
 */
const VOTE_EXPIRY_SLOP_MS = 60_000;

/**
 * How long the sequencer allows itself, by default, to make a call final
 * and run it, in milliseconds.
 */
const DEFAULT_RUN_ALLOWANCE_MS = 60_000;

/** How often to ask representatives that are behind again, in milliseconds. */
const RETRY_INTERVAL_MS = 100;

/**
 * Errors a representative gives when it has not yet applied a block the
 * staple builds on: asked again shortly, it may answer.
 */
const BEHIND = new Set(['LEDGER_NOT_SUCCESSOR', 'LEDGER_NOT_OPENING']);

function errorCode(error: unknown): string | undefined {
	return(typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined);
}

function errorMessage(error: unknown): string {
	return(error instanceof Error ? error.message : String(error));
}

/** Whether a representative that answered with `error` is behind, so may answer if asked again shortly. */
function isBehind(error: unknown): boolean {
	const code = errorCode(error);
	return(code !== undefined && BEHIND.has(code));
}

/** What a vote or quote says the calls did, as a key to compare by. */
function outcomeKey(result: { contractOutcomes?: ArrayBuffer | undefined; }): string {
	return(result.contractOutcomes === undefined ? '' : Buffer.from(result.contractOutcomes).toString('hex'));
}

/**
 * The results of the heaviest group of answers that agree on the calls'
 * outcome: votes with different outcomes cannot be stapled together.
 */
function agreeing<T extends { contractOutcomes?: ArrayBuffer | undefined; }>(answers: Answer<T>[]): T[] {
	const groups = new Map<string, { weight: bigint; results: T[]; }>();
	for (const answer of answers) {
		if (answer.result === null) {
			continue;
		}
		const key = outcomeKey(answer.result);
		const group = groups.get(key) ?? { weight: 0n, results: [] };
		group.weight += answer.weight;
		group.results.push(answer.result);
		groups.set(key, group);
	}
	let best: { weight: bigint; results: T[]; } = { weight: 0n, results: [] };
	for (const group of groups.values()) {
		if (group.weight > best.weight) {
			best = group;
		}
	}
	return(best.results);
}

/**
 * Why representatives would not answer: the heaviest refusal of the first
 * round that has one, preferring a ledger's reason to being behind or out
 * of reach.
 */
function refusalReason(...rounds: Answer<unknown>[][]): string {
	for (const answers of rounds) {
		const errors = answers.filter((answer) => answer.result === null).sort((a, b) => (a.weight < b.weight ? 1 : -1));
		const heaviest = errors.find((answer) => errorCode(answer.error) !== undefined && !isBehind(answer.error)) ?? errors[0];
		if (heaviest !== undefined) {
			return(errorMessage(heaviest.error));
		}
	}
	return('representatives disagree on the outcome');
}

async function sleep(milliseconds: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export interface KeetaAnchorContractsServerConfig extends KeetaAnchorMetadataServerConfig {
	/**
	 * The sequencer account, with its private key. Contracts that name it
	 * when they are deployed have their calls ordered by it.
	 */
	sequencer: KeetaNetAccount;
	/** Reads the ledger and publishes staples; pays the network's fees, if any, through its `generateFeeBlock`. */
	client: KeetaNet.UserClient;
	/** How long to gather calls into one staple, in milliseconds (25 by default). */
	batchWindowMs?: number;
	/** Most caller blocks in one staple (32 by default). */
	maxBatchBlocks?: number;
	/** Most caller blocks waiting to be ordered: submissions beyond that are refused (1024 by default). */
	maxQueuedBlocks?: number;
	/** How long to wait for representatives that are behind, in milliseconds (3000 by default). */
	catchUpMs?: number;
	/**
	 * How long it allows itself to make a call final and run it, in
	 * milliseconds (60,000 by default). It takes a call only if the call
	 * may run for at least this long plus the network's tolerance for block
	 * dates (`Block.DATE_TOLERANCE_MS`): representatives give no vote on
	 * running a call once it has expired by their clocks, which may be that
	 * far ahead of this one.
	 */
	runAllowanceMs?: number;
	/**
	 * What each call costs its caller, so that none is free: `perCall` for
	 * each `CONTRACT_CALL` in a block plus `perGas` for each unit of its gas
	 * limit, in atomic units of `token` (the network's base token by
	 * default). The block pays it with a SEND to the sequencer, which lands
	 * with the call, and a block that pays less is refused. Calls are free
	 * without one. (The sequencer pays the network's vote fees, if any, for
	 * the call's staple and the deliveries; representatives vote on the
	 * staples that run calls for nothing.)
	 *
	 * `final` is what a block already final when submitted pays: its caller
	 * published it, and paid the vote fees, so the sequencer only runs its
	 * calls. By default `perCall` alone, since `perGas` pays for the vote
	 * fees, which the network prices by the calls' gas limits.
	 */
	fee?: { token?: KeetaNetAccount; perCall: bigint; perGas: bigint; final?: { perCall: bigint; perGas: bigint; }; };
	routes?: Routes;
}

/** A contract chain's head block: its hash, and its date (the time its contract last saw) */
interface ChainHead {
	hash: KeetaNetBlockHash;
	date: Date;
}

/** A contract call in a submitted block. */
interface Call {
	block: KeetaNetBlock;
	operationIndex: number;
	contract: string;
}

function callKey(call: { block: KeetaNetBlock; operationIndex: number; }): string {
	return(`${call.block.hash.toString().toLowerCase()}/${call.operationIndex}`);
}

/**
 * Where representatives mark that a call has run, so that it runs once: a
 * state account of its contract's ledger address (the node's
 * `contractLedgerAddress` and `contractCallRunId`), whose version is 0
 * until it runs.
 */
function runMark(call: Call): { owner: KeetaNetAccount; id: Buffer; } {
	const hash = KeetaNet.lib.Utils.Hash.Hash;
	const contract = KeetaNet.lib.Account.fromPublicKeyString(call.contract);
	const seed = hash(Buffer.concat([Buffer.from('keeta:contract-ledger:'), Buffer.from(contract.publicKeyAndType)]));
	const owner = KeetaNet.lib.Account.fromSeed(seed, 0, KeetaNet.lib.Account.AccountKeyAlgorithm.STORAGE);
	const index = Buffer.alloc(4);
	index.writeUInt32BE(call.operationIndex);
	const id = Buffer.from(hash(Buffer.concat([Buffer.from('keeta:call:'), Buffer.from(call.block.hash.getBuffer()), index])));
	return({ owner, id });
}

/** One submission waiting to be ordered. */
interface Submission {
	blocks: KeetaNetBlock[];
	/** Its blocks not yet final, which the sequencer publishes: none if the callers published them all */
	unpublished: KeetaNetBlock[];
	calls: Call[];
	/** The contract every call calls: a staple runs the calls of one contract */
	contract: string;
	/** Every contract the calls touch: called, or owning state they list */
	contracts: Set<string>;
	/** Whether its blocks are final yet */
	committed?: boolean;
	resolve: (result: KeetaContractsAnchorSubmitResult) => void;
	reject: (error: unknown) => void;
}

function json(output: unknown): { output: string; contentType: string; } {
	return({
		output: JSON.stringify(output, function(_key, value: unknown) {
			return(typeof value === 'bigint' ? value.toString() : value);
		}),
		contentType: 'application/json'
	});
}

export class KeetaNetContractsAnchorHTTPServer extends KeetaAnchorMetadataServer<ContractsServiceMetadata, KeetaAnchorContractsServerConfig> {
	readonly sequencer: KeetaNetAccount;
	readonly routes: Routes;
	readonly #client: KeetaNet.UserClient;
	readonly #batchWindowMs: number;
	readonly #maxBatchBlocks: number;
	readonly #maxQueuedBlocks: number;
	readonly #catchUpMs: number;
	/** The least time a call must have left to run when submitted, in milliseconds */
	readonly #minValidForMs: number;
	readonly #fee: { token: KeetaNetAccount; perCall: bigint; perGas: bigint; final: { perCall: bigint; perGas: bigint; }; } | undefined;
	/**
	 * Contract chains held by temporary votes for an ordering that did not
	 * reach quorum (representatives that were unreachable, say), until those
	 * votes expire: no competing ordering is built while they may be live
	 */
	readonly #heldUntil = new Map<string, number>();
	readonly #queue: Submission[] = [];
	/** The calls queued or being run (`callKey`): a call is submitted once */
	readonly #pending = new Set<string>();
	#feeTurn: Promise<unknown> = Promise.resolve();
	#pumping: Promise<void> | null = null;
	/** Contracts known to name this sequencer, as of their latest revision */
	readonly #sequenced = new Set<string>();
	/**
	 * Each contract's head (its hash and date) as last published by this
	 * sequencer, the only one signing its chain
	 */
	readonly #heads = new Map<string, ChainHead | null>();

	constructor(config: KeetaAnchorContractsServerConfig) {
		super(config);

		if (!config.sequencer.hasPrivateKey) {
			throw(new Error('The sequencer account must hold its private key'));
		}

		this.sequencer = config.sequencer;
		this.routes = config.routes ?? {};
		this.#client = config.client;
		this.#batchWindowMs = config.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
		this.#maxBatchBlocks = config.maxBatchBlocks ?? DEFAULT_MAX_BATCH_BLOCKS;
		this.#maxQueuedBlocks = config.maxQueuedBlocks ?? DEFAULT_MAX_QUEUED_BLOCKS;
		this.#catchUpMs = config.catchUpMs ?? DEFAULT_CATCH_UP_MS;
		this.#minValidForMs = KeetaNet.lib.Block.DATE_TOLERANCE_MS + (config.runAllowanceMs ?? DEFAULT_RUN_ALLOWANCE_MS);
		this.#fee = config.fee === undefined ? undefined : {
			token: config.fee.token ?? config.client.baseToken,
			perCall: config.fee.perCall,
			perGas: config.fee.perGas,
			final: config.fee.final ?? { perCall: config.fee.perCall, perGas: 0n }
		};
	}

	get #sequencerAddress(): string {
		return(this.sequencer.publicKeyString.get());
	}

	#publishOptions(): Parameters<KeetaNet.Client['transmit']>[1] {
		const options: Parameters<KeetaNet.Client['transmit']>[1] = {};
		if (this.#client.config.generateFeeBlock !== undefined) {
			options.generateFeeBlock = this.#client.config.generateFeeBlock;
		}

		return(options);
	}

	/** Refuse a contract this sequencer does not order. */
	async #assertSequenced(contract: string): Promise<void> {
		if (this.#sequenced.has(contract)) {
			return;
		}
		await this.#revision(contract);
	}

	/**
	 * The revision of a contract its orderings name: its latest, which must
	 * name this sequencer. An upgrade that hands the contract to another
	 * sequencer ends this one's part.
	 */
	async #revision(contract: string): Promise<bigint> {
		/*
		 * The latest revision any representative has: an admin can give an
		 * upgrade to some representatives only. The others answer as behind
		 * on the admin's chain, and the client then syncs them on it.
		 */
		const client = this.#client.client;
		const records = await Promise.all(client.representatives.map(async (rep) => await client.getContract(contract, rep).catch(() => null)));
		let record = records.reduce((latest, entry) => (entry !== null && (latest === null || entry.revision > latest.revision) ? entry : latest), null);
		record ??= await client.getContract(contract);
		if (record === null) {
			throw(new Errors.CallFailed({ kind: 'notSequenced' }, `${contract} is not a contract`));
		}
		if (record.sequencer.publicKeyString.get() !== this.#sequencerAddress) {
			this.#sequenced.delete(contract);
			throw(new Errors.CallFailed({ kind: 'notSequenced' }, `${contract} is ordered by another sequencer`));
		}

		this.#sequenced.add(contract);
		return(record.revision);
	}

	/**
	 * Decode and check submitted blocks, and find their calls. Every block
	 * calls a contract, and every call the same one: a staple runs the calls
	 * of one contract. A block already final was published by its caller:
	 * its calls are taken if they have not run.
	 */
	async #parse(encoded: string[]): Promise<Omit<Submission, 'resolve' | 'reject'>> {
		if (encoded.length === 0 || encoded.length > MAX_SUBMITTED_BLOCKS) {
			throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `Submit 1 to ${MAX_SUBMITTED_BLOCKS} blocks`));
		}

		const chain = this.resolvedCertificateChainRequirement;
		const blocks: KeetaNetBlock[] = [];
		const unpublished: KeetaNetBlock[] = [];
		const calls: Call[] = [];
		const contracts = new Set<string>();
		for (const bytes of encoded) {
			let block: KeetaNetBlock;
			try {
				// Checks the block's signature
				block = new KeetaNet.lib.Block(Buffer.from(bytes, 'base64'));
			} catch (error) {
				throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `Not a signed block: ${errorMessage(error)}`));
			}
			if (block.network !== this.#client.network) {
				throw(new Errors.CallFailed({ kind: 'invalidBlock' }, 'The block is for another network'));
			}
			// The ledger holds only final blocks.
			const final = await this.#client.client.getBlock(block.hash) !== null;
			if (!block.operations.some((operation) => operation.type === OperationType.CONTRACT_CALL)) {
				throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `Block ${block.hash.toString()} calls no contract: submit only blocks carrying calls`));
			}
			for (const [operationIndex, operation] of block.operations.entries()) {
				if (operation.type === OperationType.CONTRACT_ORDER) {
					throw(new Errors.CallFailed({ kind: 'invalidBlock' }, 'Only the sequencer orders calls'));
				}
				if (operation.type !== OperationType.CONTRACT_CALL) {
					continue;
				}

				const contract = operation.contract.publicKeyString.get();
				if (operation.validUntil.valueOf() < Date.now() + this.#minValidForMs) {
					throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `The call at ${operationIndex} may run until ${operation.validUntil.toISOString()}: the sequencer takes calls with at least ${this.#minValidForMs / 1000} seconds to run`));
				}
				const call = { block, operationIndex, contract };
				if (final) {
					await this.#assertNotRun(call);
				}
				calls.push(call);
				contracts.add(contract);
				for (const account of operation.accounts) {
					contracts.add(account.owner.publicKeyString.get());
				}
			}

			this.#assertPaysFee(block, final);

			const signer = block.signer;
			for (const account of Array.isArray(signer) ? [block.account] : [block.account, signer]) {
				await assertAccountCertificateChain(account.assertAccount(), chain);
			}
			blocks.push(block);
			if (!final) {
				unpublished.push(block);
			}
		}

		const [first] = calls;
		if (first === undefined) {
			throw(new Errors.CallFailed({ kind: 'invalidBlock' }, 'The blocks call no contract'));
		}
		if (calls.some((call) => call.contract !== first.contract)) {
			throw(new Errors.CallFailed({ kind: 'invalidBlock' }, 'The calls of a submission call one contract: a staple runs the calls of one contract, so call one and have it invoke the others'));
		}
		for (const contract of contracts) {
			await this.#assertSequenced(contract);
		}

		return({ blocks, unpublished, calls, contract: first.contract, contracts, committed: unpublished.length === 0 });
	}

	/** Refuse a final call that has run: representatives run a call once. */
	async #assertNotRun(call: Call): Promise<void> {
		const mark = runMark(call);
		const { version } = await this.#client.client.getContractState(mark.owner, mark.id);
		if (version !== 0n) {
			throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `The call ${callKey(call)} has run already: a call runs once`));
		}
	}

	/**
	 * Refuse a block that does not pay the fee for its calls: the `final`
	 * schedule if its caller published it, so that the sequencer pays no
	 * vote fees for it.
	 */
	#assertPaysFee(block: KeetaNetBlock, final: boolean): void {
		if (this.#fee === undefined) {
			return;
		}
		const fee = { token: this.#fee.token, ...(final ? this.#fee.final : this.#fee) };
		const gasLimits = block.operations.flatMap((operation) => (operation.type === OperationType.CONTRACT_CALL ? [operation.gasLimit] : []));
		const owed = feeFor(fee, gasLimits);
		const paid = block.operations.reduce((total, operation) => {
			if (operation.type !== OperationType.SEND || !operation.to.comparePublicKey(this.sequencer) || !operation.token.comparePublicKey(fee.token)) {
				return(total);
			}
			return(total + operation.amount);
		}, 0n);
		if (paid < owed) {
			throw(new Errors.CallFailed({ kind: 'fee' }, `The block pays ${paid} of the ${owed} its calls cost${final ? ', already final' : ''} (${fee.perCall} per call and ${fee.perGas} per unit of gas limit, in ${fee.token.publicKeyString.get()}, sent to ${this.#sequencerAddress})`));
		}
	}

	/**
	 * Queue a submission and wait for its staple. A call already waiting is
	 * refused: anyone can submit a final call, and the same call twice in
	 * one staple would have representatives refuse it all.
	 */
	async #submit(parsed: Omit<Submission, 'resolve' | 'reject'>): Promise<KeetaContractsAnchorSubmitResult> {
		const queued = this.#queue.reduce((total, submission) => total + submission.blocks.length, 0);
		if (queued + parsed.blocks.length > this.#maxQueuedBlocks) {
			throw(new Errors.CallFailed({ kind: 'refused' }, 'The sequencer has too many calls waiting; try again later'));
		}
		const keys = parsed.calls.map(callKey);
		const waiting = keys.find((key, index) => this.#pending.has(key) || keys.indexOf(key) !== index);
		if (waiting !== undefined) {
			throw(new Errors.CallFailed({ kind: 'invalidBlock' }, `The call ${waiting} is already waiting to run`));
		}
		for (const key of keys) {
			this.#pending.add(key);
		}
		try {
			const result = new Promise<KeetaContractsAnchorSubmitResult>((resolve, reject) => {
				this.#queue.push({ ...parsed, resolve, reject });
			});
			this.#startPump();

			return(await result);
		} finally {
			for (const key of keys) {
				this.#pending.delete(key);
			}
		}
	}

	/** Start publishing the queue, unless that is under way. */
	#startPump(): void {
		if (this.#pumping !== null) {
			return;
		}
		this.#pumping = this.#pump().finally(() => {
			this.#pumping = null;
			// A submission queued after the pump last looked, but before it stopped, would otherwise wait for the next one.
			if (this.#queue.length > 0) {
				this.#startPump();
			}
		});
	}

	/**
	 * Publish queued submissions, a batch at a time, until none are left. A
	 * batch is the submissions calling the contract of the oldest one, in
	 * the order they arrived.
	 */
	async #pump(): Promise<void> {
		while (this.#queue.length > 0) {
			await new Promise((resolve) => setTimeout(resolve, this.#batchWindowMs));

			const batch: Submission[] = [];
			let size = 0;
			const contract = this.#queue[0]?.contract;
			for (let index = 0; index < this.#queue.length;) {
				const next = this.#queue[index];
				if (next === undefined || (batch.length > 0 && size + next.blocks.length > this.#maxBatchBlocks)) {
					break;
				}
				if (next.contract !== contract) {
					index++;
					continue;
				}
				batch.push(next);
				size += next.blocks.length;
				this.#queue.splice(index, 1);
			}

			try {
				await this.#publish(batch);
			} catch (error) {
				if (batch.length === 1) {
					batch[0]?.reject(error);
					continue;
				}

				// One refused call should not hold up the rest: try each alone.
				for (const submission of batch) {
					try {
						await this.#publish([submission]);
					} catch (alone) {
						submission.reject(alone);
					}
				}
			}
		}
	}

	/** The head of a contract's chain, recovering any staple left half-voted. */
	async #head(contract: string): Promise<ChainHead | null> {
		const known = this.#heads.get(contract);
		if (known !== undefined) {
			return(known);
		}

		/*
		 * A block we got votes for but never published (we stopped
		 * between voting and publishing) holds the chain: publish it if
		 * its votes still make a quorum. If they do not, they expire.
		 */
		const account = KeetaNet.lib.Account.fromPublicKeyString(contract);
		try {
			if (await this.#client.client.getPendingBlock(account) !== null) {
				await this.#client.client.recoverAccount(account, true, this.#publishOptions());
			}
		} catch (error) {
			this.logger?.debug('ContractsAnchor', 'Could not recover a pending block on', contract, error);
		}
		const block = await this.#client.client.getHeadBlock(contract);
		const head = block === null ? null : { hash: block.hash, date: block.date };
		this.#heads.set(contract, head);
		return(head);
	}

	/**
	 * Make a submission's blocks final: a staple of their own, on the
	 * callers' chains, before anything runs. Blocks their callers published
	 * are final already.
	 */
	async #commit(submission: Submission): Promise<void> {
		try {
			await this.#vote([...submission.unpublished], { payFees: true });
		} catch (error) {
			// The staple may have landed even though the reply was lost.
			const [first] = submission.unpublished;
			if (first === undefined || await this.#client.client.getBlock(first.hash).catch(() => null) === null) {
				throw(Errors.CallFailed.isInstance(error) ? error : new Errors.CallFailed({ kind: 'refused' }, `Representatives refused the call's block: ${errorMessage(error)}`));
			}
		}
	}

	/**
	 * The take of a final call's funds for its contract, dated `date`: the
	 * one block of the call's escrow account, which goes in the staple that
	 * runs the call. `null` for a call with no funds.
	 */
	async #take(call: Call, date: Date): Promise<KeetaNetBlock | null> {
		const { block, operationIndex } = call;
		const escrow = KeetaNet.lib.Contract.escrowAddress(block.account, block.previous, operationIndex);
		const memo = KeetaNet.lib.Contract.escrowMemo(block.hash, operationIndex);
		const contract = KeetaNet.lib.Account.fromPublicKeyString(call.contract);
		const operations = block.operations.flatMap((operation): BlockJSONOperations[] => (operation.type === OperationType.SEND && operation.to.comparePublicKey(escrow) ? [{ type: OperationType.SEND, to: contract, token: operation.token, amount: operation.amount, external: memo }] : []));
		if (operations.length === 0) {
			return(null);
		}
		return(await new KeetaNet.lib.Block.Builder({
			account: escrow,
			signer: this.sequencer.assertAccount(),
			previous: KeetaNet.lib.Block.NO_PREVIOUS,
			network: this.#client.network,
			date,
			operations
		}).seal());
	}

	/** Make each submission's blocks final, rejecting those that cannot be; the rest, in order. */
	async #commitAll(batch: Submission[]): Promise<Submission[]> {
		const committed = await Promise.all(batch.map(async (submission) => {
			if (submission.committed === true) {
				return(submission);
			}
			try {
				await this.#commit(submission);
				submission.committed = true;
				return(submission);
			} catch (error) {
				submission.reject(error);
				return(null);
			}
		}));
		return(committed.filter((submission) => submission !== null));
	}

	/** Run one batch of submissions, publish it, deliver its payouts, and settle each submission. */
	async #publish(batch: Submission[]): Promise<void> {
		const ready = await this.#commitAll(batch);
		if (ready.length === 0) {
			return;
		}

		const calls = new Map<string, Call[]>();
		for (const submission of ready) {
			for (const contract of submission.contracts) {
				calls.set(contract, calls.get(contract) ?? []);
			}
			for (const call of submission.calls) {
				calls.get(call.contract)?.push(call);
			}
		}

		await this.#waitForChains([...calls.keys()]);

		/*
		 * Representatives take the blocks in one order only: the takes of
		 * the calls' funds, in the order the calls run, then the ordering of
		 * the contract called (listing its calls in the order they were
		 * submitted), then the pins of the contracts whose state the calls
		 * list, by address.
		 */
		const called = ready[0]?.contract;
		const contracts = [...calls.keys()].sort((a, b) => (a === called ? -1 : b === called ? 1 : a < b ? -1 : a > b ? 1 : 0));

		/*
		 * Contracts see their order block's date as the time, and
		 * representatives refuse an ordering dated before the previous
		 * block on the chain: never date one earlier than that, even if
		 * this clock lags the one that signed it.
		 */
		const now = Date.now();
		const orders: KeetaNetBlock[] = [];
		for (const contract of contracts) {
			const ordered = calls.get(contract) ?? [];
			const references = ordered.map((call) => ({ block: call.block.hash, operationIndex: call.operationIndex }));
			if (references.length > MAX_CALLS_PER_ORDER) {
				throw(new Errors.CallFailed({ kind: 'refused' }, `An ordering runs ${MAX_CALLS_PER_ORDER} calls at most`));
			}
			const revision = await this.#revision(contract);
			const previous = await this.#head(contract);
			const previousDate = previous?.date.valueOf() ?? now;
			if (previousDate > now) {
				this.logger?.warn('ContractsAnchor', `${contract}'s last ordering is dated ${previousDate - now}ms ahead of this clock; dating the next one the same`);
			}
			orders.push(await new KeetaNet.lib.Block.Builder({
				account: KeetaNet.lib.Account.fromPublicKeyString(contract),
				signer: this.sequencer.assertAccount(),
				previous: previous?.hash ?? KeetaNet.lib.Block.NO_PREVIOUS,
				network: this.#client.network,
				date: new Date(Math.max(now, previousDate)),
				operations: [{ type: OperationType.CONTRACT_ORDER, calls: references, revision }]
			}).seal());
		}

		const takes: KeetaNetBlock[] = [];
		for (const call of called === undefined ? [] : calls.get(called) ?? []) {
			const take = await this.#take(call, new Date(now));
			if (take !== null) {
				takes.push(take);
			}
		}

		let voteStaple: KeetaNetVoteStaple;
		try {
			voteStaple = await this.#vote([...takes, ...orders], { holdsContracts: true });
		} catch (error) {
			// The staple may have landed even though the reply was lost.
			const [first] = orders;
			const landed = first === undefined ? null : await this.#client.client.getVoteStaple(first.hash).catch(() => null);
			if (landed === null) {
				for (const contract of calls.keys()) {
					this.#heads.delete(contract);
				}
				throw(Errors.CallFailed.isInstance(error) ? error : new Errors.CallFailed({ kind: 'refused' }, errorMessage(error)));
			}
			voteStaple = landed;
		}

		for (const order of orders) {
			this.#heads.set(order.account.publicKeyString.get(), { hash: order.hash, date: order.date });
		}
		await this.#deliver(voteStaple);
		this.#settle(ready, voteStaple);
	}

	/**
	 * Deliver what a staple's calls paid anyone outside it: everything that
	 * waits in each holding account they paid into, each in a staple of its
	 * own. One the token's permissions refuse is left for its payee to
	 * collect, once let in.
	 */
	async #deliver(voteStaple: KeetaNetVoteStaple): Promise<void> {
		const der = voteStaple.votes[0]?.contractOutcomes;
		const outcomes = der === undefined ? [] : KeetaNet.lib.Contract.Outcomes.fromDER(der).calls;
		const holdings = new Map<string, { contract: KeetaNetAccount; payee: KeetaNetAccount; token: KeetaNetAccount; }>();
		for (const outcome of outcomes) {
			for (const effect of outcome.effects) {
				if (effect.kind === 'payout') {
					holdings.set(KeetaNet.lib.Contract.holdingAddress(effect.contract, effect.payee, effect.token).publicKeyString.get(), effect);
				}
			}
		}

		for (const [address, { contract, payee, token }] of holdings) {
			try {
				const holding = KeetaNet.lib.Account.fromPublicKeyString(address);
				const tokenAddress = token.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
				const amount = await this.#client.client.getBalance(holding, tokenAddress);
				if (amount <= 0n) {
					continue;
				}
				const head = await this.#client.client.getHeadBlock(holding);
				const delivery = await new KeetaNet.lib.Block.Builder({
					account: holding,
					signer: this.sequencer.assertAccount(),
					previous: head?.hash ?? KeetaNet.lib.Block.NO_PREVIOUS,
					network: this.#client.network,
					operations: [{ type: OperationType.SEND, to: payee, token: tokenAddress, amount, external: KeetaNet.lib.Contract.holdingMemo(contract) }]
				}).seal();
				await this.#vote([delivery], { payFees: true });
			} catch (error) {
				this.logger?.warn('ContractsAnchor', `Could not deliver from ${address}; it waits for its payee to collect it`, error);
			}
		}
	}

	/** Wait until no temporary votes from a failed ordering hold any of these contract chains. */
	async #waitForChains(contracts: string[]): Promise<void> {
		const until = Math.max(0, ...contracts.map((contract) => this.#heldUntil.get(contract) ?? 0));
		if (until > Date.now()) {
			this.logger?.debug('ContractsAnchor', `Waiting ${until - Date.now()}ms for temporary votes holding a contract chain to expire`);
			await sleep(until - Date.now());
		}
		for (const contract of contracts) {
			if ((this.#heldUntil.get(contract) ?? 0) <= Date.now()) {
				this.#heldUntil.delete(contract);
			}
		}
	}

	/**
	 * Ask every representative with `ask`, then ask again those that are
	 * behind, until they answer or `catchUpMs` passes. `ask` gets the
	 * representatives to ask (all of them, at first). Answers given are
	 * kept, since a representative that has voted would refuse to vote
	 * again. Whether the answers are enough is for the representatives to
	 * judge: one gives a permanent vote only for temporary votes that hold a
	 * quorum, and accepts a staple only with permanent votes that hold one.
	 */
	async #askAll<T>(ask: (reps: KeetaNetRepresentative[] | undefined) => Promise<Answer<T>[]>): Promise<Answer<T>[]> {
		const client = this.#client.client;
		const deadline = Date.now() + this.#catchUpMs;
		const answers = new Map<string, Answer<T>>();
		let pending: KeetaNetRepresentative[] | undefined;

		for (;;) {
			for (const answer of await ask(pending)) {
				answers.set(answer.representative.publicKeyString.get(), answer);
			}
			const behind = new Set([...answers.values()].filter((answer) => answer.result === null && isBehind(answer.error)).map((answer) => answer.representative.publicKeyString.get()));
			if (behind.size === 0 || Date.now() >= deadline) {
				return([...answers.values()]);
			}
			pending = client.representatives.filter((rep) => behind.has(rep.key.publicKeyString.get()));
			await sleep(RETRY_INTERVAL_MS);
		}
	}

	/**
	 * A dry run of the votes: one representative's quote, which on contract
	 * calls carries their outcome. Calls run the same on every
	 * representative that is up to date, so one is enough; a call it
	 * refuses never gets a vote. The heaviest representative that answers
	 * is used, waiting for one that is behind and skipping one out of reach.
	 */
	async #dryRun(blocks: KeetaNetBlock[]): Promise<void> {
		const client = this.#client.client;
		const reps = [...client.representatives].sort((a, b) => ((a.weight ?? 0n) < (b.weight ?? 0n) ? 1 : -1));
		const unanswered: Answer<unknown>[] = [];
		for (const rep of reps) {
			const answers = await this.#askAll((pending) => client.quoteEach(blocks, pending ?? [rep]));
			if (answers.some((answer) => answer.result !== null)) {
				return;
			}
			const refusal = answers.find((answer) => errorCode(answer.error) !== undefined && !isBehind(answer.error));
			if (refusal !== undefined) {
				throw(new Errors.CallFailed({ kind: 'refused' }, `Representatives refused the quote: ${errorMessage(refusal.error)}`));
			}
			unanswered.push(...answers);
		}
		throw(new Errors.CallFailed({ kind: 'refused' }, `No representative quoted the staple: ${unanswered.length === 0 ? 'there are none' : refusalReason(unanswered)}`));
	}

	/**
	 * Get a staple voted on and published: callers' blocks (`payFees`: the
	 * sequencer pays the network's vote fees, if any), the orderings that
	 * run their calls (`holdsContracts`), or a delivery.
	 *
	 * 1. A dry run ({@link #dryRun}): it holds nothing, so a staple the
	 *    representatives would refuse never gets a vote at all.
	 * 2. Temporary votes on exactly these blocks from every representative,
	 *    asking again those that are behind. A competing ordering is never
	 *    built while any of them is live.
	 * 3. The fee block, if the votes ask for fees; permanent votes.
	 *    Representatives vote on a staple that runs calls for nothing, so it
	 *    takes no fee block.
	 * 4. Publish to every representative, so that none falls behind.
	 *
	 * Nothing but this sequencer's blocks is in a staple of orderings, and
	 * nothing outside them changes what the calls do, so representatives
	 * that are up to date agree. If the votes still fall short
	 * (representatives out of reach), those given hold the contract chains
	 * until they expire, and later calls to those contracts wait for that.
	 */
	async #vote(blocks: KeetaNetBlock[], options: { payFees?: boolean; holdsContracts?: boolean; } = {}): Promise<KeetaNetVoteStaple> {
		if (options.payFees !== true) {
			return(await this.#voteNow(blocks, options));
		}
		// A fee block extends the sequencer's own chain, so staples that may pay fees are voted on one at a time.
		const turn = this.#feeTurn.then(async () => await this.#voteNow(blocks, options));
		this.#feeTurn = turn.catch(() => undefined);
		return(await turn);
	}

	async #voteNow(blocks: KeetaNetBlock[], options: { payFees?: boolean; holdsContracts?: boolean; }): Promise<KeetaNetVoteStaple> {
		const client = this.#client.client;
		const staple = blocks.map((block) => block.hash.toString().slice(0, 12)).join(',');
		this.logger?.debug('ContractsAnchor', `dry run of ${staple}`);
		await this.#dryRun(blocks);
		this.logger?.debug('ContractsAnchor', `temporary votes for ${staple}`);

		const temporaryAnswers = await this.#askAll((reps) => client.voteEach(blocks, undefined, reps));
		let permanent: KeetaNetVote[];
		try {
			const temporary = agreeing(temporaryAnswers);
			if (temporary.length === 0) {
				throw(new Errors.CallFailed({ kind: 'refused' }, `Representatives refused the vote: ${refusalReason(temporaryAnswers)}`));
			}

			const generateFeeBlock = this.#client.config.generateFeeBlock;
			if (options.payFees === true && client.votesRequireFees(temporary)) {
				if (generateFeeBlock === undefined) {
					throw(new Error('The votes ask for fees, and the sequencer cannot pay them'));
				}
				blocks.push(await generateFeeBlock(KeetaNet.lib.Vote.Staple.fromVotesAndBlocks(temporary, blocks)));
			}
			this.logger?.debug('ContractsAnchor', `permanent votes for ${staple}`);
			const permanentAnswers = await this.#askAll((reps) => client.voteEach(blocks, temporary, reps));
			permanent = agreeing(permanentAnswers);
			if (permanent.length === 0) {
				// A refused temporary vote says why better than the permanent refusals it caused.
				throw(new Errors.CallFailed({ kind: 'refused' }, `Representatives refused the vote: ${refusalReason(temporaryAnswers, permanentAnswers)}`));
			}
		} catch (error) {
			const expiries = temporaryAnswers.flatMap((answer) => (answer.result === null ? [] : [answer.result.validityTo.valueOf()]));
			if (options.holdsContracts === true && expiries.length > 0) {
				// The votes given hold these chains until they expire, slop included.
				const until = Math.max(...expiries) + VOTE_EXPIRY_SLOP_MS + 1_000;
				for (const block of blocks) {
					this.#heldUntil.set(block.account.publicKeyString.get(), until);
				}
			}
			throw(error);
		}
		this.logger?.debug('ContractsAnchor', `publishing ${staple}`);

		const voteStaple = KeetaNet.lib.Vote.Staple.fromVotesAndBlocks(permanent, blocks);
		const { publish } = await client.transmitStaple(voteStaple, client.representatives);
		if (!publish) {
			throw(new Error('The network did not accept the staple'));
		}
		this.logger?.debug('ContractsAnchor', `published ${staple}`);

		return(voteStaple);
	}

	/**
	 * Give each submission the outcome of its calls, from the staple's
	 * votes: the writes to the contracts' own state (not the
	 * representatives' bookkeeping of them).
	 */
	#settle(batch: Submission[], voteStaple: KeetaNetVoteStaple): void {
		const der = voteStaple.votes[0]?.contractOutcomes;
		const outcomes = der === undefined ? [] : KeetaNet.lib.Contract.Outcomes.fromDER(der).calls;
		const blockHashes = voteStaple.blocks.map((block) => block.hash.toString().toLowerCase());
		const chains = new Set(voteStaple.blocks.map((block) => block.account.publicKeyString.get()));

		for (const submission of batch) {
			const contracts = new Map(submission.calls.map((call) => [`${call.block.hash.toString().toLowerCase()}/${call.operationIndex}`, call.contract]));
			const results: KeetaContractsAnchorCallOutcome[] = [];
			for (const outcome of outcomes) {
				const block = outcome.block.toString().toLowerCase();
				const contract = contracts.get(`${block}/${outcome.operationIndex}`);
				if (contract === undefined) {
					continue;
				}
				results.push({
					block,
					operationIndex: outcome.operationIndex,
					contract,
					gasUsed: outcome.gasUsed.toString(),
					returnData: outcome.returnData.toString('base64'),
					writes: outcome.writes.filter((write) => chains.has(write.owner.publicKeyString.get())).map((write) => ({ owner: write.owner.publicKeyString.get(), id: write.id.toString('hex'), version: write.version.toString() })),
					...(outcome.failure === undefined ? {} : { failure: { kind: outcome.failure.kind, message: outcome.failure.message }})
				});
			}
			submission.resolve({ blocks: blockHashes, calls: results });
		}
	}

	protected async initRoutes(config: KeetaAnchorContractsServerConfig): Promise<KeetaAnchorHTTPServer.Routes> {
		const routes: KeetaAnchorHTTPServer.Routes = {
			...(await super.initRoutes(config)),
			...this.routes
		};

		routes['POST /api/submit'] = async (_params, body) => {
			const raw = assertKeetaContractsAnchorSubmitRequestJSON(body);
			const result = await this.#submit(await this.#parse(raw.blocks));
			return(json({ ok: true, ...result }));
		};

		return(routes);
	}

	protected async buildServiceMetadata(): Promise<ContractsServiceMetadata> {
		const acceptedIssuerDNs = this.acceptedIssuerDNs();

		const fee = this.#fee;
		return({
			sequencer: this.#sequencerAddress,
			...(fee !== undefined ? { fee: { token: fee.token.publicKeyString.get(), perCall: fee.perCall.toString(), perGas: fee.perGas.toString(), final: { perCall: fee.final.perCall.toString(), perGas: fee.final.perGas.toString() }}} : {}),
			operations: {
				submit: (new URL('/api/submit', this.url)).toString()
			},
			...(acceptedIssuerDNs !== undefined && { acceptedIssuerDNs })
		});
	}
}
