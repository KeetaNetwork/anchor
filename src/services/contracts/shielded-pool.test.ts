import { createHash } from 'node:crypto';
import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import { describe, expect, test } from 'vitest';
import { Buffer } from '../../lib/utils/buffer.js';
import type { KeetaContractsAnchorEvent } from './client.js';
import type { ShieldedPoolSpendFields } from './shielded-pool.js';
import {
	bindingDigest,
	CONFIG_LENGTH,
	decodePoolAddress,
	depositCall,
	depositInstruction,
	hasRoot,
	initInstruction,
	isCanonicalDigest,
	KeetaShieldedPoolClient,
	MAX_PROOF_LENGTH,
	parseConfig,
	parseEvent,
	parseInstruction,
	parseTree,
	poolAccounts,
	poolAddress,
	poolId,
	poolIds,
	publicValues,
	setDepositsInstruction,
	spendCall,
	spendInstruction,
	TREE_LENGTH
} from './shielded-pool.js';

const Account = KeetaNetLib.Account;

/* Fixed accounts: identifiers from fixed bytes, and keys from fixed seeds */
const POOL_KEY = '04' + '22'.repeat(32);
const TOKEN_KEY = '03' + '11'.repeat(32);
const VERIFIER_KEY = '04' + '33'.repeat(32);
const pool = Account.fromPublicKeyAndType(Buffer.from(POOL_KEY, 'hex')).publicKeyString.get();
const token = Account.fromPublicKeyAndType(Buffer.from(TOKEN_KEY, 'hex')).publicKeyString.get();
const verifier = Account.fromPublicKeyAndType(Buffer.from(VERIFIER_KEY, 'hex')).publicKeyString.get();
/* secp256k1: 34 bytes with its type, no padding */
const relayer = Account.fromSeed('a'.repeat(64), 0, Account.AccountKeyAlgorithm.ECDSA_SECP256K1);
/* ed25519: 33 bytes, one byte of padding */
const recipient = Account.fromSeed('b'.repeat(64), 0, Account.AccountKeyAlgorithm.ED25519);
const RELAYER_34 = relayer.publicKeyAndType.toString('hex');
const RECIPIENT_34 = recipient.publicKeyAndType.toString('hex') + '00';

const NETWORK_TEST = 0x54455354n;
const fill = (byte: number, length = 32): string => byte.toString(16).padStart(2, '0').repeat(length);
const SALT = fill(0x5a);
const ROOT = fill(0x10);
const NF0 = fill(0x20);
const NF1 = fill(0x21);
const CM0 = fill(0x30);
const CM1 = fill(0x31);
const INNER = fill(0x40);
const CT0 = Buffer.alloc(1401, 0xc0);
const CT1 = Buffer.alloc(1401, 0xc1);
const PROOF = Buffer.from('7072f0f0f0', 'hex');
/* 0x7f000001 = p, as u32 LE: not canonical */
const NON_CANONICAL = '0100007f' + '00'.repeat(28);

const transfer: ShieldedPoolSpendFields = {
	op: 'transfer',
	root: ROOT,
	nullifiers: [NF0, NF1],
	commitments: [CM0, CM1],
	amount: 0n,
	fee: 7n,
	recipient: null,
	relayer,
	expiryMs: 1_800_000_000_123n
};
const withdraw: ShieldedPoolSpendFields = { ...transfer, op: 'withdraw', amount: 0x0001_0002_0003_0004n, recipient };

const data = (instruction: { data: string; }): Buffer => Buffer.from(instruction.data, 'base64');

