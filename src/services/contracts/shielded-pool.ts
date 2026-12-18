/**
 * Client for the shielded pool contract (ABI v1): builds its instructions
 * and account lists, decodes its state accounts and events, and reads them
 * from the network. Proofs, notes and ciphertexts are made elsewhere (the
 * shielded WASM package); this module only places their bytes.
 */
import { createHash } from 'node:crypto';
import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import { Buffer } from '../../lib/utils/buffer.js';
import type KeetaContractsAnchorClient from './client.js';
import type { KeetaContractsAnchorCallInput, KeetaContractsAnchorEvent } from './client.js';
import type { ContractAccountMeta, ContractInstruction, Hex } from './common.js';
import { contractAddress, stateId } from './common.js';

type KeetaNetAccount = InstanceType<typeof KeetaNetLib.Account>;
type KeetaNetBlock = InstanceType<typeof KeetaNetLib.Block>;

/** An account, or its `keeta_` address */
export type ShieldedPoolAccount = KeetaNetAccount | string;
/** Bytes, or the same in hex */
export type ShieldedPoolBytes = Uint8Array | Hex;

export const SHIELDED_POOL_VERSION = 1;
/**
 * The proof system's configuration hash (node-rs keetanetwork-shielded's
 * CONFIG_HASH, in hex): the verifier contract, the provers and the relayers
 * all compile in the same field, hash, FRI and circuit parameters.
 */
export const CONFIG_HASH = '47390e93a002e4e0ca0968e6528ba18a0a62dedb1aa7402dd167542770ea5ee1';
/** The KoalaBear prime: every field element is a u32 below it */
export const KOALABEAR_P = 0x7f000001;
export const ADDRESS_LENGTH = 34;
export const DIGEST_LENGTH = 32;
export const CIPHERTEXT_LENGTH = 1401;
export const TREE_DEPTH = 32;
export const ROOT_RING_SIZE = 128;
export const CONFIG_LENGTH = 177;
export const TREE_LENGTH: number = 16 + (TREE_DEPTH * DIGEST_LENGTH) + (ROOT_RING_SIZE * DIGEST_LENGTH);
export const INIT_LENGTH = 110;
export const DEPOSIT_LENGTH: number = 1 + DIGEST_LENGTH + CIPHERTEXT_LENGTH;
/** A spend's bytes before its proof */
export const SPEND_HEADER_LENGTH = 3055;
export const MAX_PROOF_LENGTH: number = 65_536 - SPEND_HEADER_LENGTH;
export const MAX_UNIT_EXP = 18;
export const U64_MAX = 0xffff_ffff_ffff_ffffn;
const U32_MAX = 0xffff_ffffn;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** Gas limits for the pool's calls */
export const SHIELDED_POOL_GAS_LIMIT: { readonly init: bigint; readonly deposit: bigint; readonly spend: bigint; readonly setDeposits: bigint; } = {
	init: 200_000n,
	deposit: 200_000n,
	spend: 8_500_000n,
	setDeposits: 200_000n
};

export const ShieldedPoolOp: { readonly init: 0; readonly deposit: 1; readonly transfer: 2; readonly withdraw: 3; readonly setDeposits: 4; } = {
	init: 0,
	deposit: 1,
	transfer: 2,
	withdraw: 3,
	setDeposits: 4
};
export type ShieldedPoolOpName = keyof typeof ShieldedPoolOp;
export type ShieldedPoolSpendOp = 'transfer' | 'withdraw';

/** The pool's two fixed state accounts */
export const poolIds: { readonly config: Hex; readonly tree: Hex; readonly verifier: Hex; } = {
	config: stateId('keeta-shielded-pool/v1/config').toString('hex'),
	tree: stateId('keeta-shielded-pool/v1/tree').toString('hex'),
	/** The verifier contract's account a spend lists (read-only, always empty), so the sequencer stages the verifier's chain with the pool's */
	verifier: stateId('keeta-shielded-pool/v1/verifier').toString('hex')
};

// #region Encoding

function bytes(value: ShieldedPoolBytes, length: number, name: string): Buffer {
	let result: Buffer;
	if (typeof value === 'string') {
		if (!/^([0-9a-fA-F]{2})*$/u.test(value)) {
			throw(new Error(`${name} is not hex`));
		}
		result = Buffer.from(value, 'hex');
	} else {
		result = Buffer.from(value);
	}
	if (result.length !== length) {
		throw(new Error(`${name} must be ${length} bytes, not ${result.length}`));
	}

	return(result);
}

