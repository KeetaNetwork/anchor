// cspell:ignore rseed mmcs
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import type { Logger } from '../../lib/log/index.js';
import { Buffer } from '../../lib/utils/buffer.js';
import { KeetaNet } from '../../client/index.js';
import KeetaContractsAnchorClient from './client.js';
import type { ShieldedPoolSpendFields } from './shielded-pool.js';
import { bindingDigest, CONFIG_HASH, CONFIG_LENGTH, parseInstruction, poolAddress, poolId, poolIds, publicValues, spendInstruction, TREE_LENGTH } from './shielded-pool.js';
import type { RelayerServerOptions, ShieldedWasm } from './shielded-relayer.js';
import { checkShieldedWasm, loadShieldedWasm, RelayerHTTPServer, RelayerSubmitter, ServedPools } from './shielded-relayer.js';

/*
 * The relayer against a ledger and a sequencer standing in at their
 * boundaries. Spends carry a stand-in proof (below) unless the shielded
 * WASM package's Node.js build is present (KEETA_SHIELDED_WASM_NODE, or
 * node-rs/keetanetwork-shielded/wasm/pkg-node next to this repository):
 * then real proofs of the fixture witnesses are relayed and checked too.
 */
const wasmPath = process.env['KEETA_SHIELDED_WASM_NODE'] ?? join(import.meta.dirname, '../../../../node-rs/keetanetwork-shielded/wasm/pkg-node/keetanetwork_shielded_wasm.js');
const hasWasm = existsSync(wasmPath);

type Account = ReturnType<typeof account>;
type Block = InstanceType<typeof KeetaNet.lib.Block>;
type CallOperation = Extract<Block['operations'][number], { type: typeof KeetaNet.lib.Block.OperationType.CONTRACT_CALL }>;

const OperationType = KeetaNet.lib.Block.OperationType;
const NETWORK: bigint = KeetaNet.Client.Config.NetworkIDs.test;
const WINDOW = { min: 420_000, max: 900_000 };
const GAS_LIMIT = 8_500_000n;

interface ProverWasm extends ShieldedWasm {
	proveSpend(witness: unknown, rngSeed: Uint8Array, mmcsSeed: Uint8Array): Uint8Array;
	witnessPublicValues(witness: unknown): Uint8Array;
}

interface FixtureWitness {
	amount: string;
	fee: string;
	root: string;
	inputs: { value: string; ask: string; nk: string; rseed: string; position: number; path: string[] }[];
	outputs: { value: string; owner_tag: string; rseed: string }[];
}

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
const fixture = JSON.parse(readFileSync(new URL('fixtures/shielded-spend-witnesses.json', import.meta.url), 'utf-8')) as { configHash: string; cases: { name: string; witness: FixtureWitness }[] };
const fixtureRoot = fixture.cases[0]?.witness.root ?? '';

function hex(value: string): Buffer {
	return(Buffer.from(value, 'hex'));
}

function witnessOf(name: string): FixtureWitness {
	const witness = fixture.cases.find(function(entry) {
		return(entry.name === name);
	})?.witness;
	if (witness === undefined) {
		throw(new Error(`No ${name} witness`));
	}

	return(witness);
}

function account() {
	return(KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed({ asString: true }), 0).assertAccount());
}

const owner = account();
const relayer = account();
const otherRelayer = account();
const recipient = account();
const pool = owner.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.STORAGE, undefined, 0);
const token = owner.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 1);
const verifier = owner.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.STORAGE, undefined, 2);
const salt = randomBytes(32);
const poolKey = pool.publicKeyString.get();
const id = poolId(NETWORK, pool, salt);

/**
 * A stand-in proof system: a spend's "proof" is the SHA-256 of its public
 * values, repeated, so it verifies only for what it was made for, as a real
 * proof does.
 */
function standInProof(pv: Uint8Array): Buffer {
	return(Buffer.concat(Array.from({ length: 32 }, function() {
		return(createHash('sha256').update(pv).digest());
	})));
}