describe('state ids and accounts', () => {
	test('the config and tree ids are the SPEC values', () => {
		expect(poolIds.config).toBe('32917eefba7be65b40d20b8680822f374ba2ad87c9d5be4e394bf7999aaac7c3');
		expect(poolIds.tree).toBe('881e07afc02c6cfdbe81b501f902686451d6b2a902e5a6d28cfec75dd642277c');
		expect(poolIds.verifier).toBe('6bf6f67acef317093a0040ce88f902fc3c2a59f18ff5164e4c73fe877aed765a');
	});

	test('each operation lists its accounts in order', () => {
		const config = (writable: boolean) => ({ owner: pool, id: poolIds.config, writable });
		const tree = { owner: pool, id: poolIds.tree, writable: true };
		expect(poolAccounts(pool, 'init')).toEqual([config(true), tree]);
		expect(poolAccounts(pool, 'deposit')).toEqual([config(false), tree]);
		expect(poolAccounts(pool, 'setDeposits')).toEqual([config(true)]);
		for (const op of ['transfer', 'withdraw'] as const) {
			expect(poolAccounts(pool, op, [NF0, NF1], verifier)).toEqual([config(false), tree, { owner: pool, id: NF0, writable: true }, { owner: pool, id: NF1, writable: true }, { owner: verifier, id: poolIds.verifier, writable: false }]);
			expect(() => poolAccounts(pool, op)).toThrow();
			expect(() => poolAccounts(pool, op, [NF0, NF1])).toThrow(/verifier/u);
		}
		expect(() => poolAccounts(pool, 'transfer', [NON_CANONICAL, NF1], verifier)).toThrow(/canonical/u);
	});

	test('addresses are 34 bytes, zero-padded, and decode back', () => {
		expect(poolAddress(token).toString('hex')).toBe(TOKEN_KEY + '00');
		expect(poolAddress(relayer).toString('hex')).toBe(RELAYER_34);
		expect(poolAddress(recipient).toString('hex')).toBe(RECIPIENT_34);
		expect(poolAddress(null).toString('hex')).toBe(fill(0, 34));
		expect(decodePoolAddress(Buffer.from(TOKEN_KEY + '00', 'hex'))).toBe(token);
		expect(decodePoolAddress(Buffer.from(RELAYER_34, 'hex'))).toBe(relayer.publicKeyString.get());
		expect(decodePoolAddress(Buffer.from(RECIPIENT_34, 'hex'))).toBe(recipient.publicKeyString.get());
		expect(decodePoolAddress(Buffer.alloc(34))).toBeNull();
		expect(() => decodePoolAddress(Buffer.from(TOKEN_KEY + '01', 'hex'))).toThrow(/padding/u);
		expect(() => decodePoolAddress(Buffer.from(TOKEN_KEY, 'hex'))).toThrow();
	});

	test('a digest is canonical when each u32 LE is below p', () => {
		expect(isCanonicalDigest(Buffer.from(fill(0x7e), 'hex'))).toBe(true);
		expect(isCanonicalDigest(Buffer.from('0000007f' + '00'.repeat(28), 'hex'))).toBe(true);
		expect(isCanonicalDigest(Buffer.from(NON_CANONICAL, 'hex'))).toBe(false);
		expect(isCanonicalDigest(Buffer.from('00'.repeat(28) + 'ffffffff', 'hex'))).toBe(false);
		expect(isCanonicalDigest(Buffer.alloc(31))).toBe(false);
	});
});