/** Whether 32 bytes are a canonical digest: eight u32 LE, each below the KoalaBear prime. */
export function isCanonicalDigest(value: Uint8Array): boolean {
	if (value.length !== DIGEST_LENGTH) {
		return(false);
	}
	const view = Buffer.from(value);
	for (let offset = 0; offset < DIGEST_LENGTH; offset += 4) {
		if (view.readUInt32LE(offset) >= KOALABEAR_P) {
			return(false);
		}
	}

	return(true);
}

function digest(value: ShieldedPoolBytes, name: string): Buffer {
	const result = bytes(value, DIGEST_LENGTH, name);
	if (!isCanonicalDigest(result)) {
		throw(new Error(`${name} is not a canonical digest`));
	}

	return(result);
}

function u64(value: bigint, name: string): Buffer {
	if (value < 0n || value > U64_MAX) {
		throw(new Error(`${name} does not fit a u64`));
	}
	const result = Buffer.alloc(8);
	result.writeBigUInt64LE(value);
	return(result);
}

function i64(value: bigint, name: string): Buffer {
	if (value < I64_MIN || value > I64_MAX) {
		throw(new Error(`${name} does not fit an i64`));
	}
	const result = Buffer.alloc(8);
	result.writeBigInt64LE(value);
	return(result);
}

function toAccount(account: ShieldedPoolAccount): KeetaNetAccount {
	return(typeof account === 'string' ? KeetaNetLib.Account.fromPublicKeyString(account) : account);
}

function accountAddress(account: ShieldedPoolAccount): string {
	return(typeof account === 'string' ? account : account.publicKeyString.get());
}

/** An account as the pool sees it (34 bytes); the zero address for `null`. */
export function poolAddress(account: ShieldedPoolAccount | null): Buffer {
	if (account === null) {
		return(Buffer.alloc(ADDRESS_LENGTH));
	}

	return(contractAddress(toAccount(account)));
}

/** A 34-byte pool address back to a `keeta_` address; `null` for the zero address. */
export function decodePoolAddress(value: Uint8Array): string | null {
	const raw = Buffer.from(value);
	if (raw.length !== ADDRESS_LENGTH) {
		throw(new Error(`An address is ${ADDRESS_LENGTH} bytes, not ${raw.length}`));
	}
	if (raw.every((byte) => byte === 0)) {
		return(null);
	}
	/* secp256k1 and secp256r1 keys are 33 bytes after their type, every other kind 32 */
	const type = raw[0];
	const used = type === KeetaNetLib.Account.AccountKeyAlgorithm.ECDSA_SECP256K1 || type === KeetaNetLib.Account.AccountKeyAlgorithm.ECDSA_SECP256R1 ? 34 : 33;
	if (raw.subarray(used).some((byte) => byte !== 0)) {
		throw(new Error('An address has non-zero padding'));
	}

	return(KeetaNetLib.Account.fromPublicKeyAndType(Buffer.from(raw.subarray(0, used))).publicKeyString.get());
}

// #endregion

// #region Identity and binding

/** The pool's id: what its notes are encrypted to and its proofs bind. */
export function poolId(networkId: bigint, pool: ShieldedPoolAccount, salt: ShieldedPoolBytes): Buffer {
	return(createHash('sha256')
		.update(Buffer.from('KEETA-SHIELDED-v1/pool', 'ascii'))
		.update(u64(networkId, 'networkId'))
		.update(poolAddress(pool))
		.update(bytes(salt, 32, 'salt'))
		.digest());
}

/** The fields of a transfer or withdraw, besides its ciphertexts and proof. */
export interface ShieldedPoolSpendFields {
	op: ShieldedPoolSpendOp;
	root: ShieldedPoolBytes;
	nullifiers: [ShieldedPoolBytes, ShieldedPoolBytes];
	commitments: [ShieldedPoolBytes, ShieldedPoolBytes];
	/** Pool units paid out to `recipient`: 0 for a transfer */
	amount: bigint;
	/** Pool units paid to `relayer` */
	fee: bigint;
	/** Who receives `amount`: `null` for a transfer */
	recipient: ShieldedPoolAccount | null;
	/** The only account that may submit the call, and who receives `fee`; `null` lets anyone submit it, with no fee */
	relayer: ShieldedPoolAccount | null;
	/** The latest time the call may run, in milliseconds */
	expiryMs: bigint;
}