function standInWasm(configHash: string = CONFIG_HASH): ShieldedWasm {
	return({
		version: () => 'stand-in',
		configHash: () => hex(configHash),
		spendPublicValues: function(data, poolIdBytes) {
			const spend = parseInstruction(data);
			if (spend.op !== 'transfer' && spend.op !== 'withdraw') {
				throw(new Error('Not a spend'));
			}
			return(publicValues(spend, poolIdBytes, spend.ciphertexts));
		},
		verifySpend: function(pv, proof) {
			return(Buffer.from(proof).equals(standInProof(pv)));
		}
	});
}

/** A canonical digest: eight u32 LE, each below 2^24 and so below the KoalaBear prime. */
function randomDigest(): Buffer {
	const bytes = randomBytes(32);
	for (let index = 3; index < 32; index += 4) {
		bytes[index] = 0;
	}

	return(bytes);
}

function configBytes(network: bigint = NETWORK): Buffer {
	const config = Buffer.alloc(CONFIG_LENGTH);
	config[0] = 1;
	config[1] = 1;
	config[2] = 9;
	config.writeBigUInt64LE(network, 3);
	poolAddress(token).copy(config, 11);
	poolAddress(verifier).copy(config, 45);
	poolAddress(owner).copy(config, 79);
	salt.copy(config, 113);
	poolId(network, pool, salt).copy(config, 145);

	return(config);
}

function treeBytes(roots: Buffer[]): Buffer {
	const tree = Buffer.alloc(TREE_LENGTH);
	tree.writeBigUInt64LE(5n, 0);
	tree.writeBigUInt64LE(BigInt(roots.length), 8);
	roots.forEach(function(root, index) {
		root.copy(tree, 16 + (32 * 32) + (32 * index));
	});

	return(tree);
}

/** The ledger as the relayer reads it: contract state and account heads, in memory. */
class StandInLedger extends KeetaNet.Client {
	readonly states = new Map<string, Buffer>();
	readonly heads = new Map<string, Block>();
	failReads = false;
	poolAdmin: Account | null = null;

	constructor() {
		super([{ key: account(), endpoints: { api: 'http://127.0.0.1:9/api', p2p: 'ws://127.0.0.1:9/p2p' }}]);
	}

	override async updateReps(): Promise<void> {
		/* No representatives to ask */
	}

	override async getHeadBlock(of: Account | string): Promise<Block | null> {
		return(this.heads.get(typeof of === 'string' ? of : of.publicKeyString.get()) ?? null);
	}

	override async getContract(contract: Account | string): Promise<{ codeHash: string; admin: Account | null; creator: Account; sequencer: Account; createsTokens: boolean; revision: bigint } | null> {
		if (this.failReads) {
			throw(new Error('connection refused'));
		}
		if ((typeof contract === 'string' ? contract : contract.publicKeyString.get()) !== poolKey) {
			return(null);
		}

		return({ codeHash: '00'.repeat(32), admin: this.poolAdmin, creator: owner, sequencer: owner, createsTokens: false, revision: 1n });
	}

	override async getContractState(contract: Account | string, stateID: Buffer | string): Promise<{ version: bigint; data: Buffer | null }> {
		if (this.failReads) {
			throw(new Error('connection refused'));
		}
		const key = `${typeof contract === 'string' ? contract : contract.publicKeyString.get()}/${typeof stateID === 'string' ? stateID : stateID.toString('hex')}`;
		const data = this.states.get(key) ?? null;

		return({ version: data === null ? 0n : 1n, data });
	}

	setState(stateID: string, data: Buffer): void {
		this.states.set(`${poolKey}/${stateID}`, data);
	}
}

type SequencerAnswer = { kind: 'ok' } | { kind: 'reverted'; message: string } | { kind: 'not-leading' } | { kind: 'refused-block'; message: string };

/** The sequencer at its HTTP boundary: it records what it was given and lands calls on the ledger. */
class StandInSequencer {
	readonly ledger: StandInLedger;
	readonly account: Account = account();
	readonly blocks: Block[] = [];
	answer: SequencerAnswer = { kind: 'ok' };
	fee: { token: string; perCall: string; perGas: string } | undefined;
	#server: Server | undefined;
	url = '';

	constructor(ledger: StandInLedger) {
		this.ledger = ledger;
	}