describe('instructions', () => {
	test('init is 110 bytes: op, token, verifier, network, salt, unit_exp', () => {
		const instruction = initInstruction(pool, { token, verifier, networkId: NETWORK_TEST, salt: SALT, unitExp: 9 });
		expect(instruction.contract).toBe(pool);
		expect(instruction.accounts).toEqual(poolAccounts(pool, 'init'));
		expect(data(instruction).toString('hex')).toBe('00' + TOKEN_KEY + '00' + VERIFIER_KEY + '00' + '5453455400000000' + SALT + '09');
		expect(data(instruction).length).toBe(110);
		expect(parseInstruction(data(instruction))).toEqual({ op: 'init', token, verifier, networkId: NETWORK_TEST, salt: SALT, unitExp: 9 });
		expect(() => initInstruction(pool, { token, verifier, networkId: NETWORK_TEST, salt: SALT, unitExp: 19 })).toThrow(/unitExp/u);
		expect(() => initInstruction(pool, { token, verifier, networkId: NETWORK_TEST, salt: fill(1, 31), unitExp: 9 })).toThrow(/salt/u);
	});

	test('deposit is 1,434 bytes: op, inner, ciphertext', () => {
		const instruction = depositInstruction(pool, INNER, CT0);
		expect(data(instruction).toString('hex')).toBe('01' + INNER + CT0.toString('hex'));
		expect(data(instruction).length).toBe(1434);
		expect(instruction.accounts).toEqual(poolAccounts(pool, 'deposit'));
		expect(parseInstruction(data(instruction))).toEqual({ op: 'deposit', inner: INNER, ciphertext: CT0 });
		expect(() => depositInstruction(pool, NON_CANONICAL, CT0)).toThrow(/canonical/u);
		expect(() => depositInstruction(pool, INNER, CT0.subarray(1))).toThrow(/1401/u);
	});

	test('a deposit call funds the escrow with whole units of the token', () => {
		const call = depositCall({ pool, token, unitExp: 9, units: 12n, inner: INNER, ciphertext: CT0 });
		expect(call.funds).toEqual([{ token, amount: 12_000_000_000n }]);
		expect(call.gasLimit).toBe(200_000n);
		expect(data(call.instruction)).toEqual(data(depositInstruction(pool, INNER, CT0)));
		expect(() => depositCall({ pool, token, unitExp: 9, units: 0n, inner: INNER, ciphertext: CT0 })).toThrow();
		expect(() => depositCall({ pool, token, unitExp: 9, units: 1n << 64n, inner: INNER, ciphertext: CT0 })).toThrow();
	});

	function expectedSpend(op: number, fields: { amount: bigint; recipient: string; }): Buffer {
		const expected = Buffer.alloc(3055 + PROOF.length);
		expected[0] = op;
		expected.write(ROOT, 1, 'hex');
		expected.write(NF0, 33, 'hex');
		expected.write(NF1, 65, 'hex');
		expected.write(CM0, 97, 'hex');
		expected.write(CM1, 129, 'hex');
		expected.writeBigUInt64LE(fields.amount, 161);
		expected.writeBigUInt64LE(7n, 169);
		expected.write(fields.recipient, 177, 'hex');
		expected.write(RELAYER_34, 211, 'hex');
		expected.writeBigInt64LE(1_800_000_000_123n, 245);
		CT0.copy(expected, 253);
		CT1.copy(expected, 1654);
		PROOF.copy(expected, 3055);
		return(expected);
	}

	test('transfer and withdraw follow the spend layout', () => {
		const transferData = data(spendInstruction(pool, transfer, [CT0, CT1], PROOF, verifier));
		expect(transferData).toEqual(expectedSpend(2, { amount: 0n, recipient: fill(0, 34) }));
		const withdrawInstruction = spendInstruction(pool, withdraw, [CT0, CT1], PROOF, verifier);
		expect(data(withdrawInstruction)).toEqual(expectedSpend(3, { amount: 0x0001_0002_0003_0004n, recipient: RECIPIENT_34 }));
		expect(withdrawInstruction.accounts).toEqual(poolAccounts(pool, 'withdraw', [NF0, NF1], verifier));

		expect(parseInstruction(transferData)).toEqual({ ...transfer, relayer: relayer.publicKeyString.get(), ciphertexts: [CT0, CT1], proof: PROOF });
		expect(parseInstruction(data(withdrawInstruction))).toEqual({ ...withdraw, recipient: recipient.publicKeyString.get(), relayer: relayer.publicKeyString.get(), ciphertexts: [CT0, CT1], proof: PROOF });
	});

	test('a spend call is valid until its expiry', () => {
		const call = spendCall(pool, transfer, [CT0, CT1], PROOF, verifier);
		expect(call.gasLimit).toBe(8_500_000n);
		expect(call.validUntil?.getTime()).toBe(1_800_000_000_123);
		expect(call.funds).toBeUndefined();
	});

	test('the largest proof fills the call data exactly', () => {
		expect(MAX_PROOF_LENGTH).toBe(62_481);
		expect(data(spendInstruction(pool, transfer, [CT0, CT1], Buffer.alloc(MAX_PROOF_LENGTH), verifier)).length).toBe(65_536);
		expect(() => spendInstruction(pool, transfer, [CT0, CT1], Buffer.alloc(MAX_PROOF_LENGTH + 1), verifier)).toThrow(/proof/u);
		expect(() => spendInstruction(pool, transfer, [CT0, CT1], Buffer.alloc(0), verifier)).toThrow(/proof/u);
	});

	test('spend field rules are refused before signing', () => {
		expect(() => spendInstruction(pool, { ...transfer, amount: 1n }, [CT0, CT1], PROOF, verifier)).toThrow(/transfer/u);
		expect(() => spendInstruction(pool, { ...transfer, recipient }, [CT0, CT1], PROOF, verifier)).toThrow(/transfer/u);
		expect(() => spendInstruction(pool, { ...withdraw, amount: 0n }, [CT0, CT1], PROOF, verifier)).toThrow(/withdraw/u);
		expect(() => spendInstruction(pool, { ...withdraw, recipient: null }, [CT0, CT1], PROOF, verifier)).toThrow(/withdraw/u);
		expect(() => spendInstruction(pool, { ...transfer, relayer: null }, [CT0, CT1], PROOF, verifier)).toThrow(/relayer/u);
		expect(() => spendInstruction(pool, { ...transfer, fee: 1n << 64n }, [CT0, CT1], PROOF, verifier)).toThrow(/u64/u);
		expect(() => spendInstruction(pool, { ...transfer, root: NON_CANONICAL }, [CT0, CT1], PROOF, verifier)).toThrow(/canonical/u);
		expect(() => spendInstruction(pool, { ...transfer, commitments: [CM0, NON_CANONICAL] }, [CT0, CT1], PROOF, verifier)).toThrow(/canonical/u);
		expect(() => spendInstruction(pool, transfer, [CT0, CT1.subarray(1)], PROOF, verifier)).toThrow(/ct1/u);
		const noFee = spendInstruction(pool, { ...transfer, fee: 0n, relayer: null }, [CT0, CT1], PROOF, verifier);
		expect(data(noFee).subarray(211, 245)).toEqual(Buffer.alloc(34));
	});

	test('set deposits is op 4 and one byte', () => {
		expect(data(setDepositsInstruction(pool, true)).toString('hex')).toBe('0401');
		expect(data(setDepositsInstruction(pool, false)).toString('hex')).toBe('0400');
		expect(parseInstruction(Buffer.from('0401', 'hex'))).toEqual({ op: 'setDeposits', open: true });
	});

	test('malformed instruction data is refused', () => {
		expect(() => parseInstruction(Buffer.from('05', 'hex'))).toThrow(/Unknown/u);
		expect(() => parseInstruction(Buffer.from('0402', 'hex'))).toThrow();
		expect(() => parseInstruction(Buffer.alloc(109))).toThrow();
		expect(() => parseInstruction(Buffer.alloc(1433, 1))).toThrow();
		expect(() => parseInstruction(expectedSpend(2, { amount: 0n, recipient: fill(0, 34) }).subarray(0, 3055))).toThrow();
		expect(() => parseInstruction(expectedSpend(2, { amount: 5n, recipient: fill(0, 34) }))).toThrow(/transfer/u);
		const bad = expectedSpend(3, { amount: 1n, recipient: RECIPIENT_34 });
		bad.write(NON_CANONICAL, 33, 'hex');
		expect(() => parseInstruction(bad)).toThrow(/nf0/u);
	});
});