function checkSpendFields(fields: ShieldedPoolSpendFields): void {
	u64(fields.amount, 'amount');
	u64(fields.fee, 'fee');
	i64(fields.expiryMs, 'expiryMs');
	if (fields.op === 'transfer' ? fields.amount !== 0n || fields.recipient !== null : fields.amount === 0n || fields.recipient === null) {
		throw(new Error(fields.op === 'transfer' ? 'A transfer pays out nothing and has no recipient' : 'A withdraw pays out a non-zero amount to a recipient'));
	}
	if (fields.fee > 0n && fields.relayer === null) {
		throw(new Error('A fee needs a relayer'));
	}
}

/**
 * The digest D a spend's proof binds (its last 16 public values): the
 * operation, the pool (by its `poolId`), the recipient, the relayer, the expiry and both
 * ciphertexts.
 */
export function bindingDigest(fields: Pick<ShieldedPoolSpendFields, 'op' | 'recipient' | 'relayer' | 'expiryMs'>, id: ShieldedPoolBytes, ciphertexts: [ShieldedPoolBytes, ShieldedPoolBytes]): Buffer {
	const sha256 = (value: Buffer): Buffer => createHash('sha256').update(value).digest();
	return(sha256(Buffer.concat([
		Buffer.from('KEETA-SHIELDED-v1/spend', 'ascii'),
		Buffer.from([ShieldedPoolOp[fields.op]]),
		bytes(id, 32, 'pool id'),
		poolAddress(fields.recipient),
		poolAddress(fields.relayer),
		i64(fields.expiryMs, 'expiryMs'),
		sha256(bytes(ciphertexts[0], CIPHERTEXT_LENGTH, 'ct0')),
		sha256(bytes(ciphertexts[1], CIPHERTEXT_LENGTH, 'ct1'))
	])));
}

function limbs(value: bigint, count: number): Buffer {
	const result = Buffer.alloc(count * 4);
	for (let index = 0; index < count; index++) {
		result.writeUInt32LE(Number((value >> BigInt(16 * index)) & 0xffffn), index * 4);
	}

	return(result);
}

/**
 * A spend's 64 public values, as the verifier takes them (u32 LE each, 256
 * bytes): root, nullifiers, commitments, amount and fee in 16-bit limbs,
 * then D in 16-bit limbs.
 */
export function publicValues(fields: ShieldedPoolSpendFields, id: ShieldedPoolBytes, ciphertexts: [ShieldedPoolBytes, ShieldedPoolBytes]): Buffer {
	checkSpendFields(fields);
	const d = bindingDigest(fields, id, ciphertexts);
	const dLimbs = Buffer.alloc(64);
	for (let index = 0; index < 16; index++) {
		dLimbs.writeUInt32LE(d.readUInt16LE(index * 2), index * 4);
	}

	return(Buffer.concat([
		digest(fields.root, 'root'),
		digest(fields.nullifiers[0], 'nf0'),
		digest(fields.nullifiers[1], 'nf1'),
		digest(fields.commitments[0], 'cm0'),
		digest(fields.commitments[1], 'cm1'),
		limbs(fields.amount, 4),
		limbs(fields.fee, 4),
		dLimbs
	]));
}

// #endregion

// #region Instructions

/** The state accounts each operation lists, in order. A spend lists its nullifiers' accounts, then the verifier's (the pool config's `verifier`). */
export function poolAccounts(pool: ShieldedPoolAccount, op: ShieldedPoolOpName, nullifiers?: [ShieldedPoolBytes, ShieldedPoolBytes], verifier?: ShieldedPoolAccount): ContractAccountMeta[] {
	const owner = accountAddress(pool);
	const config = (writable: boolean): ContractAccountMeta => ({ owner, id: poolIds.config, writable });
	const tree: ContractAccountMeta = { owner, id: poolIds.tree, writable: true };
	switch (op) {
		case 'init':
			return([config(true), tree]);
		case 'deposit':
			return([config(false), tree]);
		case 'transfer':
		case 'withdraw': {
			if (nullifiers === undefined || verifier === undefined) {
				throw(new Error('A spend lists its two nullifiers\' accounts and the verifier\'s'));
			}
			return([
				config(false),
				tree,
				{ owner, id: digest(nullifiers[0], 'nf0').toString('hex'), writable: true },
				{ owner, id: digest(nullifiers[1], 'nf1').toString('hex'), writable: true },
				{ owner: accountAddress(verifier), id: poolIds.verifier, writable: false }
			]);
		}
		case 'setDeposits':
			return([config(true)]);
	}
}

