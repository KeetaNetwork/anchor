// cspell:ignore rseed mmcs
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { Buffer } from '../../lib/utils/buffer.js';
import { KeetaNet } from '../../client/index.js';
import type { KeetaContractsAnchorClient, KeetaContractsAnchorProvider } from './client.js';
import type { ContractsTestWorld } from './test-utils.js';
import type { ShieldedPoolSpendFields } from './shielded-pool.js';
import { available, newAccount, program, setup } from './test-utils.js';
import {
	bindingDigest,
	CIPHERTEXT_LENGTH,
	depositCall,
	initInstruction,
	KeetaShieldedPoolClient,
	poolId,
	publicValues,
	spendCall
} from './shielded-pool.js';

/*
 * The shielded pool's escrow cases (SPEC n, Phase 3 network gate) on a test
 * node that runs contracts: the pool and verifier contracts from node-rs
 * (`keeta_shielded_pool.so`, `keeta_stark_verifier.so`, built by its engine
 * tests), an engine addon with the zero-knowledge host functions
 * (KEETANET_CONTRACT_ENGINE), and for spends the prover's Node.js package
 * (KEETA_SHIELDED_WASM_NODE, or node-rs/keetanetwork-shielded/wasm/pkg-node
 * next to this repository).
 */
const programDir = process.env['KEETA_CONTRACTS_SBF_DIR'] ?? join(import.meta.dirname, '../../../../node-rs/keetanetwork-contract-engine/tests/contracts/target/deploy');
const poolPrograms = existsSync(join(programDir, 'keeta_shielded_pool.so')) && existsSync(join(programDir, 'keeta_stark_verifier.so'));
const wasmPath = process.env['KEETA_SHIELDED_WASM_NODE'] ?? join(import.meta.dirname, '../../../../node-rs/keetanetwork-shielded/wasm/pkg-node/keetanetwork_shielded_wasm.js');

interface ShieldedWasm {
	deriveKeys(seed: Uint8Array, networkId: bigint, account: number): { ask: Uint8Array; nk: Uint8Array; ownerTag: Uint8Array; };
	noteCommit(value: bigint, ownerTag: Uint8Array, rseed: Uint8Array): { inner: Uint8Array; cm: Uint8Array; };
	proveSpend(witness: unknown, rngSeed: Uint8Array, mmcsSeed: Uint8Array): Uint8Array;
	witnessPublicValues(witness: unknown): Uint8Array;
	Tree: new () => {
		append(cm: Uint8Array): number;
		root(): Uint8Array;
		witness(leaf: number): { append(cm: Uint8Array): void; path(): Uint8Array; };
	};
}

function poolTest(name: string, body: () => Promise<void>, options: { wasm?: boolean; } = {}): void {
	const runs = available && poolPrograms && (options.wasm !== true || existsSync(wasmPath));
	(runs ? test : test.skip)(name, body, 300_000);
}

function loadWasm(): ShieldedWasm {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-return
	return(createRequire(import.meta.url)(wasmPath));
}

interface DeployedPool {
	pool: string;
	verifier: string;
	salt: Buffer;
	unitExp: number;
	client: KeetaShieldedPoolClient;
}

/** The verifier (no admin) and a pool of the base token in whole base units, both ordered by the test sequencer; the deployer runs Init. */
async function deployPool(world: ContractsTestWorld, contracts: KeetaContractsAnchorClient, provider: KeetaContractsAnchorProvider): Promise<DeployedPool> {
	const verifier = await contracts.deploy({ code: program('keeta_stark_verifier'), sequencer: provider });
	const { contract: pool, block } = await contracts.deploy({ code: program('keeta_shielded_pool'), sequencer: provider });
	const salt = Buffer.from(block, 'hex');
	const unitExp = 0;
	await provider.call({ instruction: initInstruction(pool, { token: world.client.baseToken, verifier: verifier.contract, networkId: world.client.network, salt, unitExp }) });
	return({ pool, verifier: verifier.contract, salt, unitExp, client: new KeetaShieldedPoolClient(contracts, pool) });
}

function callIndexOf(block: InstanceType<typeof KeetaNet.lib.Block>, pool: string): number {
	return(block.operations.findIndex((operation) => operation.type === KeetaNet.lib.Block.OperationType.CONTRACT_CALL && operation.contract.publicKeyString.get() === pool));
}

poolTest('a shielded pool deposit that never runs is refunded through its escrow', async () => {
	await using world = await setup();
	const alice = newAccount();
	await world.give(alice, 1_000n);
	const { contracts, provider } = await world.as(alice);
	const { pool, unitExp, client } = await deployPool(world, contracts, provider);
	const baseToken = world.client.baseToken;
	const before = await world.balance(alice);
	const deposit = (validUntil?: Date) => depositCall({ pool, token: baseToken, unitExp, units: 100n, inner: Buffer.alloc(32, 1), ciphertext: Buffer.alloc(CIPHERTEXT_LENGTH, 7), ...(validUntil !== undefined ? { validUntil } : {}) });

	// Alice publishes a deposit herself and never gives it to the sequencer: its 100 wait in the call's escrow.
	const validUntil = new Date(Date.now() + 2_000);
	const neverRun = await contracts.callBlock(deposit(validUntil));
	await world.client.client.transmit([neverRun]);
	contracts.published(neverRun);
	const escrowAccount = KeetaNet.lib.Contract.escrowAddress(alice, neverRun.previous, callIndexOf(neverRun, pool));
	expect(await world.balance(escrowAccount)).toBe(100n);
	expect(await world.balance(alice)).toBe(before - 100n);
	expect(await world.balance(pool)).toBe(0n);

	// After it expires and the refund delay passes, she takes them back with no sequencer; the pool never saw the note.
	await expect(client.refundDeposit(neverRun)).rejects.toThrow();
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(validUntil.valueOf() + KeetaNet.lib.Contract.refundDelayMs + 60_000);
		await client.refundDeposit(neverRun);
	} finally {
		vi.useRealTimers();
	}
	expect(await world.balance(escrowAccount)).toBe(0n);
	expect(await world.balance(alice)).toBe(before);
	expect((await client.tree())?.nextIndex).toBe(0n);
	expect((await client.events()).events.map((record) => record.event.event)).toEqual(['init']);

	// A deposit the sequencer runs lands in the pool at once, as leaf 0.
	await provider.call(deposit());
	expect(await world.balance(pool)).toBe(100n);
	expect(await world.balance(alice)).toBe(before - 100n);
	expect((await client.tree())?.nextIndex).toBe(1n);
}, { wasm: false });

