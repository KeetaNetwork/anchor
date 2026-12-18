// cspell:ignore nosniff
/**
 * The shielded pool relayer: a service that submits other people's private
 * transfers and withdrawals from its own account, so that no user account
 * signs, or pays for, a block that spends from the pool.
 *
 * ```text
 * GET  /api/relayer/info
 *     The relayer's address, its fees for each pool it serves, the gas
 *     limit it sets, the expiry window it takes and the proof system's
 *     CONFIG_HASH.
 * POST /api/relayer/submit  { pool, data }
 *     `data` is a spend instruction (./shielded-pool.ts) in base64, whose
 *     proof binds this relayer and at least its fee. The relayer checks
 *     everything the pool would (terms, root, nullifiers, the proof), signs
 *     the call on its own account and has the pool's sequencer run it.
 *     200 { ok, block, blocks, gasUsed }, or { ok: false, code, error,
 *     retryable }.
 * ```
 *
 * It checks proofs with the shielded WASM package (node-rs
 * keetanetwork-shielded-wasm, its Node.js build), which it is given: see
 * {@link loadShieldedWasm}. The relayer pays for every call it submits, so
 * it refuses any spend the pool would refuse, and it cannot change a spend
 * it is given, since the proof binds the recipient, amount, fee, relayer and
 * expiry. Nothing about a client (address, headers, timing) is read or
 * logged. `keeta-contract relayer` (./cli.ts) runs one.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { Logger } from '../../lib/log/index.js';
import { Buffer } from '../../lib/utils/buffer.js';
import type KeetaContractsAnchorClient from './client.js';
import { KeetaContractsAnchorProvider } from './client.js';
import type { ContractInstruction } from './common.js';
import { Errors, feeScheduleOf } from './common.js';
import { CONFIG_HASH, KeetaShieldedPoolClient, MAX_PROOF_LENGTH, SPEND_HEADER_LENGTH, hasRoot, parseConfig, parseInstruction, poolAccounts, poolAddress, poolId, poolIds } from './shielded-pool.js';
import type { ShieldedPoolConfig, ShieldedPoolSpend } from './shielded-pool.js';

/** What a relayer uses unless told otherwise. */
export const RELAYER_DEFAULTS: {
	readonly port: number;
	/** Enough for a spend (about 2.05 million) with room for the verifier to grow, under the network's 10 million */
	readonly gasLimit: bigint;
	/**
	 * How far ahead of now a spend's expiry may be. The sequencer takes a
	 * call only with six minutes left to run (block date tolerance plus its
	 * run allowance), so the least is above that.
	 */
	readonly expiryWindowMs: { readonly min: number; readonly max: number; };
} = {
	port: 3095,
	gasLimit: 8_500_000n,
	expiryWindowMs: { min: 420_000, max: 900_000 }
};

// #region The proof system

/** The shielded WASM package's calls the relayer makes. */
export interface ShieldedWasm {
	version(): string;
	configHash(): Uint8Array;
	/** The 64 public values (256 bytes) of a spend instruction for the pool with this id */
	spendPublicValues(data: Uint8Array, poolId: Uint8Array): Uint8Array;
	verifySpend(publicValues: Uint8Array, proof: Uint8Array): boolean;
}

function isShieldedWasm(value: unknown): value is ShieldedWasm {
	return(typeof value === 'object' && value !== null && [ 'version', 'configHash', 'spendPublicValues', 'verifySpend' ].every(function(name) {
		return(typeof Reflect.get(value, name) === 'function');
	}));
}

/**
 * The module, once it has the relayer's calls and proves under this
 * package's {@link CONFIG_HASH}: a relayer whose proof system differed from
 * the pool's verifier would pay for calls the pool refuses.
 */