function instruction(pool: ShieldedPoolAccount, accounts: ContractAccountMeta[], data: Buffer): ContractInstruction {
	return({ contract: accountAddress(pool), accounts, data: data.toString('base64') });
}

export interface ShieldedPoolInitInput {
	token: ShieldedPoolAccount;
	verifier: ShieldedPoolAccount;
	networkId: bigint;
	/** The hash of the block that deployed the pool */
	salt: ShieldedPoolBytes;
	/** Notes count units of 10^unitExp base units of the token */
	unitExp: number;
}

/** Set the pool up; its caller becomes the admin. */
export function initInstruction(pool: ShieldedPoolAccount, input: ShieldedPoolInitInput): ContractInstruction {
	if (!Number.isInteger(input.unitExp) || input.unitExp < 0 || input.unitExp > MAX_UNIT_EXP) {
		throw(new Error(`unitExp must be an integer from 0 to ${MAX_UNIT_EXP}`));
	}
	return(instruction(pool, poolAccounts(pool, 'init'), Buffer.concat([
		Buffer.from([ShieldedPoolOp.init]),
		poolAddress(input.token),
		poolAddress(input.verifier),
		u64(input.networkId, 'networkId'),
		bytes(input.salt, 32, 'salt'),
		Buffer.from([input.unitExp])
	])));
}

/** A deposit's data: the note's inner hash, then its ciphertext. The amount is the call's fund, not data. */
export function depositInstruction(pool: ShieldedPoolAccount, inner: ShieldedPoolBytes, ciphertext: ShieldedPoolBytes): ContractInstruction {
	return(instruction(pool, poolAccounts(pool, 'deposit'), Buffer.concat([
		Buffer.from([ShieldedPoolOp.deposit]),
		digest(inner, 'inner'),
		bytes(ciphertext, CIPHERTEXT_LENGTH, 'ciphertext')
	])));
}

export interface ShieldedPoolDepositInput {
	pool: ShieldedPoolAccount;
	token: ShieldedPoolAccount;
	unitExp: number;
	/** Pool units: the note's value */
	units: bigint;
	inner: ShieldedPoolBytes;
	ciphertext: ShieldedPoolBytes;
	gasLimit?: bigint;
	validUntil?: Date;
}

/** A deposit call, funded with `units` of the pool token, for `KeetaContractsAnchorProvider.call` or `callBlock`. */
export function depositCall(input: ShieldedPoolDepositInput): KeetaContractsAnchorCallInput {
	if (input.units < 1n || input.units > U64_MAX) {
		throw(new Error('A deposit is 1 to 2^64 - 1 pool units'));
	}
	if (!Number.isInteger(input.unitExp) || input.unitExp < 0 || input.unitExp > MAX_UNIT_EXP) {
		throw(new Error(`unitExp must be an integer from 0 to ${MAX_UNIT_EXP}`));
	}

	return({
		instruction: depositInstruction(input.pool, input.inner, input.ciphertext),
		funds: [{ token: input.token, amount: input.units * (10n ** BigInt(input.unitExp)) }],
		gasLimit: input.gasLimit ?? SHIELDED_POOL_GAS_LIMIT.deposit,
		...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {})
	});
}

/** A transfer or withdraw: the spend fields, both ciphertexts, then the proof. `verifier` is the pool config's. */
export function spendInstruction(pool: ShieldedPoolAccount, fields: ShieldedPoolSpendFields, ciphertexts: [ShieldedPoolBytes, ShieldedPoolBytes], proof: Uint8Array, verifier: ShieldedPoolAccount): ContractInstruction {
	checkSpendFields(fields);
	if (proof.length < 1 || proof.length > MAX_PROOF_LENGTH) {
		throw(new Error(`A proof is 1 to ${MAX_PROOF_LENGTH} bytes, not ${proof.length}`));
	}
	const [nf0, nf1] = fields.nullifiers;
	return(instruction(pool, poolAccounts(pool, fields.op, [nf0, nf1], verifier), Buffer.concat([
		Buffer.from([ShieldedPoolOp[fields.op]]),
		digest(fields.root, 'root'),
		digest(nf0, 'nf0'),
		digest(nf1, 'nf1'),
		digest(fields.commitments[0], 'cm0'),
		digest(fields.commitments[1], 'cm1'),
		u64(fields.amount, 'amount'),
		u64(fields.fee, 'fee'),
		poolAddress(fields.recipient),
		poolAddress(fields.relayer),
		i64(fields.expiryMs, 'expiryMs'),
		bytes(ciphertexts[0], CIPHERTEXT_LENGTH, 'ct0'),
		bytes(ciphertexts[1], CIPHERTEXT_LENGTH, 'ct1'),
		Buffer.from(proof)
	])));
}