	async start(): Promise<void> {
		const server = createServer((request, response) => {
			void this.#handle(request, response);
		});
		await new Promise<void>(function(resolve) {
			server.listen(0, '127.0.0.1', resolve);
		});
		this.#server = server;
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		await new Promise<void>(function(resolve) {
			server?.close(function() {
				resolve();
			});
			server?.closeAllConnections();
		});
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const reply = function(status: number, body: unknown): void {
			response.writeHead(status, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify(body));
		};
		if (request.method === 'GET' && request.url === '/serviceMetadata') {
			reply(200, { sequencer: this.account.publicKeyString.get(), operations: { submit: `${this.url}/api/submit` }, ...(this.fee === undefined ? {} : { fee: this.fee }) });
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			chunks.push(chunk as Buffer);
		}
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { blocks: string[] };
		const blocks = body.blocks.map(function(encoded) {
			return(new KeetaNet.lib.Block(Buffer.from(encoded, 'base64')));
		});
		this.blocks.push(...blocks);
		const answer = this.answer;
		if (answer.kind === 'not-leading') {
			reply(503, { ok: false, retryable: true, error: 'This sequencer is not taking calls yet' });
			return;
		}
		if (answer.kind === 'refused-block') {
			reply(400, { ok: false, retryable: false, name: 'KeetaContractsAnchorCallFailedError', kind: 'invalidBlock', statusCode: 400, error: answer.message });
			return;
		}

		const calls = blocks.map((block) => {
			this.ledger.heads.set(block.account.publicKeyString.get(), block);
			const operationIndex = block.operations.findIndex(function(operation) {
				return(operation.type === OperationType.CONTRACT_CALL);
			});
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			const call = block.operations[operationIndex] as CallOperation;
			if (answer.kind === 'ok') {
				for (const state of call.accounts.slice(2, 4)) {
					this.ledger.setState(state.id.toString('hex'), Buffer.from([ 1 ]));
				}
			}
			return({
				block: block.hash.toString().toLowerCase(),
				operationIndex,
				contract: call.contract.publicKeyString.get(),
				gasUsed: answer.kind === 'ok' ? '5412345' : GAS_LIMIT.toString(),
				returnData: '',
				writes: [],
				...(answer.kind === 'reverted' ? { failure: { kind: 'contract', message: answer.message }} : {})
			});
		});
		reply(200, { ok: true, blocks: [ randomBytes(32).toString('hex').toUpperCase() ], calls });
	}
}

interface Spend {
	fields: ShieldedPoolSpendFields;
	nullifiers: [Buffer, Buffer];
	ciphertexts: [Buffer, Buffer];
	proof: Buffer;
	data: Buffer;
}

/**
 * A spend of the fixture witness `name` naming `relayerAccount`: with a
 * real proof when `prover` is given, else with random nullifiers and
 * commitments under the fixture's root and a stand-in proof.
 */
function makeSpend(name: string, relayerAccount: Account, expiryMs: bigint, prover?: ProverWasm): Spend {
	const witness = witnessOf(name);
	const amount = BigInt(witness.amount);
	const terms: Omit<ShieldedPoolSpendFields, 'root' | 'nullifiers' | 'commitments'> = {
		op: amount === 0n ? 'transfer' : 'withdraw',
		amount,
		fee: BigInt(witness.fee),
		recipient: amount === 0n ? null : recipient,
		relayer: relayerAccount,
		expiryMs
	};
	const ciphertexts: [Buffer, Buffer] = [ randomBytes(1401), randomBytes(1401) ];
	let fields: ShieldedPoolSpendFields;
	let proof: Buffer;
	if (prover === undefined) {
		fields = { ...terms, root: hex(witness.root), nullifiers: [ randomDigest(), randomDigest() ], commitments: [ randomDigest(), randomDigest() ] };
		proof = standInProof(publicValues(fields, id, ciphertexts));
	} else {
		const input = {
			inputs: witness.inputs.map(function(entry) {
				return({ value: BigInt(entry.value), ask: hex(entry.ask), nk: hex(entry.nk), rseed: hex(entry.rseed), position: entry.position, path: hex(entry.path.join('')) });
			}),
			outputs: witness.outputs.map(function(entry) {
				return({ value: BigInt(entry.value), ownerTag: hex(entry.owner_tag), rseed: hex(entry.rseed) });
			}),
			amount,
			fee: terms.fee,
			d: bindingDigest(terms, id, ciphertexts),
			root: hex(witness.root)
		};
		const pv = Buffer.from(prover.witnessPublicValues(input));
		const part = function(index: number): Buffer {
			return(pv.subarray(index * 32, (index + 1) * 32));
		};
		fields = { ...terms, root: part(0), nullifiers: [ part(1), part(2) ], commitments: [ part(3), part(4) ] };
		proof = Buffer.from(prover.proveSpend(input, randomBytes(32), randomBytes(32)));
	}
	const data = Buffer.from(spendInstruction(pool, fields, ciphertexts, proof, verifier).data, 'base64');
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const nullifiers = fields.nullifiers.map((nf) => Buffer.from(nf)) as [Buffer, Buffer];

	return({ fields, nullifiers, ciphertexts, proof, data });
}