describe('binding', () => {
	test('pool id hashes the network, the pool address and the salt', () => {
		const expected = createHash('sha256').update(Buffer.concat([
			Buffer.from('KEETA-SHIELDED-v1/pool', 'ascii'),
			Buffer.from('5453455400000000', 'hex'),
			Buffer.from(POOL_KEY + '00', 'hex'),
			Buffer.from(SALT, 'hex')
		])).digest();
		expect(poolId(NETWORK_TEST, pool, SALT)).toEqual(expected);
	});

	test('D hashes a 196-byte message and fills the last 16 public values', () => {
		const id = poolId(NETWORK_TEST, pool, SALT);
		const message = Buffer.alloc(196);
		message.write('KEETA-SHIELDED-v1/spend', 0, 'ascii');
		message[23] = 3;
		id.copy(message, 24);
		message.write(RECIPIENT_34, 56, 'hex');
		message.write(RELAYER_34, 90, 'hex');
		message.writeBigInt64LE(1_800_000_000_123n, 124);
		createHash('sha256').update(CT0).digest().copy(message, 132);
		createHash('sha256').update(CT1).digest().copy(message, 164);
		const d = createHash('sha256').update(message).digest();
		expect(bindingDigest(withdraw, id, [CT0, CT1])).toEqual(d);

		const pv = publicValues(withdraw, id, [CT0, CT1]);
		expect(pv.length).toBe(256);
		expect(pv.subarray(0, 160).toString('hex')).toBe(ROOT + NF0 + NF1 + CM0 + CM1);
		const words = Array.from({ length: 64 }, (_ignore, index) => pv.readUInt32LE(index * 4));
		expect(words.slice(40, 44)).toEqual([4, 3, 2, 1]);
		expect(words.slice(44, 48)).toEqual([7, 0, 0, 0]);
		expect(words.slice(48)).toEqual(Array.from({ length: 16 }, (_ignore, index) => d.readUInt16LE(index * 2)));
	});

	test('changing the recipient, relayer, expiry or a ciphertext changes D', () => {
		const id = poolId(NETWORK_TEST, pool, SALT);
		const base = bindingDigest(withdraw, id, [CT0, CT1]).toString('hex');
		const changed = [
			bindingDigest({ ...withdraw, recipient: relayer }, id, [CT0, CT1]),
			bindingDigest({ ...withdraw, relayer: recipient }, id, [CT0, CT1]),
			bindingDigest({ ...withdraw, expiryMs: withdraw.expiryMs + 1n }, id, [CT0, CT1]),
			bindingDigest(withdraw, id, [CT1, CT0]),
			bindingDigest({ ...withdraw, op: 'transfer' }, id, [CT0, CT1]),
			bindingDigest(withdraw, poolId(NETWORK_TEST + 1n, pool, SALT), [CT0, CT1])
		];
		for (const digest of changed) {
			expect(digest.toString('hex')).not.toBe(base);
		}
	});
});