/** A spend call, valid until the spend's expiry, for the relayer to sign. `verifier` is the pool config's. */
export function spendCall(pool: ShieldedPoolAccount, fields: ShieldedPoolSpendFields, ciphertexts: [ShieldedPoolBytes, ShieldedPoolBytes], proof: Uint8Array, verifier: ShieldedPoolAccount, gasLimit: bigint = SHIELDED_POOL_GAS_LIMIT.spend): KeetaContractsAnchorCallInput {
	return({
		instruction: spendInstruction(pool, fields, ciphertexts, proof, verifier),
		gasLimit,
		validUntil: new Date(Number(fields.expiryMs))
	});
}

/** Admin only: open or close deposits. */
export function setDepositsInstruction(pool: ShieldedPoolAccount, open: boolean): ContractInstruction {
	return(instruction(pool, poolAccounts(pool, 'setDeposits'), Buffer.from([ShieldedPoolOp.setDeposits, open ? 1 : 0])));
}

/** A decoded transfer or withdraw */
export interface ShieldedPoolSpend extends ShieldedPoolSpendFields {
	root: Hex;
	nullifiers: [Hex, Hex];
	commitments: [Hex, Hex];
	recipient: string | null;
	relayer: string | null;
	ciphertexts: [Buffer, Buffer];
	proof: Buffer;
}

export type ShieldedPoolInstruction =
	{ op: 'init'; token: string; verifier: string; networkId: bigint; salt: Hex; unitExp: number; } |
	{ op: 'deposit'; inner: Hex; ciphertext: Buffer; } |
	ShieldedPoolSpend |
	{ op: 'setDeposits'; open: boolean; };

/** Decode an instruction's data, with the checks the pool makes on its layout and fields. */
export function parseInstruction(data: Uint8Array): ShieldedPoolInstruction {
	const raw = Buffer.from(data);
	const hex = (at: number): Hex => raw.subarray(at, at + DIGEST_LENGTH).toString('hex');
	const canonical = (at: number, name: string): Hex => digest(raw.subarray(at, at + DIGEST_LENGTH), name).toString('hex');
	const address = (at: number): string | null => decodePoolAddress(raw.subarray(at, at + ADDRESS_LENGTH));
	const required = (at: number, name: string): string => {
		const decoded = address(at);
		if (decoded === null) {
			throw(new Error(`The ${name} is the zero address`));
		}
		return(decoded);
	};
	const op = raw[0];
	switch (op) {
		case ShieldedPoolOp.init: {
			if (raw.length !== INIT_LENGTH || (raw[109] ?? 0xff) > MAX_UNIT_EXP) {
				throw(new Error('Bad init instruction'));
			}
			return({ op: 'init', token: required(1, 'token'), verifier: required(35, 'verifier'), networkId: raw.readBigUInt64LE(69), salt: hex(77), unitExp: raw[109] ?? 0 });
		}
		case ShieldedPoolOp.deposit: {
			if (raw.length !== DEPOSIT_LENGTH) {
				throw(new Error('Bad deposit instruction'));
			}
			return({ op: 'deposit', inner: canonical(1, 'inner'), ciphertext: Buffer.from(raw.subarray(33)) });
		}
		case ShieldedPoolOp.transfer:
		case ShieldedPoolOp.withdraw: {
			if (raw.length <= SPEND_HEADER_LENGTH) {
				throw(new Error('Bad spend instruction'));
			}
			const parsed: ShieldedPoolSpend = {
				op: op === ShieldedPoolOp.transfer ? 'transfer' : 'withdraw',
				root: canonical(1, 'root'),
				nullifiers: [canonical(33, 'nf0'), canonical(65, 'nf1')],
				commitments: [canonical(97, 'cm0'), canonical(129, 'cm1')],
				amount: raw.readBigUInt64LE(161),
				fee: raw.readBigUInt64LE(169),
				recipient: address(177),
				relayer: address(211),
				expiryMs: raw.readBigInt64LE(245),
				ciphertexts: [Buffer.from(raw.subarray(253, 1654)), Buffer.from(raw.subarray(1654, 3055))],
				proof: Buffer.from(raw.subarray(SPEND_HEADER_LENGTH))
			};
			checkSpendFields(parsed);
			return(parsed);
		}
		case ShieldedPoolOp.setDeposits: {
			if (raw.length !== 2 || (raw[1] !== 0 && raw[1] !== 1)) {
				throw(new Error('Bad setDeposits instruction'));
			}
			return({ op: 'setDeposits', open: raw[1] === 1 });
		}
		default:
			throw(new Error('Unknown pool operation'));
	}
}