/** A spend's data with one field rewritten, as a client might send it. */
function rewrite(data: Buffer, offset: number, bytes: Buffer): Buffer {
	const copy = Buffer.from(data);
	bytes.copy(copy, offset);

	return(copy);
}

class Lines {
	readonly lines: string[] = [];
	readonly logger: Logger;

	constructor() {
		const record = (level: string) => {
			return((...message: unknown[]) => {
				this.lines.push(`${level} ${message.map(String).join(' ')}`);
			});
		};
		this.logger = { log: record('INFO'), debug: record('DEBUG'), info: record('INFO'), warn: record('WARN'), error: record('ERROR') };
	}
}

const expiryMs = BigInt(Date.now() + 600_000);
const transfer = makeSpend('transfer', relayer, expiryMs);
const withdraw = makeSpend('withdraw', relayer, expiryMs);
const foreign = makeSpend('transfer', otherRelayer, expiryMs);

interface Harness {
	ledger: StandInLedger;
	sequencer: StandInSequencer;
	server: RelayerHTTPServer;
	lines: Lines;
	contracts: KeetaContractsAnchorClient;
}

const running: Harness[] = [];
afterEach(async function() {
	await Promise.all(running.splice(0).map(async function(harness) {
		await harness.server.stop();
		await harness.sequencer.stop();
		await harness.ledger.destroy();
	}));
});

async function start(overrides: Partial<RelayerServerOptions> & { fees?: { transfer: bigint; withdraw: bigint }; now?: () => number; initialized?: boolean } = {}): Promise<Harness> {
	const { fees, now, initialized, ...options } = overrides;
	const ledger = new StandInLedger();
	if (initialized !== false) {
		ledger.setState(poolIds.config, configBytes());
		ledger.setState(poolIds.tree, treeBytes([ randomBytes(32), hex(fixtureRoot) ]));
	}
	const sequencer = new StandInSequencer(ledger);
	await sequencer.start();
	const client = new KeetaNet.UserClient({ client: ledger, signer: relayer, network: NETWORK, networkAlias: 'test', usePublishAid: false });
	const contracts = new KeetaContractsAnchorClient(client);
	const lines = new Lines();
	const server = new RelayerHTTPServer({
		relayer: relayer.publicKeyString.get(),
		network: NETWORK,
		pools: new ServedPools({ pools: [ poolKey ], network: NETWORK, reader: contracts, logger: lines.logger }),
		policy: { fees: fees ?? { transfer: 10n, withdraw: 10n }, expiryWindowMs: WINDOW, ...(now === undefined ? {} : { now }) },
		gasLimit: GAS_LIMIT,
		wasm: standInWasm(),
		submitter: new RelayerSubmitter(contracts, sequencer.url),
		port: 0,
		host: '127.0.0.1',
		logger: lines.logger,
		...options
	});
	await server.start();
	const harness = { ledger, sequencer, server, lines, contracts };
	running.push(harness);

	return(harness);
}

