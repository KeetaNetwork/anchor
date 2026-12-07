import type { TokenAddress, TokenPublicKeyString } from '@keetanetwork/keetanet-client/lib/account.js';
import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import * as CurrencyInfo from '@keetanetwork/currency-info';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { ChainLocationType } from '../services/asset-movement/common.js';

export type KeetaNetAccount = InstanceType<typeof KeetaNetLib.Account>;
export type KeetaNetStorageAccount = InstanceType<typeof KeetaNetLib.Account<typeof KeetaNetLib.Account.AccountKeyAlgorithm.STORAGE>>;
export type KeetaNetToken = InstanceType<typeof KeetaNetLib.Account<typeof KeetaNetLib.Account.AccountKeyAlgorithm.TOKEN>>;
export type KeetaNetTokenPublicKeyString = ReturnType<InstanceType<typeof KeetaNetLib.Account<typeof KeetaNetLib.Account.AccountKeyAlgorithm.TOKEN>>['publicKeyString']['get']>;

export type HexString = `0x${string}`;

export type CurrencySearchCanonical = CurrencyInfo.ISOCurrencyCode | `$${string}`; /* XXX:TODO */
export type CurrencySearchInput = CurrencySearchCanonical | CurrencyInfo.Currency;

export type TokenSearchInput = TokenAddress | TokenPublicKeyString;
export type TokenSearchCanonical = TokenPublicKeyString;

type ChainAssetType = {
	evm: HexString;
} & {
	[K in 'solana' | 'bitcoin' | 'tron' | 'monero']: string;
}

export type ExternalChainLocationType = Exclude<ChainLocationType, 'keeta'>;
export type ExternalChainAsset<T extends ExternalChainLocationType = ExternalChainLocationType> = {
	[K in T]: `${K}:${ChainAssetType[K]}`
}[T];

export type EVMAsset = ExternalChainAsset<'evm'>;
export type TronAsset = ExternalChainAsset<'tron'>;
export type SolanaAsset = ExternalChainAsset<'solana'>;
export type BitcoinAsset = ExternalChainAsset<'bitcoin'>;
export type MoneroAsset = ExternalChainAsset<'monero'>;
export type ChainAssetString = ExternalChainAsset | TokenPublicKeyString;
export type MovableAssetSearchInput = CurrencySearchInput | TokenSearchInput | ChainAssetString;
export type MovableAssetSearchCanonical = CurrencySearchCanonical | TokenSearchCanonical | ChainAssetString;
export type MovableAsset = TokenAddress | TokenPublicKeyString | CurrencySearchInput | ChainAssetString;

export function toEVMAsset(input: HexString): EVMAsset {
	return(`evm:${input}`);
}

function isHexString(input: unknown): input is HexString {
	if (typeof input === 'string' && input.startsWith('0x')) {
		return(true);
	}

	return(false);
}

export function parseEVMAsset(input: EVMAsset): HexString {
	const parts = input.split(':');
	if (parts.length !== 2 || parts[0] !== 'evm') {
		throw(new Error('Invalid EVMAsset string'));
	}

	const value = parts[1];
	if (!isHexString(value)) {
		throw(new Error('Invalid hex string in EVMAsset'));
	}

	return(value);
}

export function isEVMAsset(input: unknown): input is EVMAsset {
	return(typeof input === 'string' && input.startsWith('evm:0x'));
}

export function eip55ChecksumHexAddress(input: HexString): HexString {
	const lower = input.slice(2).toLowerCase();
	const hashHex = bytesToHex(keccak_256(utf8ToBytes(lower)));

	let result = '0x';
	for (let i = 0; i < lower.length; i++) {
		const char = lower[i] ?? '';
		const hashNibble = parseInt(hashHex[i] ?? '0', 16);
		result += hashNibble >= 8 ? char.toUpperCase() : char;
	}

	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	return(result as HexString);
}

export type EVMChecksumCache = Map<string, EVMAsset>;