// #endregion

// #region State

export interface ShieldedPoolConfig {
	version: number;
	depositsOpen: boolean;
	unitExp: number;
	networkId: bigint;
	token: string;
	verifier: string;
	admin: string;
	/** The hash of the block that deployed the pool */
	salt: Hex;
	poolId: Hex;
}

/** Decode the config account. */
export function parseConfig(data: Uint8Array): ShieldedPoolConfig {
	const raw = Buffer.from(data);
	if (raw.length !== CONFIG_LENGTH) {
		throw(new Error(`The pool config is ${CONFIG_LENGTH} bytes, not ${raw.length}`));
	}
	const version = raw[0] ?? 0;
	const flags = raw[1] ?? 0;
	const unitExp = raw[2] ?? 0;
	if (version !== SHIELDED_POOL_VERSION || (flags & ~1) !== 0 || unitExp > MAX_UNIT_EXP) {
		throw(new Error('Unknown pool config version or flags'));
	}
	const address = (at: number, name: string): string => {
		const decoded = decodePoolAddress(raw.subarray(at, at + ADDRESS_LENGTH));
		if (decoded === null) {
			throw(new Error(`The pool's ${name} is the zero address`));
		}
		return(decoded);
	};

	return({
		version,
		depositsOpen: (flags & 1) === 1,
		unitExp,
		networkId: raw.readBigUInt64LE(3),
		token: address(11, 'token'),
		verifier: address(45, 'verifier'),
		admin: address(79, 'admin'),
		salt: raw.subarray(113, 145).toString('hex'),
		poolId: raw.subarray(145, 177).toString('hex')
	});
}

export interface ShieldedPoolTree {
	/** The next leaf's index: how many commitments the tree holds */
	nextIndex: bigint;
	/** How many roots were ever pushed */
	rootCount: bigint;
	frontier: Buffer[];
	/** The ring as stored: slot `(rootCount - 1) % 128` is the latest */
	ring: Buffer[];
	latestRoot: Buffer;
	/** The roots a spend may anchor to, newest first */
	roots: Buffer[];
}

/** Decode the tree account. */
export function parseTree(data: Uint8Array): ShieldedPoolTree {
	const raw = Buffer.from(data);
	if (raw.length !== TREE_LENGTH) {
		throw(new Error(`The pool tree is ${TREE_LENGTH} bytes, not ${raw.length}`));
	}
	const nextIndex = raw.readBigUInt64LE(0);
	const rootCount = raw.readBigUInt64LE(8);
	if (rootCount === 0n || nextIndex > 1n << 32n) {
		throw(new Error('The pool tree is not initialized'));
	}
	const slice = (at: number, count: number): Buffer[] => Array.from({ length: count }, (_ignore, index) => Buffer.from(raw.subarray(at + (index * DIGEST_LENGTH), at + ((index + 1) * DIGEST_LENGTH))));
	const frontier = slice(16, TREE_DEPTH);
	const ring = slice(16 + (TREE_DEPTH * DIGEST_LENGTH), ROOT_RING_SIZE);
	const ringSize = BigInt(ROOT_RING_SIZE);
	const latest = Number((rootCount - 1n) % ringSize);
	const valid = Number(rootCount < ringSize ? rootCount : ringSize);
	const roots = Array.from({ length: valid }, (_ignore, age) => ring[(latest - age + ROOT_RING_SIZE) % ROOT_RING_SIZE] ?? Buffer.alloc(DIGEST_LENGTH));

	return({ nextIndex, rootCount, frontier, ring, latestRoot: roots[0] ?? Buffer.alloc(DIGEST_LENGTH), roots });
}