async function submit(harness: Harness, body: unknown, headers: { [name: string]: string } = {}): Promise<{ status: number; headers: Headers; body: { [key: string]: unknown }}> {
	const response = await fetch(new URL('/api/relayer/submit', harness.server.url), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});

	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	return({ status: response.status, headers: response.headers, body: await response.json() as { [key: string]: unknown } });
}

function request(spend: Spend | Buffer): { pool: string; data: string } {
	return({ pool: poolKey, data: (Buffer.isBuffer(spend) ? spend : spend.data).toString('base64') });
}

describe('the proof system', function() {
	test('is taken only with the relayer\'s calls and this package\'s configuration', function() {
		expect(fixture.configHash).toBe(CONFIG_HASH);
		expect(checkShieldedWasm(standInWasm()).version()).toBe('stand-in');
		expect(function() {
			checkShieldedWasm({ version: () => 'old' });
		}).toThrow('lacks the calls');
		expect(function() {
			checkShieldedWasm(standInWasm('00'.repeat(32)));
		}).toThrow(`not ${CONFIG_HASH}`);
	});

	describe.skipIf(!hasWasm)('with the shielded WASM package', function() {
		let wasm: ProverWasm;
		let real: { transfer: Spend; withdraw: Spend; };

		beforeAll(function() {
			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
			wasm = loadShieldedWasm(wasmPath) as ProverWasm;
			real = { transfer: makeSpend('transfer', relayer, expiryMs, wasm), withdraw: makeSpend('withdraw', relayer, expiryMs, wasm) };
		}, 120_000);

		test('computes the public values the pool client computes, and verifies the proofs', function() {
			for (const spend of [ real.transfer, real.withdraw ]) {
				expect(Buffer.from(wasm.spendPublicValues(spend.data, id))).toEqual(publicValues(spend.fields, id, spend.ciphertexts));
				expect(wasm.verifySpend(wasm.spendPublicValues(spend.data, id), spend.proof)).toBe(true);
			}
		});

		test('relays a real proof, and refuses it changed on the way', async function() {
			const harness = await start({ wasm });
			const flipped = Buffer.from(real.withdraw.data);
			flipped[flipped.length - 100] = (flipped[flipped.length - 100] ?? 0) ^ 1;
			const otherRecipient = rewrite(real.withdraw.data, 177, poolAddress(account()));
			for (const data of [ flipped, otherRecipient ]) {
				expect((await submit(harness, request(data))).body).toMatchObject({ ok: false, code: 'PROOF_REJECTED' });
			}
			expect((await submit(harness, request(real.transfer))).body).toMatchObject({ ok: true, gasUsed: '5412345' });
			expect(harness.sequencer.blocks).toHaveLength(1);
		});
	});
});

describe('the fee quote', function() {
	test('names the relayer, the configuration and each initialized pool\'s terms', async function() {
		const harness = await start({ fees: { transfer: 10n, withdraw: 25n }});
		const response = await fetch(new URL('/api/relayer/info', harness.server.url));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			ok: true,
			version: 1,
			relayer: relayer.publicKeyString.get(),
			relayerAddress: poolAddress(relayer).toString('hex'),
			network: NETWORK.toString(),
			configHash: CONFIG_HASH,
			expiryWindowMs: WINDOW,
			pools: [{ pool: poolKey, token: token.publicKeyString.get(), unitExp: 9, fees: { transfer: '10', withdraw: '25' }, gasLimit: '8500000' }]
		});
	});

	test('lists no pool before it is initialized, or one configured for another network', async function() {
		const harness = await start({ initialized: false });
		const info = async function(): Promise<unknown> {
			return(await (await fetch(new URL('/api/relayer/info', harness.server.url))).json());
		};
		expect(await info()).toMatchObject({ pools: [] });
		harness.ledger.setState(poolIds.config, configBytes(NETWORK + 1n));
		expect(await info()).toMatchObject({ pools: [] });
		harness.ledger.setState(poolIds.config, configBytes());
		expect(await info()).toMatchObject({ pools: [{ pool: poolKey }] });
	});

	test('is the same for every caller, and no cache keeps it', async function() {
		const harness = await start();
		const ask = async function(headers: { [name: string]: string }): Promise<{ text: string; headers: Headers }> {
			const response = await fetch(new URL('/api/relayer/info', harness.server.url), { headers });
			return({ text: await response.text(), headers: response.headers });
		};
		const first = await ask({ 'Origin': 'https://one.example', 'X-Forwarded-For': '203.0.113.7', 'Cookie': 'a=b' });
		const second = await ask({ 'Origin': 'https://two.example', 'User-Agent': 'other' });
		expect(first.text).toBe(second.text);
		for (const headers of [ first.headers, second.headers ]) {
			expect(headers.get('cache-control')).toBe('no-store');
			expect(headers.get('access-control-allow-origin')).toBe('*');
			expect(headers.get('content-type')).toBe('application/json');
			expect(headers.get('set-cookie')).toBeNull();
			expect(headers.get('vary')).toBeNull();
			expect(headers.get('access-control-allow-credentials')).toBeNull();
		}
	});

	test('answers a preflight without credentials', async function() {
		const harness = await start();
		const response = await fetch(new URL('/api/relayer/submit', harness.server.url), { method: 'OPTIONS', headers: { 'Origin': 'https://site.example', 'Access-Control-Request-Method': 'POST' }});
		expect(response.status).toBe(204);
		expect(response.headers.get('access-control-allow-origin')).toBe('*');
		expect(response.headers.get('access-control-allow-methods')).toContain('POST');
		expect(response.headers.get('access-control-allow-credentials')).toBeNull();
	});
});