export function checkShieldedWasm(module: unknown): ShieldedWasm {
	if (!isShieldedWasm(module)) {
		throw(new Error('The shielded WASM package lacks the calls the relayer makes'));
	}
	const configHash = Buffer.from(module.configHash()).toString('hex');
	if (configHash !== CONFIG_HASH) {
		throw(new Error(`The shielded WASM package proves under configuration ${configHash}, not ${CONFIG_HASH}`));
	}

	return(module);
}

/**
 * Load the shielded WASM package's Node.js build from `path`: its
 * `keetanetwork_shielded_wasm.js`, which node-rs writes to
 * `keetanetwork-shielded/wasm/pkg-node/` (`make -C keetanetwork-shielded
 * wasm`). Pin its files first, if the relayer should take no other build.
 */
export function loadShieldedWasm(path: string): ShieldedWasm {
	return(checkShieldedWasm(createRequire(import.meta.url)(path)));
}

// #endregion

// #region Checking a spend

export type RelayerErrorCode =
	'BAD_REQUEST' |
	'UNKNOWN_POOL' |
	'WRONG_RELAYER' |
	'FEE_TOO_LOW' |
	'EXPIRY_OUT_OF_RANGE' |
	'UNKNOWN_ROOT' |
	'NULLIFIER_SPENT' |
	'PROOF_REJECTED' |
	'CALL_FAILED' |
	'SEQUENCER_UNAVAILABLE';

const STATUS: { readonly [code in RelayerErrorCode]: number } = {
	BAD_REQUEST: 400,
	UNKNOWN_POOL: 404,
	WRONG_RELAYER: 400,
	FEE_TOO_LOW: 400,
	EXPIRY_OUT_OF_RANGE: 400,
	UNKNOWN_ROOT: 409,
	NULLIFIER_SPENT: 409,
	PROOF_REJECTED: 400,
	CALL_FAILED: 422,
	SEQUENCER_UNAVAILABLE: 503
};

/** A refused submission, as the client sees it. */
export class RelayerError extends Error {
	readonly code: RelayerErrorCode;
	readonly status: number;
	readonly retryable: boolean;

	constructor(code: RelayerErrorCode, message: string) {
		super(message);
		this.name = 'RelayerError';
		this.code = code;
		this.status = STATUS[code];
		this.retryable = code === 'SEQUENCER_UNAVAILABLE';
	}
}

/** The longest body a submission can have: a whole call's data in base64, and the pool. */
export const MAX_BODY_BYTES: number = 128 * 1024;

export interface SubmitRequest {
	readonly pool: string;
	readonly data: Buffer;
}

/** `{ pool, data }`, with `data` the spend instruction in canonical base64. */
export function parseSubmitRequest(body: unknown): SubmitRequest {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		throw(new RelayerError('BAD_REQUEST', 'The body is a JSON object { pool, data }'));
	}
	const pool: unknown = Reflect.get(body, 'pool');
	const data: unknown = Reflect.get(body, 'data');
	if (typeof pool !== 'string' || typeof data !== 'string') {
		throw(new RelayerError('BAD_REQUEST', 'The body is a JSON object { pool, data }'));
	}

	const bytes = Buffer.from(data, 'base64');
	if (bytes.toString('base64') !== data) {
		throw(new RelayerError('BAD_REQUEST', 'data must be standard base64'));
	}
	if (bytes.length <= SPEND_HEADER_LENGTH || bytes.length > SPEND_HEADER_LENGTH + MAX_PROOF_LENGTH) {
		throw(new RelayerError('BAD_REQUEST', `A spend instruction is ${SPEND_HEADER_LENGTH + 1} to ${SPEND_HEADER_LENGTH + MAX_PROOF_LENGTH} bytes`));
	}

	return({ pool, data: bytes });
}

/** Reads the state of the pools: the representatives' contract state routes. */
export type PoolStateReader = Pick<KeetaContractsAnchorClient, 'getContract' | 'getState' | 'listEvents' | 'refund'>;

/** A pool the relayer serves, once its config was read and checked. */
export interface ServedPool {
	readonly pool: string;
	readonly reader: KeetaShieldedPoolClient;
	readonly config: ShieldedPoolConfig;
	/** As the pool's config holds it, and as recomputed from its network, address and salt */
	readonly poolId: Buffer;
}