/** Whether a spend anchored to `root` would be accepted: a non-zero root still in the ring. */
export function hasRoot(tree: ShieldedPoolTree, root: ShieldedPoolBytes): boolean {
	const wanted = bytes(root, DIGEST_LENGTH, 'root');
	if (wanted.every((byte) => byte === 0)) {
		return(false);
	}

	return(tree.roots.some((entry) => entry.equals(wanted)));
}

// #endregion

// #region Events

interface SpendEventFields {
	anchor: Hex;
	nullifiers: [Hex, Hex];
	/** The index of the first commitment; the second is the next leaf */
	leaf: number;
	commitments: [Hex, Hex];
	ciphertexts: [Buffer, Buffer];
	fee: bigint;
	relayer: string | null;
	expiryMs: bigint;
	root: Hex;
}

export type ShieldedPoolEvent =
	{ event: 'init'; version: number; token: string; verifier: string; networkId: bigint; salt: Hex; unitExp: number; poolId: Hex; root: Hex; } |
	{ event: 'deposit'; leaf: number; cm: Hex; ciphertext: Buffer; amount: bigint; root: Hex; } |
	({ event: 'transfer'; } & SpendEventFields) |
	({ event: 'withdraw'; recipient: string; amount: bigint; } & SpendEventFields) |
	{ event: 'deposits'; open: boolean; };

const EVENT_KEYS: { readonly [name in ShieldedPoolEvent['event']]: readonly string[] } = {
	init: ['event', 'version', 'token', 'verifier', 'network', 'salt', 'unit_exp', 'pool_id', 'root'],
	deposit: ['event', 'leaf', 'cm', 'ct', 'amount', 'root'],
	transfer: ['event', 'anchor', 'nf0', 'nf1', 'leaf', 'cm0', 'cm1', 'ct0', 'ct1', 'fee', 'relayer', 'expiry', 'root'],
	withdraw: ['event', 'anchor', 'nf0', 'nf1', 'leaf', 'cm0', 'cm1', 'ct0', 'ct1', 'fee', 'relayer', 'expiry', 'root', 'recipient', 'amount'],
	deposits: ['event', 'open']
};

function isEventName(name: string | undefined): name is ShieldedPoolEvent['event'] {
	return(name !== undefined && Object.keys(EVENT_KEYS).includes(name));
}

/**
 * Decode one of the pool's events from its attributes, which must be the
 * keys of its kind, in order, each in its canonical form.
 */
export function parseEvent(attributes: readonly (readonly [key: string, value: string])[]): ShieldedPoolEvent {
	const name = attributes[0]?.[0] === 'event' ? attributes[0][1] : undefined;
	if (!isEventName(name)) {
		throw(new Error('Not a pool event'));
	}
	const keys = EVENT_KEYS[name];
	if (attributes.length !== keys.length || attributes.some(([key], index) => key !== keys[index])) {
		throw(new Error(`Malformed pool ${name} event`));
	}
	const values = new Map(attributes);
	const text = (key: string): string => values.get(key) ?? '';
	const number = (key: string, max: bigint, min = 0n): bigint => {
		const value = text(key);
		if (!/^(0|-?[1-9][0-9]*)$/u.test(value)) {
			throw(new Error(`Pool event ${key} is not a decimal number`));
		}
		const parsed = BigInt(value);
		if (parsed < min || parsed > max) {
			throw(new Error(`Pool event ${key} is out of range`));
		}
		return(parsed);
	};
	const hash = (key: string, canonical: boolean): Hex => {
		const value = text(key);
		if (!/^[0-9a-f]{64}$/u.test(value) || (canonical && !isCanonicalDigest(Buffer.from(value, 'hex')))) {
			throw(new Error(`Pool event ${key} is not a ${canonical ? 'canonical digest' : '32-byte hash'}`));
		}
		return(value);
	};
	const address = (key: string): string | null => {
		const value = text(key);
		if (!/^[0-9a-f]{68}$/u.test(value)) {
			throw(new Error(`Pool event ${key} is not an address`));
		}
		return(decodePoolAddress(Buffer.from(value, 'hex')));
	};
	const required = (key: string): string => {
		const decoded = address(key);
		if (decoded === null) {
			throw(new Error(`Pool event ${key} is the zero address`));
		}
		return(decoded);
	};
	const ciphertext = (key: string): Buffer => {
		const value = text(key);
		const decoded = Buffer.from(value, 'base64');
		if (decoded.length !== CIPHERTEXT_LENGTH || decoded.toString('base64') !== value) {
			throw(new Error(`Pool event ${key} is not a ciphertext`));
		}
		return(decoded);
	};
	const leaf = (key: string, last: bigint): number => Number(number(key, last));
	const spend = (): SpendEventFields => ({
		anchor: hash('anchor', true),
		nullifiers: [hash('nf0', true), hash('nf1', true)],
		leaf: leaf('leaf', U32_MAX - 1n),
		commitments: [hash('cm0', true), hash('cm1', true)],
		ciphertexts: [ciphertext('ct0'), ciphertext('ct1')],
		fee: number('fee', U64_MAX),
		relayer: address('relayer'),
		expiryMs: number('expiry', I64_MAX, I64_MIN),
		root: hash('root', true)
	});

	switch (name) {
		case 'init':
			return({
				event: 'init',
				version: Number(number('version', BigInt(SHIELDED_POOL_VERSION), BigInt(SHIELDED_POOL_VERSION))),
				token: required('token'),
				verifier: required('verifier'),
				networkId: number('network', U64_MAX),
				salt: hash('salt', false),
				unitExp: Number(number('unit_exp', BigInt(MAX_UNIT_EXP))),
				poolId: hash('pool_id', false),
				root: hash('root', true)
			});
		case 'deposit':
			return({ event: 'deposit', leaf: leaf('leaf', U32_MAX), cm: hash('cm', true), ciphertext: ciphertext('ct'), amount: number('amount', U64_MAX, 1n), root: hash('root', true) });
		case 'transfer':
			return({ event: 'transfer', ...spend() });
		case 'withdraw':
			return({ event: 'withdraw', ...spend(), recipient: required('recipient'), amount: number('amount', U64_MAX, 1n) });
		case 'deposits':
			return({ event: 'deposits', open: number('open', 1n) === 1n });
	}
}