describe('a relayed spend', function() {
	test('is signed on the relayer\'s account only, and submitted to the sequencer', async function() {
		const harness = await start();
		const answer = await submit(harness, request(transfer), { 'X-Forwarded-For': '198.51.100.23', 'User-Agent': 'wallet/1' });
		expect(answer.status).toBe(200);
		expect(answer.headers.get('cache-control')).toBe('no-store');
		expect(Object.keys(answer.body).sort()).toEqual([ 'block', 'blocks', 'gasUsed', 'ok' ]);
		expect(answer.body).toMatchObject({ ok: true, gasUsed: '5412345' });
		expect(answer.body['block']).toMatch(/^[0-9a-f]{64}$/);
		expect(answer.body['blocks']).toHaveLength(1);

		expect(harness.sequencer.blocks).toHaveLength(1);
		const block = harness.sequencer.blocks[0];
		if (block === undefined) {
			throw(new Error('No block'));
		}
		expect(block.hash.toString().toLowerCase()).toBe(answer.body['block']);
		expect(block.account.publicKeyString.get()).toBe(relayer.publicKeyString.get());
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		expect((block.signer as Account).publicKeyString.get()).toBe(relayer.publicKeyString.get());
		expect(block.operations).toHaveLength(1);
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const call = block.operations[0] as CallOperation;
		expect(call.type).toBe(OperationType.CONTRACT_CALL);
		expect(call.contract.publicKeyString.get()).toBe(poolKey);
		expect(Buffer.from(call.data)).toEqual(transfer.data);
		expect(call.gasLimit).toBe(GAS_LIMIT);
		expect(call.validUntil.valueOf()).toBe(Number(expiryMs / 1000n) * 1000);
		expect(call.accounts.map(function(state) {
			return([ state.owner.publicKeyString.get(), state.id.toString('hex'), state.writable ]);
		})).toEqual([
			[ poolKey, poolIds.config, false ],
			[ poolKey, poolIds.tree, true ],
			[ poolKey, transfer.nullifiers[0].toString('hex'), true ],
			[ poolKey, transfer.nullifiers[1].toString('hex'), true ],
			[ verifier.publicKeyString.get(), poolIds.verifier, false ]
		]);

		const log = harness.lines.lines.join('\n');
		expect(log).toContain(`transfer pool=${poolKey} outcome=ok gas=5412345 call=${block.hash.toString().toLowerCase()}`);
		expect(log).not.toMatch(/198\.51\.100\.23|wallet\/1|127\.0\.0\.1/);
	});

	test('pays the sequencer\'s fee in the same block, before the call', async function() {
		const harness = await start();
		const feeToken = owner.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 9);
		harness.sequencer.fee = { token: feeToken.publicKeyString.get(), perCall: '1000', perGas: '1' };
		expect((await submit(harness, request(withdraw))).status).toBe(200);
		const block = harness.sequencer.blocks[0];
		expect(block?.operations.map(function(operation) {
			return(operation.type);
		})).toEqual([ OperationType.SEND, OperationType.CONTRACT_CALL ]);
		expect(block?.operations[0]).toMatchObject({ amount: 1000n + GAS_LIMIT });
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const send = block?.operations[0] as Extract<Block['operations'][number], { type: typeof OperationType.SEND }>;
		expect(send.to.publicKeyString.get()).toBe(harness.sequencer.account.publicKeyString.get());
		expect(send.token.publicKeyString.get()).toBe(feeToken.publicKeyString.get());
	});

	test('signs each block on the last', async function() {
		const harness = await start();
		expect((await submit(harness, request(transfer))).status).toBe(200);
		harness.ledger.states.clear();
		harness.ledger.setState(poolIds.config, configBytes());
		harness.ledger.setState(poolIds.tree, treeBytes([ hex(fixtureRoot) ]));
		expect((await submit(harness, request(withdraw))).status).toBe(200);
		const [ first, second ] = harness.sequencer.blocks;
		expect(second?.previous.toString()).toBe(first?.hash.toString());
	});

	test('is submitted once when two requests spend the same notes', async function() {
		const harness = await start();
		const answers = await Promise.all([ submit(harness, request(transfer)), submit(harness, request(transfer)) ]);
		expect(answers.map(function(answer) {
			return(answer.body['ok'] === true ? 'ok' : answer.body['code']);
		}).sort()).toEqual([ 'NULLIFIER_SPENT', 'ok' ]);
		expect(harness.sequencer.blocks).toHaveLength(1);
	});
});