export function checksumEVMAsset(input: EVMAsset, cache?: EVMChecksumCache): EVMAsset {
	if (cache) {
		const cached = cache?.get(input);
		if (cached !== undefined) {
			return(cached);
		}
	}

	const formatted = toEVMAsset(eip55ChecksumHexAddress(parseEVMAsset(input)));

	if (cache) {
		cache.set(input, formatted);
	}

	return(formatted);
}

export function normalizeChainAssetCasing<T extends string>(input: T, cache?: EVMChecksumCache): T {
	if (isEVMAsset(input)) {
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		return(checksumEVMAsset(input, cache) as T);
	}

	return(input);
}

export function toTronAsset(input: string): TronAsset {
	return(`tron:${input}`);
}

export function parseTronAsset(input: TronAsset): string {
	const parts = input.split(':');
	if (parts.length !== 2 || parts[0] !== 'tron') {
		throw(new Error('Invalid TronAsset string'));
	}

	const value = parts[1];
	if (!value || typeof value !== 'string' || value.length === 0) {
		throw(new Error('Invalid hex string in TronAsset'));
	}

	return(value);
}

export function isTronAsset(input: unknown): input is TronAsset {
	return(typeof input === 'string' && input.startsWith('tron:'));
}

export function toSolanaAsset(input: string): SolanaAsset {
	return(`solana:${input}`);
}

export function parseSolanaAsset(input: SolanaAsset): string {
	const parts = input.split(':');
	if (parts.length !== 2 || parts[0] !== 'solana') {
		throw(new Error('Invalid SolanaAsset string'));
	}

	const value = parts[1];
	if (!value || typeof value !== 'string' || value.length === 0) {
		throw(new Error('Invalid string in SolanaAsset'));
	}

	return(value);
}

export function isSolanaAsset(input: unknown): input is SolanaAsset {
	return(typeof input === 'string' && input.startsWith('solana:'));
}

export function isBitcoinAsset(input: unknown): input is BitcoinAsset {
	return(typeof input === 'string' && input.startsWith('bitcoin:'));
}

export function isMoneroAsset(input: unknown): input is MoneroAsset {
	return(typeof input === 'string' && input.startsWith('monero:'));
}

// XXX:TODO We should eventually refactor these to be shared between location and asset, so we can have one source of truth per location
export function isExternalChainAsset<T extends ExternalChainLocationType = ExternalChainLocationType>(input: unknown, type?: T): input is ExternalChainAsset<T> {
	const checks: {
		[K in ExternalChainLocationType]: (input: unknown) => boolean;
	} = {
		evm: isEVMAsset,
		solana: isSolanaAsset,
		tron: isTronAsset,
		bitcoin: isBitcoinAsset,
		monero: isMoneroAsset
	};

	if (type) {
		return(checks[type](input));
	} else {
		return(Object.values(checks).some(check => check(input)));
	}
}

export function convertAssetSearchInputToCanonical(input: MovableAssetSearchInput, cache?: EVMChecksumCache): MovableAssetSearchCanonical {
	if (input instanceof CurrencyInfo.Currency || CurrencyInfo.Currency.isCurrencyCode(input) || CurrencyInfo.Currency.isISOCurrencyNumber(input)) {
		if (CurrencyInfo.Currency.isCurrencyCode(input)) {
			return(input);
		} else if (CurrencyInfo.Currency.isISOCurrencyNumber(input)) {
			input = new CurrencyInfo.Currency(input);
		}

		return(input.code);
	} else {
		if (typeof input === 'string') {
			return(normalizeChainAssetCasing(input, cache));
		}

		input.assertKeyType(KeetaNetLib.Account.AccountKeyAlgorithm.TOKEN);
		return(input.publicKeyString.get());
	}
}

/** Compare movable assets after canonicalizing representation (EVM casing, token public keys, currency codes). */
export function isMovableAssetEqual(a: MovableAsset, b: MovableAsset, cache?: EVMChecksumCache): boolean {
	return(convertAssetSearchInputToCanonical(a, cache) === convertAssetSearchInputToCanonical(b, cache));
}