/** A pool event with where it is on the pool's chain. */
export interface ShieldedPoolEventRecord {
	id: string;
	position: string;
	block: Hex;
	stapleTime: Date;
	event: ShieldedPoolEvent;
}

// #endregion

// #region Reading the network

/** Reads one pool's state and events, and refunds deposits that never ran. */
export class KeetaShieldedPoolClient {
	readonly contracts: Pick<KeetaContractsAnchorClient, 'getState' | 'listEvents' | 'refund'>;
	readonly pool: string;

	constructor(contracts: Pick<KeetaContractsAnchorClient, 'getState' | 'listEvents' | 'refund'>, pool: ShieldedPoolAccount) {
		this.contracts = contracts;
		this.pool = accountAddress(pool);
	}

	/** The pool's config; `null` before Init. */
	async config(): Promise<ShieldedPoolConfig | null> {
		const { data } = await this.contracts.getState(this.pool, poolIds.config);
		return(data === null ? null : parseConfig(data));
	}

	/** The commitment tree and its ring of recent roots; `null` before Init. Read it again right before each proof. */
	async tree(): Promise<ShieldedPoolTree | null> {
		const { data } = await this.contracts.getState(this.pool, poolIds.tree);
		return(data === null ? null : parseTree(data));
	}

	/** Whether a nullifier was spent. */
	async isSpent(nullifier: ShieldedPoolBytes): Promise<boolean> {
		const { data } = await this.contracts.getState(this.pool, digest(nullifier, 'nullifier'));
		return(data !== null && data.length > 0);
	}

	/**
	 * A page of the pool's events, decoded, after `after` (from Init if
	 * absent). A page of `limit` events is final; a shorter one is the head,
	 * which grows.
	 */
	async events(options: { after?: string | null; limit?: number; } = {}): Promise<{ events: ShieldedPoolEventRecord[]; after: string | null; }> {
		const page = await this.contracts.listEvents(this.pool, options);
		return({
			events: page.events.map((event: KeetaContractsAnchorEvent) => ({ id: event.id, position: event.position, block: event.block, stapleTime: event.stapleTime, event: parseEvent(event.attributes) })),
			after: page.after
		});
	}

	/** Take back the funds of a deposit call that never ran (see `KeetaContractsAnchorClient.refund`). */
	async refundDeposit(callBlock: KeetaNetBlock): Promise<void> {
		const callIndex = callBlock.operations.findIndex((operation) => operation.type === KeetaNetLib.Block.OperationType.CONTRACT_CALL && operation.contract.publicKeyString.get() === this.pool);
		if (callIndex < 0) {
			throw(new Error('The block carries no call to this pool'));
		}
		await this.contracts.refund(callBlock, callIndex);
	}
}

// #endregion