describe('state', () => {
	function configBytes(flags = 1): Buffer {
		const config = Buffer.alloc(CONFIG_LENGTH);
		config[0] = 1;
		config[1] = flags;
		config[2] = 9;
		config.writeBigUInt64LE(NETWORK_TEST, 3);
		config.write(TOKEN_KEY, 11, 'hex');
		config.write(VERIFIER_KEY, 45, 'hex');
		config.write(RELAYER_34, 79, 'hex');
		config.write(SALT, 113, 'hex');
		poolId(NETWORK_TEST, pool, SALT).copy(config, 145);
		return(config);
	}

	test('the config account decodes at its offsets', () => {
		expect(parseConfig(configBytes())).toEqual({
			version: 1,
			depositsOpen: true,
			unitExp: 9,
			networkId: NETWORK_TEST,
			token,
			verifier,
			admin: relayer.publicKeyString.get(),
			salt: SALT,
			poolId: poolId(NETWORK_TEST, pool, SALT).toString('hex')
		});
		expect(parseConfig(configBytes(0)).depositsOpen).toBe(false);
		expect(() => parseConfig(configBytes(2))).toThrow();
		expect(() => parseConfig(configBytes().subarray(1))).toThrow(/177/u);
		const version2 = configBytes();
		version2[0] = 2;
		expect(() => parseConfig(version2)).toThrow(/version/u);
	});

	function treeBytes(nextIndex: bigint, rootCount: bigint): Buffer {
		const tree = Buffer.alloc(TREE_LENGTH);
		tree.writeBigUInt64LE(nextIndex, 0);
		tree.writeBigUInt64LE(rootCount, 8);
		for (let level = 0; level < 32; level++) {
			tree.fill(level + 1, 16 + (level * 32), 48 + (level * 32));
		}
		for (let slot = 0; slot < 128; slot++) {
			tree.writeUInt32LE(slot + 1000, 1040 + (slot * 32));
		}
		return(tree);
	}
	const slotRoot = (slot: number): Buffer => {
		const root = Buffer.alloc(32);
		root.writeUInt32LE(slot + 1000);
		return(root);
	};

	test('the tree account is 5,136 bytes and its ring starts at 1,040', () => {
		expect(TREE_LENGTH).toBe(5136);
		const tree = parseTree(treeBytes(3n, 3n));
		expect(tree.nextIndex).toBe(3n);
		expect(tree.frontier[0]).toEqual(Buffer.alloc(32, 1));
		expect(tree.frontier[31]).toEqual(Buffer.alloc(32, 32));
		expect(tree.ring.length).toBe(128);
		expect(tree.latestRoot).toEqual(slotRoot(2));
		expect(tree.roots).toEqual([slotRoot(2), slotRoot(1), slotRoot(0)]);
		expect(hasRoot(tree, slotRoot(0))).toBe(true);
		expect(hasRoot(tree, slotRoot(3))).toBe(false);
	});

	test('a wrapped ring holds the last 128 roots, newest first', () => {
		const tree = parseTree(treeBytes(300n, 130n));
		expect(tree.latestRoot).toEqual(slotRoot(1));
		expect(tree.roots.length).toBe(128);
		expect(tree.roots.slice(0, 3)).toEqual([slotRoot(1), slotRoot(0), slotRoot(127)]);
		expect(tree.roots.at(-1)).toEqual(slotRoot(2));
		expect(hasRoot(tree, Buffer.alloc(32))).toBe(false);
	});

	test('a malformed tree account is refused', () => {
		expect(() => parseTree(Buffer.alloc(5135))).toThrow(/5136/u);
		expect(() => parseTree(treeBytes(0n, 0n))).toThrow(/initialized/u);
		expect(() => parseTree(treeBytes((1n << 32n) + 1n, 1n))).toThrow();
	});
});