function unavailable(): RelayerError {
	return(new RelayerError('SEQUENCER_UNAVAILABLE', 'The network could not be read; try again shortly'));
}

/**
 * The configured pools. A pool's config is read once it is initialized and
 * then kept: its token, unit, network and id never change.
 */
export class ServedPools {
	readonly #pools: readonly string[];
	readonly #network: bigint;
	readonly #reader: PoolStateReader;
	readonly #logger: Logger | undefined;
	readonly #loaded = new Map<string, Promise<ServedPool>>();

	constructor(options: { pools: readonly string[]; network: bigint; reader: PoolStateReader; logger?: Logger | undefined }) {
		this.#pools = options.pools;
		this.#network = options.network;
		this.#reader = options.reader;
		this.#logger = options.logger;
	}

	get addresses(): readonly string[] {
		return(this.#pools);
	}

	async #load(pool: string): Promise<ServedPool> {
		let contract: Awaited<ReturnType<PoolStateReader['getContract']>>;
		let data: Buffer | null;
		try {
			contract = await this.#reader.getContract(pool);
			data = (await this.#reader.getState(pool, poolIds.config)).data;
		} catch {
			throw(unavailable());
		}
		if (contract === null) {
			throw(new RelayerError('UNKNOWN_POOL', `${pool} is not a contract`));
		}
		/* An admin could replace the code that holds every deposit; a null admin can never be set again. */
		if (contract.admin !== null) {
			this.#logger?.warn('ShieldedRelayer', `Not serving ${pool}: it has an admin`);
			throw(new RelayerError('UNKNOWN_POOL', `The pool ${pool} has an admin that can replace its code`));
		}
		if (data === null) {
			throw(new RelayerError('UNKNOWN_POOL', `The pool ${pool} is not initialized`));
		}
		let config: ShieldedPoolConfig;
		try {
			config = parseConfig(data);
		} catch {
			throw(new RelayerError('UNKNOWN_POOL', `${pool} does not hold a shielded pool config`));
		}
		const expected = poolId(this.#network, pool, config.salt);
		if (config.networkId !== this.#network || expected.toString('hex') !== config.poolId) {
			this.#logger?.warn('ShieldedRelayer', `Not serving ${pool}: its config is for another network or pool`);
			throw(new RelayerError('UNKNOWN_POOL', `The pool ${pool} is configured for another network`));
		}

		return({ pool, reader: new KeetaShieldedPoolClient(this.#reader, pool), config, poolId: expected });
	}

	/** The pool, if it is served and initialized; refused with UNKNOWN_POOL otherwise. */
	async get(pool: string): Promise<ServedPool> {
		if (!this.#pools.includes(pool)) {
			throw(new RelayerError('UNKNOWN_POOL', 'This relayer does not serve that pool'));
		}
		let loading = this.#loaded.get(pool);
		if (loading === undefined) {
			loading = this.#load(pool);
			this.#loaded.set(pool, loading);
			/* Not initialized yet, or the network was unreachable: read it again next time. */
			loading.catch(() => {
				this.#loaded.delete(pool);
			});
		}

		return(await loading);
	}

	/** The pools that are ready, in configured order. */
	async ready(): Promise<ServedPool[]> {
		const settled = await Promise.allSettled(this.#pools.map(async (pool) => {
			return(await this.get(pool));
		}));

		return(settled.flatMap(function(result) {
			return(result.status === 'fulfilled' ? [ result.value ] : []);
		}));
	}
}

export interface SpendPolicy {
	/** The relayer's own address (`keeta_`): the spend must name it */
	readonly relayer: string;
	readonly fees: { readonly transfer: bigint; readonly withdraw: bigint };
	readonly expiryWindowMs: { readonly min: number; readonly max: number };
	readonly now?: () => number;
}

/** A spend that passed every check, as the relayer will call the pool with it. */
export interface CheckedSpend {
	readonly served: ServedPool;
	readonly spend: ShieldedPoolSpend;
	readonly instruction: ContractInstruction;
	readonly validUntil: Date;
}

function decode(data: Buffer): ShieldedPoolSpend {
	const op = data[0];
	if (op !== 0x02 && op !== 0x03) {
		throw(new RelayerError('BAD_REQUEST', 'Only transfers and withdraws are relayed'));
	}
	try {
		const parsed = parseInstruction(data);
		if (parsed.op !== 'transfer' && parsed.op !== 'withdraw') {
			throw(new Error('Not a spend'));
		}
		return(parsed);
	} catch (error) {
		throw(new RelayerError('BAD_REQUEST', `Bad spend instruction: ${error instanceof Error ? error.message : String(error)}`));
	}
}

function checkTerms(spend: ShieldedPoolSpend, policy: SpendPolicy): void {
	if (spend.relayer !== policy.relayer) {
		throw(new RelayerError('WRONG_RELAYER', 'The spend does not name this relayer'));
	}
	const quote = policy.fees[spend.op];
	if (spend.fee < quote) {
		throw(new RelayerError('FEE_TOO_LOW', `This relayer takes a ${spend.op} for at least ${quote} pool units`));
	}
	const now = BigInt((policy.now ?? Date.now)());
	if (spend.expiryMs < now + BigInt(policy.expiryWindowMs.min) || spend.expiryMs > now + BigInt(policy.expiryWindowMs.max)) {
		throw(new RelayerError('EXPIRY_OUT_OF_RANGE', `The expiry must be ${policy.expiryWindowMs.min} to ${policy.expiryWindowMs.max} ms from now`));
	}
}

/**
 * The checks on the pool's current state: the anchor is in the ring of
 * recent roots and neither nullifier is spent. Run again right before the
 * relayer signs, as another call may have landed meanwhile.
 */
export async function checkPoolState(served: ServedPool, spend: ShieldedPoolSpend): Promise<void> {
	const [ nf0, nf1 ] = spend.nullifiers;
	if (nf0 === nf1 || [ nf0, nf1 ].some((nf) => nf === poolIds.config || nf === poolIds.tree)) {
		throw(new RelayerError('BAD_REQUEST', 'The spend\'s nullifiers must differ from each other and from the pool\'s accounts'));
	}

	let rootKnown: boolean;
	let spent: boolean[];
	try {
		const tree = await served.reader.tree();
		rootKnown = tree !== null && hasRoot(tree, spend.root);
		spent = rootKnown ? await Promise.all([ served.reader.isSpent(nf0), served.reader.isSpent(nf1) ]) : [];
	} catch {
		throw(unavailable());
	}
	if (!rootKnown) {
		throw(new RelayerError('UNKNOWN_ROOT', 'The spend\'s anchor is not among the pool\'s recent roots'));
	}
	if (spent.includes(true)) {
		throw(new RelayerError('NULLIFIER_SPENT', 'A note the spend uses is already spent'));
	}
}

function checkProof(wasm: ShieldedWasm, served: ServedPool, data: Buffer, spend: ShieldedPoolSpend): void {
	let valid: boolean;
	try {
		valid = wasm.verifySpend(wasm.spendPublicValues(data, served.poolId), spend.proof);
	} catch {
		valid = false;
	}
	if (!valid) {
		throw(new RelayerError('PROOF_REJECTED', 'The proof does not verify for this spend and pool'));
	}
}

/** Every check, in order; the first failure is the answer. */
export async function checkSpend(request: SubmitRequest, pools: ServedPools, policy: SpendPolicy, wasm: ShieldedWasm): Promise<CheckedSpend> {
	const served = await pools.get(request.pool);
	const spend = decode(request.data);
	checkTerms(spend, policy);
	await checkPoolState(served, spend);
	checkProof(wasm, served, request.data, spend);

	return({
		served,
		spend,
		instruction: {
			contract: served.pool,
			accounts: poolAccounts(served.pool, spend.op, spend.nullifiers, served.config.verifier),
			data: request.data.toString('base64')
		},
		/* A block carries whole seconds: the call may run until the expiry's second, never after the expiry */
		validUntil: new Date(Number(spend.expiryMs - (spend.expiryMs % 1000n)))
	});
}

// #endregion

// #region Submitting a spend

export interface RelayedCall {
	readonly instruction: ContractInstruction;
	readonly gasLimit: bigint;
	readonly validUntil: Date;
}

export interface Submission {
	/** The relayer's block carrying the call */
	readonly block: string;
	/** The staple's blocks */
	readonly blocks: string[];
	readonly gasUsed: bigint;
}

/** The sequencer at `url`, from its service metadata: its account, its fee, and where it takes calls. */
async function sequencerAt(url: string, contracts: KeetaContractsAnchorClient): Promise<KeetaContractsAnchorProvider> {
	const response = await fetch(new URL('/serviceMetadata', url), { headers: { Accept: 'application/json' }});
	const metadata: unknown = await response.json();
	const field = function(value: unknown, name: string): unknown {
		return(typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined);
	};
	const sequencer = field(metadata, 'sequencer');
	const submit = field(field(metadata, 'operations'), 'submit');
	if (!response.ok || typeof sequencer !== 'string' || typeof submit !== 'string') {
		throw(new Error('The sequencer gave no service metadata'));
	}

	return(new KeetaContractsAnchorProvider(url, { sequencer, fee: feeScheduleOf(field(metadata, 'fee')), operations: { submit }}, contracts));
}

/**
 * The sequencer's answer as the client sees it: a sequencer that is down,
 * not leading or full is worth trying again; a block it refused is not.
 */
function sequencerFailure(error: unknown): RelayerError {
	if (Errors.CallFailed.isInstance(error)) {
		if (error.kind === 'refused' || error.retryable) {
			return(new RelayerError('SEQUENCER_UNAVAILABLE', `The sequencer could not run the call now: ${error.message}`));
		}
		return(new RelayerError('CALL_FAILED', error.message));
	}
	if (error instanceof Error && 'retryable' in error && error.retryable === false && !(error instanceof TypeError)) {
		return(new RelayerError('CALL_FAILED', error.message));
	}

	return(new RelayerError('SEQUENCER_UNAVAILABLE', 'The sequencer could not be reached; try again shortly'));
}

export class RelayerSubmitter {
	readonly #contracts: KeetaContractsAnchorClient;
	readonly #sequencer: string | KeetaContractsAnchorProvider;
	#metadata: Promise<KeetaContractsAnchorProvider> | undefined;
	#queue: Promise<unknown> = Promise.resolve();

	/**
	 * `contracts` signs as the relayer's account. `sequencer` is the one the
	 * pools name: a provider, or its URL, whose service metadata is read on
	 * first use (and again after a failure).
	 */
	constructor(contracts: KeetaContractsAnchorClient, sequencer: string | KeetaContractsAnchorProvider) {
		this.#contracts = contracts;
		this.#sequencer = sequencer;
	}

	async #provider(): Promise<KeetaContractsAnchorProvider> {
		const sequencer = this.#sequencer;
		if (typeof sequencer !== 'string') {
			return(sequencer);
		}
		this.#metadata ??= sequencerAt(sequencer, this.#contracts);
		try {
			return(await this.#metadata);
		} catch {
			this.#metadata = undefined;
			throw(new RelayerError('SEQUENCER_UNAVAILABLE', 'The sequencer could not be reached; try again shortly'));
		}
	}

	/**
	 * Sign and submit the call, after `ready` (run in turn with the
	 * account's other blocks, right before signing), and wait for its
	 * outcome.
	 */
	async submit(call: RelayedCall, ready: () => Promise<void>): Promise<Submission> {
		const provider = await this.#provider();

		const turn = this.#queue.then(async () => {
			await ready();
			const fee = provider.feeFor(call.gasLimit);
			const block = await this.#contracts.callBlock({
				instruction: call.instruction,
				gasLimit: call.gasLimit,
				validUntil: call.validUntil,
				...(fee === undefined ? {} : { fee })
			});

			let result: Awaited<ReturnType<KeetaContractsAnchorProvider['submit']>>;
			try {
				result = await provider.submit([ block ]);
			} catch (error) {
				throw(sequencerFailure(error));
			}

			const hash = block.hash.toString().toLowerCase();
			const outcome = result.calls.find(function(call) {
				return(call.block === hash);
			});
			if (outcome === undefined) {
				throw(new RelayerError('CALL_FAILED', 'The sequencer did not report the call\'s outcome'));
			}
			if (outcome.failure !== undefined) {
				throw(new RelayerError('CALL_FAILED', outcome.failure.message));
			}

			return({ block: outcome.block, blocks: result.blocks, gasUsed: BigInt(outcome.gasUsed) });
		});
		this.#queue = turn.catch(function() {
			/* The next block is signed on whatever head the network has */
		});

		return(await turn);
	}
}