poolTest('a shielded transfer that never runs leaves its notes spendable', async () => {
	const wasm = loadWasm();
	await using world = await setup();
	const alice = newAccount();
	await world.give(alice, 1_000n);
	const { contracts, provider } = await world.as(alice);
	const { pool, verifier, salt, unitExp, client } = await deployPool(world, contracts, provider);
	const networkId = world.client.network;
	const id = poolId(networkId, pool, salt);
	const keys = wasm.deriveKeys(randomBytes(32), networkId, 0);
	const bob = wasm.deriveKeys(randomBytes(32), networkId, 0);

	// Alice deposits 300 and 200 for herself; her wallet keeps the tree and a witness per note.
	const tree = new wasm.Tree();
	const notes: { value: bigint; rseed: Buffer; leaf: number; witness: ReturnType<InstanceType<ShieldedWasm['Tree']>['witness']>; }[] = [];
	for (const value of [300n, 200n]) {
		const rseed = randomBytes(32);
		const { inner, cm } = wasm.noteCommit(value, keys.ownerTag, rseed);
		await provider.call(depositCall({ pool, token: world.client.baseToken, unitExp, units: value, inner, ciphertext: randomBytes(CIPHERTEXT_LENGTH) }));
		const leaf = tree.append(cm);
		for (const note of notes) {
			note.witness.append(cm);
		}
		notes.push({ value, rseed, leaf, witness: tree.witness(leaf) });
	}
	expect((await client.tree())?.latestRoot).toEqual(Buffer.from(tree.root()));

	// A transfer of both to bob, proven for an expiry.
	function prove(expiryMs: bigint): { fields: ShieldedPoolSpendFields; ciphertexts: [Buffer, Buffer]; proof: Uint8Array; } {
		const ciphertexts: [Buffer, Buffer] = [randomBytes(CIPHERTEXT_LENGTH), randomBytes(CIPHERTEXT_LENGTH)];
		const binding = { op: 'transfer' as const, recipient: null, relayer: null, expiryMs };
		const witness = {
			inputs: notes.map((note) => ({ value: note.value, ask: keys.ask, nk: keys.nk, rseed: note.rseed, position: note.leaf, path: note.witness.path() })),
			outputs: [{ value: 450n, ownerTag: bob.ownerTag, rseed: randomBytes(32) }, { value: 50n, ownerTag: keys.ownerTag, rseed: randomBytes(32) }],
			amount: 0n,
			fee: 0n,
			d: bindingDigest(binding, id, ciphertexts),
			root: tree.root()
		};
		const pv = Buffer.from(wasm.witnessPublicValues(witness));
		const proof = wasm.proveSpend(witness, randomBytes(32), randomBytes(32));
		const fields: ShieldedPoolSpendFields = {
			...binding,
			root: Buffer.from(tree.root()),
			nullifiers: [pv.subarray(32, 64), pv.subarray(64, 96)],
			commitments: [pv.subarray(96, 128), pv.subarray(128, 160)],
			amount: 0n,
			fee: 0n
		};
		expect(publicValues(fields, id, ciphertexts)).toEqual(pv);
		return({ fields, ciphertexts, proof });
	}

	// Alice publishes the transfer herself and never gives it to the sequencer; it expires without running.
	const first = prove(BigInt(Date.now() + 3_000));
	const neverRun = await contracts.callBlock(spendCall(pool, first.fields, first.ciphertexts, first.proof, verifier));
	await world.client.client.transmit([neverRun]);
	contracts.published(neverRun);
	await new Promise((resolve) => setTimeout(resolve, 4_000));
	await expect(provider.submit([neverRun])).rejects.toThrow();
	for (const nullifier of first.fields.nullifiers) {
		expect(await client.isSpent(nullifier)).toBe(false);
	}
	expect((await client.tree())?.nextIndex).toBe(2n);

	// The same notes, proven again: the transfer runs, and spends them.
	const second = prove(BigInt(Date.now() + 540_000));
	expect(second.fields.nullifiers).toEqual(first.fields.nullifiers);
	const result = await provider.call(spendCall(pool, second.fields, second.ciphertexts, second.proof, verifier));
	expect(result.gasUsed).toBeLessThanOrEqual(7_500_000n);
	for (const nullifier of second.fields.nullifiers) {
		expect(await client.isSpent(nullifier)).toBe(true);
	}
	expect((await client.tree())?.nextIndex).toBe(4n);
	expect(await world.balance(pool)).toBe(500n);

	// Spent once: the pool refuses the transfer again.
	const third = prove(BigInt(Date.now() + 540_000));
	await expect(provider.call(spendCall(pool, third.fields, third.ciphertexts, third.proof, verifier))).rejects.toThrow(/pool: double spend/u);
}, { wasm: true });