describe('events', () => {
	const ZERO_34 = fill(0, 34);
	const spendAttributes: [string, string][] = [
		['anchor', ROOT], ['nf0', NF0], ['nf1', NF1], ['leaf', '41'], ['cm0', CM0], ['cm1', CM1],
		['ct0', CT0.toString('base64')], ['ct1', CT1.toString('base64')], ['fee', '7'], ['relayer', RELAYER_34],
		['expiry', '1800000000123'], ['root', CM1]
	];
	const spendFields = {
		anchor: ROOT, nullifiers: [NF0, NF1], leaf: 41, commitments: [CM0, CM1], ciphertexts: [CT0, CT1], fee: 7n,
		relayer: relayer.publicKeyString.get(), expiryMs: 1_800_000_000_123n, root: CM1
	};

	test('init', () => {
		const id = poolId(NETWORK_TEST, pool, SALT).toString('hex');
		expect(parseEvent([
			['event', 'init'], ['version', '1'], ['token', TOKEN_KEY + '00'], ['verifier', VERIFIER_KEY + '00'], ['network', '1413829460'],
			['salt', SALT], ['unit_exp', '9'], ['pool_id', id], ['root', ROOT]
		])).toEqual({ event: 'init', version: 1, token, verifier, networkId: NETWORK_TEST, salt: SALT, unitExp: 9, poolId: id, root: ROOT });
	});

	test('deposit', () => {
		expect(parseEvent([['event', 'deposit'], ['leaf', '0'], ['cm', CM0], ['ct', CT0.toString('base64')], ['amount', '12'], ['root', ROOT]]))
			.toEqual({ event: 'deposit', leaf: 0, cm: CM0, ciphertext: CT0, amount: 12n, root: ROOT });
	});

	test('transfer and withdraw', () => {
		expect(parseEvent([['event', 'transfer'], ...spendAttributes])).toEqual({ event: 'transfer', ...spendFields });
		expect(parseEvent([['event', 'transfer'], ...spendAttributes.map(([key, value]): [string, string] => [key, key === 'relayer' ? ZERO_34 : value])])).toEqual({ event: 'transfer', ...spendFields, relayer: null });
		expect(parseEvent([['event', 'withdraw'], ...spendAttributes, ['recipient', RECIPIENT_34], ['amount', '5']]))
			.toEqual({ event: 'withdraw', ...spendFields, recipient: recipient.publicKeyString.get(), amount: 5n });
	});

	test('deposits', () => {
		expect(parseEvent([['event', 'deposits'], ['open', '0']])).toEqual({ event: 'deposits', open: false });
		expect(parseEvent([['event', 'deposits'], ['open', '1']])).toEqual({ event: 'deposits', open: true });
		expect(() => parseEvent([['event', 'deposits'], ['open', '2']])).toThrow(/range/u);
	});

	test('anything off the layout is refused', () => {
		const deposit = (key: string, value: string): [string, string][] => [['event', 'deposit'], ['leaf', '0'], ['cm', CM0], ['ct', CT0.toString('base64')], ['amount', '12'], ['root', ROOT]].map(([name, entry]): [string, string] => [name ?? '', name === key ? value : entry ?? '']);
		expect(() => parseEvent([['event', 'mint']])).toThrow(/Not a pool event/u);
		expect(() => parseEvent([['leaf', '0'], ['event', 'deposit']])).toThrow(/Not a pool event/u);
		expect(() => parseEvent([['event', 'deposit'], ['cm', CM0], ['leaf', '0'], ['ct', CT0.toString('base64')], ['amount', '12'], ['root', ROOT]])).toThrow(/Malformed/u);
		expect(() => parseEvent(deposit('root', ROOT).concat([['extra', '1']]))).toThrow(/Malformed/u);
		expect(() => parseEvent(deposit('cm', fill(0x1a).toUpperCase()))).toThrow(/cm/u);
		expect(() => parseEvent(deposit('cm', NON_CANONICAL))).toThrow(/canonical/u);
		expect(() => parseEvent(deposit('leaf', '01'))).toThrow(/decimal/u);
		expect(() => parseEvent(deposit('leaf', '4294967296'))).toThrow(/range/u);
		expect(() => parseEvent(deposit('amount', '0'))).toThrow(/range/u);
		expect(() => parseEvent(deposit('amount', '18446744073709551616'))).toThrow(/range/u);
		expect(() => parseEvent(deposit('ct', CT0.toString('base64') + '=='))).toThrow(/ciphertext/u);
		expect(() => parseEvent(deposit('ct', Buffer.alloc(1401, 0xfb).toString('base64url')))).toThrow(/ciphertext/u);
		expect(() => parseEvent(deposit('ct', CT0.subarray(1).toString('base64')))).toThrow(/ciphertext/u);
		expect(() => parseEvent([['event', 'withdraw'], ...spendAttributes, ['recipient', ZERO_34], ['amount', '5']])).toThrow(/zero address/u);
	});
});