// #endregion

// #region The HTTP API

export const RELAYER_API_VERSION = 1;

const HEADERS: { readonly [name: string]: string } = {
	'Content-Type': 'application/json',
	'Cache-Control': 'no-store',
	'Access-Control-Allow-Origin': '*',
	'X-Content-Type-Options': 'nosniff'
};

export interface RelayerServerOptions {
	/** The relayer's own address (`keeta_`), which signs and is paid the fees */
	readonly relayer: string;
	readonly network: bigint;
	readonly pools: ServedPools;
	readonly policy: Omit<SpendPolicy, 'relayer'>;
	readonly gasLimit: bigint;
	readonly wasm: ShieldedWasm;
	readonly submitter: Pick<RelayerSubmitter, 'submit'>;
	readonly port?: number;
	readonly host?: string;
	readonly logger?: Logger | undefined;
}

class BodyTooLarge extends Error {}

async function readBody(request: IncomingMessage): Promise<Buffer> {
	const declared = Number(request.headers['content-length'] ?? '0');
	if (declared > MAX_BODY_BYTES) {
		request.resume();
		throw(new BodyTooLarge());
	}

	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of request) {
		if (!(chunk instanceof Buffer)) {
			continue;
		}
		length += chunk.length;
		if (length > MAX_BODY_BYTES) {
			request.resume();
			throw(new BodyTooLarge());
		}
		chunks.push(chunk);
	}

	return(Buffer.concat(chunks));
}