describe('a refused spend', function() {
	async function refused(harness: Harness, body: unknown): Promise<{ status: number; code: unknown; error: unknown; retryable: unknown }> {
		const answer = await submit(harness, body);
		expect(answer.body['ok']).toBe(false);
		expect(answer.headers.get('cache-control')).toBe('no-store');

		return({ status: answer.status, code: answer.body['code'], error: answer.body['error'], retryable: answer.body['retryable'] });
	}

	test('is a bad request when malformed', async function() {
		const harness = await start();
		const deposit = Buffer.concat([ Buffer.from([ 1 ]), Buffer.alloc(32), randomBytes(1401), randomBytes(1700) ]);
		for (const body of [ 'not json', [], { pool: poolKey }, { pool: poolKey, data: 'AAA' }, { pool: poolKey, data: `${transfer.data.toString('base64')}\n` }, request(deposit), request(rewrite(transfer.data, 1, Buffer.alloc(32, 0xff))) ]) {
			expect(await refused(harness, body), JSON.stringify(body).slice(0, 40)).toMatchObject({ status: 400, code: 'BAD_REQUEST', retryable: false });
		}
		expect(harness.sequencer.blocks).toHaveLength(0);
	});

	test('refuses a body too large to be a call', async function() {
		const harness = await start();
		const answer = await submit(harness, { pool: poolKey, data: 'A'.repeat(200_000) });
		expect(answer.status).toBe(413);
		expect(answer.body).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
	});

	test('for a pool not served or not initialized', async function() {
		const harness = await start({ initialized: false });
		expect(await refused(harness, request(transfer))).toMatchObject({ status: 404, code: 'UNKNOWN_POOL' });
		expect(await refused(harness, { ...request(transfer), pool: account().publicKeyString.get() })).toMatchObject({ status: 404, code: 'UNKNOWN_POOL' });
	});

	test('for a pool whose code an admin can replace, which it does not list either', async function() {
		const harness = await start();
		harness.ledger.poolAdmin = owner;
		expect(await (await fetch(new URL('/api/relayer/info', harness.server.url))).json()).toMatchObject({ pools: [] });
		expect(await refused(harness, request(transfer))).toMatchObject({ status: 404, code: 'UNKNOWN_POOL' });
		expect(harness.sequencer.blocks).toEqual([]);
	});

	test('when it names another relayer', async function() {
		const harness = await start();
		expect(await refused(harness, request(foreign))).toMatchObject({ code: 'WRONG_RELAYER' });
		const unnamed = rewrite(transfer.data, 211, Buffer.alloc(34));
		expect(await refused(harness, request(rewrite(unnamed, 169, Buffer.alloc(8))))).toMatchObject({ code: 'WRONG_RELAYER' });
	});

	test('when its fee is below the quote', async function() {
		const harness = await start({ fees: { transfer: 11n, withdraw: 10n }});
		expect(await refused(harness, request(transfer))).toMatchObject({ code: 'FEE_TOO_LOW' });
		expect((await submit(harness, request(withdraw))).status).toBe(200);
	});

	test('when its expiry is outside the window', async function() {
		for (const now of [ Number(expiryMs) - WINDOW.min + 1, Number(expiryMs) - WINDOW.max - 1 ]) {
			const harness = await start({ now: () => now });
			expect(await refused(harness, request(transfer))).toMatchObject({ status: 400, code: 'EXPIRY_OUT_OF_RANGE' });
		}
	});

	test('when its anchor is not a recent root', async function() {
		const harness = await start();
		harness.ledger.setState(poolIds.tree, treeBytes([ randomBytes(32) ]));
		expect(await refused(harness, request(transfer))).toMatchObject({ status: 409, code: 'UNKNOWN_ROOT' });
	});

	test('when a note is already spent', async function() {
		const harness = await start();
		harness.ledger.setState(transfer.nullifiers[1].toString('hex'), Buffer.from([ 1 ]));
		expect(await refused(harness, request(transfer))).toMatchObject({ status: 409, code: 'NULLIFIER_SPENT' });
	});

	test('when its proof does not verify for what it carries', async function() {
		const harness = await start();
		const flipped = Buffer.from(transfer.data);
		flipped[flipped.length - 100] = (flipped[flipped.length - 100] ?? 0) ^ 1;
		const otherCiphertext = rewrite(transfer.data, 253, Buffer.alloc(1401, 7));
		const otherRecipient = rewrite(withdraw.data, 177, poolAddress(account()));
		const otherFee = rewrite(transfer.data, 169, Buffer.from([ 11, 0, 0, 0, 0, 0, 0, 0 ]));
		const otherExpiry = Buffer.alloc(8);
		otherExpiry.writeBigInt64LE(expiryMs + 1n);
		for (const data of [ flipped, otherCiphertext, otherRecipient, otherFee, rewrite(transfer.data, 245, otherExpiry), transfer.data.subarray(0, 3100) ]) {
			expect(await refused(harness, request(data))).toMatchObject({ status: 400, code: 'PROOF_REJECTED' });
		}
		expect(harness.sequencer.blocks).toHaveLength(0);
	});

	test('with the contract\'s own error when the call fails on the network', async function() {
		const harness = await start();
		harness.sequencer.answer = { kind: 'reverted', message: 'pool: double spend' };
		expect(await refused(harness, request(transfer))).toEqual({ status: 422, code: 'CALL_FAILED', error: 'pool: double spend', retryable: false });
		harness.sequencer.answer = { kind: 'refused-block', message: 'The call at 0 may run until then' };
		expect(await refused(harness, request(withdraw))).toMatchObject({ code: 'CALL_FAILED', error: 'The call at 0 may run until then', retryable: false });
	});

	test('as retryable while the sequencer or the network cannot take it', async function() {
		const harness = await start();
		harness.sequencer.answer = { kind: 'not-leading' };
		const answer = await submit(harness, request(transfer));
		expect(answer.status).toBe(503);
		expect(answer.headers.get('retry-after')).toBe('1');
		expect(answer.body).toMatchObject({ ok: false, code: 'SEQUENCER_UNAVAILABLE', retryable: true });

		harness.ledger.failReads = true;
		expect(await refused(harness, request(withdraw))).toMatchObject({ status: 503, code: 'SEQUENCER_UNAVAILABLE', retryable: true });
		harness.ledger.failReads = false;

		await harness.sequencer.stop();
		expect(await refused(harness, request(withdraw))).toMatchObject({ status: 503, code: 'SEQUENCER_UNAVAILABLE', retryable: true });
	});
});