describe('reading a pool', () => {
	function fakeContracts(states: Map<string, Buffer>, events: KeetaContractsAnchorEvent[], refunds: [string, number][]) {
		return({
			getState: async (contract: InstanceType<typeof KeetaNetLib.Account> | string, id: string | Buffer) => {
				expect(contract).toBe(pool);
				const data = states.get(typeof id === 'string' ? id : id.toString('hex')) ?? null;
				return({ version: data === null ? 0n : 1n, data });
			},
			listEvents: async (contract: InstanceType<typeof KeetaNetLib.Account> | string, options: { after?: string | null; limit?: number; }) => {
				expect(contract).toBe(pool);
				return({ events: events.filter((event) => options.after === undefined || options.after === null || event.position > options.after).slice(0, options.limit ?? 25), after: events.at(-1)?.position ?? null });
			},
			refund: async (block: InstanceType<typeof KeetaNetLib.Block>, operationIndex: number) => {
				refunds.push([block.hash.toString(), operationIndex]);
			}
		});
	}

	test('state is null before init, then decoded', async () => {
		const states = new Map<string, Buffer>();
		const reader = new KeetaShieldedPoolClient(fakeContracts(states, [], []), pool);
		expect(await reader.config()).toBeNull();
		expect(await reader.tree()).toBeNull();
		expect(await reader.isSpent(NF0)).toBe(false);

		const tree = Buffer.alloc(TREE_LENGTH);
		tree.writeBigUInt64LE(1n, 8);
		tree.write(ROOT, 1040, 'hex');
		states.set(poolIds.tree, tree);
		states.set(NF0, Buffer.from([1]));
		expect((await reader.tree())?.roots).toEqual([Buffer.from(ROOT, 'hex')]);
		expect(await reader.isSpent(NF0)).toBe(true);
		expect(await reader.isSpent(NF1)).toBe(false);
	});

	test('events come back decoded with their positions', async () => {
		const event = (position: string, attributes: [string, string][]): KeetaContractsAnchorEvent => ({ id: `s.${position}`, position, block: fill(0xbb), operationIndex: 1, stapleTime: new Date(0), name: attributes[0]?.[1] ?? null, attributes });
		const reader = new KeetaShieldedPoolClient(fakeContracts(new Map(), [
			event('1.0.0', [['event', 'deposits'], ['open', '1']]),
			event('2.0.0', [['event', 'deposits'], ['open', '0']])
		], []), pool);
		const page = await reader.events({ after: '1.0.0', limit: 100 });
		expect(page.after).toBe('2.0.0');
		expect(page.events).toEqual([{ id: 's.2.0.0', position: '2.0.0', block: fill(0xbb), stapleTime: new Date(0), event: { event: 'deposits', open: false }}]);
	});

	test('a deposit refund names the call\'s operation', async () => {
		const depositor = Account.fromSeed('c'.repeat(64), 0);
		const call = depositCall({ pool, token, unitExp: 9, units: 1n, inner: INNER, ciphertext: CT0 });
		const previous = KeetaNetLib.Block.Hash.getAccountOpeningHash(depositor);
		const block = await new KeetaNetLib.Block.Builder({
			account: depositor,
			signer: depositor,
			previous: KeetaNetLib.Block.NO_PREVIOUS,
			network: NETWORK_TEST,
			operations: [
				{ type: KeetaNetLib.Block.OperationType.SEND, to: relayer, token: Account.fromPublicKeyString(token).assertKeyType(Account.AccountKeyAlgorithm.TOKEN), amount: 1n },
				{ type: KeetaNetLib.Block.OperationType.SEND, to: KeetaNetLib.Contract.escrowAddress(depositor, previous, 2), token: Account.fromPublicKeyString(token).assertKeyType(Account.AccountKeyAlgorithm.TOKEN), amount: 1_000_000_000n },
				{
					type: KeetaNetLib.Block.OperationType.CONTRACT_CALL,
					contract: Account.fromPublicKeyString(pool),
					accounts: call.instruction.accounts.map((account) => ({ owner: Account.fromPublicKeyString(account.owner), id: Buffer.from(account.id, 'hex'), writable: account.writable })),
					data: data(call.instruction),
					gasLimit: 200_000n,
					validUntil: new Date(1_800_000_000_000)
				}
			]
		}).seal();
		const refunds: [string, number][] = [];
		await new KeetaShieldedPoolClient(fakeContracts(new Map(), [], refunds), pool).refundDeposit(block);
		expect(refunds).toEqual([[block.hash.toString(), 2]]);
		await expect(new KeetaShieldedPoolClient(fakeContracts(new Map(), [], refunds), token).refundDeposit(block)).rejects.toThrow(/no call to this pool/u);
	});
});