function send(response: ServerResponse, status: number, body: unknown, headers: { [name: string]: string } = {}): void {
	const text = JSON.stringify(body);
	response.writeHead(status, { ...HEADERS, ...headers, 'Content-Length': String(Buffer.byteLength(text)) });
	response.end(text);
}

function refuse(response: ServerResponse, error: RelayerError): void {
	send(response, error.status, { ok: false, code: error.code, error: error.message, retryable: error.retryable }, error.retryable ? { 'Retry-After': '1' } : {});
}

export class RelayerHTTPServer {
	readonly #options: RelayerServerOptions;
	readonly #policy: SpendPolicy;
	readonly #server: Server;
	#url: string | undefined;

	constructor(options: RelayerServerOptions) {
		this.#options = options;
		this.#policy = { ...options.policy, relayer: options.relayer };
		this.#server = createServer((request, response) => {
			void this.#handle(request, response);
		});
	}

	get url(): string {
		if (this.#url === undefined) {
			throw(new Error('The relayer is not listening'));
		}

		return(this.#url);
	}

	async start(): Promise<void> {
		const server = this.#server;
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(this.#options.port ?? RELAYER_DEFAULTS.port, this.#options.host, function() {
				server.off('error', reject);
				resolve();
			});
		});
		const address = server.address();
		if (address === null || typeof address === 'string') {
			throw(new Error('The relayer has no TCP address'));
		}
		const { port, family } = address satisfies AddressInfo;
		const host = this.#options.host ?? 'localhost';
		this.#url = `http://${family === 'IPv6' && host.includes(':') ? `[${host}]` : host}:${port}`;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		await new Promise<void>(function(resolve) {
			server.close(function() {
				resolve();
			});
			server.closeIdleConnections();
		});
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const path = (request.url ?? '/').split('?')[0];
		try {
			if (request.method === 'OPTIONS') {
				response.writeHead(204, {
					...HEADERS,
					'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
					'Access-Control-Allow-Headers': 'Content-Type',
					'Access-Control-Max-Age': '600'
				});
				response.end();
				return;
			}
			if (path === '/api/relayer/info' && request.method === 'GET') {
				send(response, 200, await this.#info());
				return;
			}
			if (path === '/api/relayer/submit' && request.method === 'POST') {
				send(response, 200, await this.#submit(request));
				return;
			}
			if (path === '/api/relayer/info' || path === '/api/relayer/submit') {
				refuse(response, new RelayerError('BAD_REQUEST', 'Method not allowed'));
				return;
			}
			send(response, 404, { ok: false, code: 'BAD_REQUEST', error: 'Not found', retryable: false });
		} catch (error) {
			if (error instanceof RelayerError) {
				refuse(response, error);
				return;
			}
			if (error instanceof BodyTooLarge) {
				send(response, 413, { ok: false, code: 'BAD_REQUEST', error: `The body is at most ${MAX_BODY_BYTES} bytes`, retryable: false }, { Connection: 'close' });
				return;
			}
			this.#options.logger?.error('ShieldedRelayer', 'Request failed', error instanceof Error ? error.message : String(error));
			refuse(response, new RelayerError('SEQUENCER_UNAVAILABLE', 'The relayer could not handle the request; try again shortly'));
		}
	}

	async #info(): Promise<unknown> {
		const options = this.#options;
		const ready = await options.pools.ready();

		return({
			ok: true,
			version: RELAYER_API_VERSION,
			relayer: options.relayer,
			relayerAddress: poolAddress(options.relayer).toString('hex'),
			network: options.network.toString(),
			configHash: CONFIG_HASH,
			expiryWindowMs: { min: options.policy.expiryWindowMs.min, max: options.policy.expiryWindowMs.max },
			pools: ready.map(function(served) {
				return({
					pool: served.pool,
					token: served.config.token,
					unitExp: served.config.unitExp,
					fees: { transfer: options.policy.fees.transfer.toString(), withdraw: options.policy.fees.withdraw.toString() },
					gasLimit: options.gasLimit.toString()
				});
			})
		});
	}

	async #submit(request: IncomingMessage): Promise<unknown> {
		const text = (await readBody(request)).toString('utf-8');
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			throw(new RelayerError('BAD_REQUEST', 'The body must be JSON'));
		}

		const options = this.#options;
		const checked = await checkSpend(parseSubmitRequest(body), options.pools, this.#policy, options.wasm);
		const { served, spend } = checked;
		try {
			const submission = await options.submitter.submit({
				instruction: checked.instruction,
				gasLimit: options.gasLimit,
				validUntil: checked.validUntil
			}, async function() {
				await checkPoolState(served, spend);
			});
			options.logger?.info('ShieldedRelayer', `${spend.op} pool=${served.pool} outcome=ok gas=${submission.gasUsed} call=${submission.block}`);

			return({ ok: true, block: submission.block, blocks: submission.blocks, gasUsed: submission.gasUsed.toString() });
		} catch (error) {
			const code = error instanceof RelayerError ? error.code : 'SEQUENCER_UNAVAILABLE';
			options.logger?.warn('ShieldedRelayer', `${spend.op} pool=${served.pool} outcome=${code}`);
			throw(error);
		}
	}
}

// #endregion
