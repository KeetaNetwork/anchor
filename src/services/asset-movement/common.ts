import type { ServiceMetadata } from '../../lib/resolver.ts';
import type * as CurrencyInfo from '@keetanetwork/currency-info';
import type { AccountKeyAlgorithm, GenericAccount, IdentifierKeyAlgorithm, TokenPublicKeyString } from '@keetanetwork/keetanet-client/lib/account.js';
import type { JSONSerializable, ToJSONSerializable } from '@keetanetwork/keetanet-client/lib/utils/conversion.js';
import type { HTTPSignedField } from '../../lib/http-server/common.js';
import type { Signable } from '../../lib/utils/signing.js';
import type { SharableCertificateAttributes } from '../../lib/certificates.js';
import * as KeetaNet from '@keetanetwork/keetanet-client';
import { KeetaAnchorUserError, type KeetaAnchorError } from '../../lib/error.js';
import type { AssetLocationLike, AssetLocationString, AssetLocationInput, AssetLocationCanonical, ChainLocationString } from './lib/location.js';
import { convertAssetLocationInputToCanonical } from './lib/location.js';
import type { BankAccountAddressObfuscated, BankAccountAddressResolved, MobileWalletAddressObfuscated, MobileWalletAddressResolved } from './lib/data/addresses/types.generated.js';
import type { HexString, KeetaNetAccount, MovableAsset, MovableAssetSearchCanonical, CurrencySearchCanonical, ExternalChainLocationType, ExternalChainAsset, EVMChecksumCache } from '../../lib/asset.js';
import { convertAssetSearchInputToCanonical, isMovableAssetEqual } from '../../lib/asset.js';
import { assertKeetaAssetMovementAnchorAdditionalKYCNeededErrorJSONProperties, assertKeetaAssetMovementAnchorKYCPendingReviewErrorJSONProperties, assertKeetaAssetMovementAnchorKYCShareNeededErrorJSONProperties, assertKeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties, assertKeetaAssetMovementAnchorUserActionNeededErrorJSONProperties, assertKeetaAssetMovementAnchorAccountStatusEntry } from './common.generated.js';
import type { ClientRenderableContent } from '../../lib/metadata.types.js';
import type { TokenMetadata } from '../../lib/token-metadata.js';
import type { DistributiveOmit } from '@keetanetwork/keetanet-client/lib/utils/helper.js';
import type { ACLPermissionRequirement } from '@keetanetwork/keetanet-client/lib/ledger/types.js';
import type { Certificate } from '@keetanetwork/keetanet-client/lib/utils/certificate.js';
import type { UserClientBuilder } from '@keetanetwork/keetanet-client/client/builder.js';
import { objectToSignable } from '../../lib/utils/signing.js';
import { assertNever } from '../../lib/utils/never.js';

export * from './lib/data/addresses/types.generated.js';

export * from './lib/location.js';

export * from './common.generated.js';

export type {
	HexString,
	KeetaNetAccount,
	KeetaNetTokenPublicKeyString,
	EVMAsset,
	TronAsset,
	SolanaAsset,
	ChainAssetString,
	MovableAssetSearchInput,
	MovableAssetSearchCanonical,
	MovableAsset,
	CurrencySearchCanonical,
	CurrencySearchInput,
	TokenSearchInput,
	TokenSearchCanonical
} from '../../lib/asset.js';

export {
	toEVMAsset,
	parseEVMAsset,
	isEVMAsset,
	toTronAsset,
	parseTronAsset,
	isTronAsset,
	toSolanaAsset,
	parseSolanaAsset,
	isSolanaAsset,
	convertAssetSearchInputToCanonical,
	isExternalChainAsset,
	isMovableAssetEqual
} from '../../lib/asset.js';

export type ISOCountryCode = CurrencyInfo.ISOCountryCode;

type RailOrRails = Rail | Rail[];

/**
 * Search criteria for filtering asset movement rails when searching for supported rails for a given transfer.
 * This can be either a single rail or an array of rails, and can be specified for inbound, outbound or common rails.
 *
 * If a single rail or array of rails is provided, it will be applied to both inbound and outbound rails.
 * If separate inbound and outbound rails are provided, they will be applied to their respective directions.
 *
 * For both methods, this will look for providers that support at least one of the specified rails in the respective direction(s).
 * For example, if { inbound: ['ACH', 'WIRE'] } is provided, it will match providers that support either ACH or WIRE inbound rails.
 */
export type AssetMovementRailSearchInput = RailOrRails | ({ inbound: RailOrRails; outbound?: RailOrRails } | { inbound?: RailOrRails; outbound: RailOrRails });

export type ProviderSearchInput = {
	asset?: MovableAsset | AssetPair;
	from?: AssetLocationInput;
	to?: AssetLocationInput;
	rail?: AssetMovementRailSearchInput;
}

// A given asset should have a location and ID for the contract or public key for that asset
export interface Asset {
	location?: AssetLocationString;
	/**
	 * Keeta token public key string, external chain asset, ticker, or a currency code
	 */
	id: AssetMetadataTargetValue;
}

export type FiatPullRails = 'ACH_DEBIT' | 'CARD_PULL';
export type FiatPushRails = 'ACH' | 'WIRE' | 'PIX_PUSH' | 'SPEI_PUSH' | 'WIRE_INTL_PUSH' | 'SEPA_PUSH' | 'MOBILE_WALLET' | 'INTERAC_PUSH' | 'FPS_PUSH' | 'CARD_PUSH' | 'HK_FPS_PUSH' | 'BCR_PAY_PUSH' | 'DUIT_NOW_PUSH' | 'PAY_NOW_PUSH' | 'UPI_PUSH' | 'BRE_B_PUSH' | 'CA_PUSH' | 'AE_PUSH' | 'RTP_PUSH' | 'AR_PUSH' | 'AU_PUSH' | 'GG_PUSH' | 'BD_PUSH' | 'BJ_PUSH' | 'BF_PUSH' | 'CL_PUSH' | 'CN_PUSH' | 'CO_PUSH' | 'CK_PUSH' | 'CR_PUSH' | 'CZ_PUSH' | 'DK_PUSH' | 'EG_PUSH' | 'SV_PUSH' | 'FO_PUSH' | 'GM_PUSH' | 'GH_PUSH' | 'GI_PUSH' | 'GL_PUSH' | 'GT_PUSH' | 'GN_PUSH' | 'ID_PUSH' | 'IM_PUSH' | 'IL_PUSH' | 'CI_PUSH' | 'JM_PUSH' | 'JP_PUSH' | 'JE_PUSH' | 'JO_PUSH' | 'KE_PUSH' | 'KI_PUSH' | 'MA_PUSH' | 'NP_PUSH' | 'NZ_PUSH' | 'NG_PUSH' | 'PK_PUSH' | 'PE_PUSH' | 'PH_PUSH' | 'SN_PUSH' | 'ZA_PUSH' | 'KR_PUSH' | 'LK_PUSH' | 'TZ_PUSH' | 'TH_PUSH' | 'TG_PUSH' | 'TN_PUSH' | 'TR_PUSH' | 'TV_PUSH' | 'UG_PUSH' | 'VN_PUSH' | 'ZM_PUSH';
export type FiatRails = FiatPullRails | FiatPushRails;
export type CryptoRails =  'KEETA_SEND' | 'EVM_SEND' | 'EVM_CALL' | 'SOLANA_SEND' | 'BITCOIN_SEND' | 'TRON_SEND' | 'MONERO_SEND';
export type Rail = FiatRails | CryptoRails;

// Rails can be inbound, outbound or common (inbound and outbound)
export interface AssetWithRails extends Asset {
	rails: (({
		inbound: RailOrRailWithExtendedDetails[];
		outbound?: RailOrRailWithExtendedDetails[];
	} | {
		inbound?: RailOrRailWithExtendedDetails[];
		outbound: RailOrRailWithExtendedDetails[];
	} | {
		inbound?: never;
		outbound?: never;
	}) & {
		common?: RailOrRailWithExtendedDetails[];
	});
};

// A given asset path should consist of exactly one tuple of locations
export interface AssetPath {
	/**
	 * The asset or asset pair for this path, with from and to locations supporting the assets in the pair
	 */
	pair: [ AssetWithRails, AssetWithRails ];

	/**
	 * KYC providers which this Asset Movement Provider
	 * supports (DN) -- if not specified,
	 * then it does not require KYC.
	 */
	kycProviders?: string[];
};

export interface AnchorTokenLocationMetadata extends TokenMetadata {
	displayName?: string;
	ticker?: `$${string}`;
}

export type PerChainLocationMetadata<Chain extends ExternalChainLocationType = ExternalChainLocationType> = {
	assets?: {
		[AssetId in ExternalChainAsset<Chain>]?: AnchorTokenLocationMetadata | undefined;
	}
};

type ExtractLocationTypeFromString<I extends ChainLocationString> = I extends ChainLocationString<infer R extends ExternalChainLocationType> ? R : never;

export type AnchorCustomLocationMetadata = {
	[Location in ChainLocationString<ExternalChainLocationType>]?: PerChainLocationMetadata<ExtractLocationTypeFromString<Location>> | undefined;
};

export type AssetMetadataTargetValue = TokenPublicKeyString | CurrencySearchCanonical | `$${string}` | ExternalChainAsset;
export interface SupportedAssetsMetadata {
	asset: AssetMetadataTargetValue | [ AssetMetadataTargetValue, AssetMetadataTargetValue ];
	paths: AssetPath[];
}


export interface RailWithExtendedDetails {
	rail: Rail;

	/**
	 * An estimate of the time it will take for a transfer using this rail to complete, in milliseconds. This can be a single number or a tuple representing an estimated range [min, max].
	 */
	estimatedTransferTimeMs?: number | [ minEstimateMs: number, maxEstimateMs: number ];

	/**
	 * Minimum/Maximum transfer value details for this rail, if applicable.
	 */
	estimatedTransferValueRange?: {
		/**
		 * Min/max transfer value range, as a string in the asset's smallest unit (e.g. cents for USD, or 1/(10**6) for USDC).
		 */
		value: [ string | undefined, string | undefined ];

		/**
		 * The asset in which the min transfer value is denominated. If omitted, it is assumed to be the same as the source asset being transferred.
		 */
		asset?: MovableAssetSearchCanonical;
	}

	/**
	 * Fee estimate details for this rail, if applicable.
	 */
	estimatedFee?: {
		fixedFee?: {
			/**
			 * Transfer fixed fee, as a string in the asset's smallest unit (e.g. cents for USD, or 1/(10**6) for USDC).
			 */
			value: string;

			/**
			 * The asset in which the fixed fee is denominated. If omitted, it is assumed to be the same as the source asset being transferred.
			 */
			asset?: MovableAssetSearchCanonical;
		}

		/**
		 * Estimated transfer variable fee in basis points (bps). 1 bps = 0.01%
		 */
		variableFeeBps?: number;
	}

	/**
	 * Supported operations for this rail
	 */
	supportedOperations?: {
		/**
		 * Whether this rail supports creating persistent forwarding addresses for (unmanaged) transfers
		 */
		createPersistentForwarding?: boolean;

		/**
		 * Whether this rail supports initiating (managed) transfers
		 */
		initiateTransfer?: boolean;
	}
}

export type RailOrRailWithExtendedDetails = Rail | RailWithExtendedDetails;


export function commonJSONStringify(input: unknown): string {
	return(JSON.stringify(input, function(_, value: unknown) {
		if (typeof value === 'bigint') {
			return(String(value));
		} else if (KeetaNet.lib.Account.isInstance(value)) {
			return(value.publicKeyString.get());
		}

		return(value);
	}));
}

export type AssetPair<From extends MovableAsset = MovableAsset, To extends MovableAsset = MovableAsset> = { from: From; to: To; };
export type AssetOrPair = MovableAsset | AssetPair;

export type AssetPairCanonical<From extends MovableAssetSearchCanonical = MovableAssetSearchCanonical, To extends MovableAssetSearchCanonical = MovableAssetSearchCanonical> = { from: From; to: To; };
export type AssetOrPairCanonical = MovableAssetSearchCanonical | AssetPairCanonical;

export function isAssetPairLike(input: unknown): input is AssetPair {
	return(typeof input === 'object' && input !== null && 'from' in input && 'to' in input);
}

export function toAssetPair(input: AssetOrPair): AssetPair {
	if (isAssetPairLike(input)) {
		return(input);
	}

	return({ from: input, to: input });
}

/**
 * Returns true when `asset` matches `expected`.
 * A single asset matches either leg of an expected pair; pairs require both legs to match.
 */
export function doesAssetOrPairMatch(asset: AssetOrPair, expected: AssetOrPair, cache?: EVMChecksumCache): boolean {
	const expectedPair = toAssetPair(expected);

	if (isAssetPairLike(asset)) {
		return(isMovableAssetEqual(asset.from, expectedPair.from, cache) && isMovableAssetEqual(asset.to, expectedPair.to, cache));
	} else {
		return(isMovableAssetEqual(asset, expectedPair.from, cache) || isMovableAssetEqual(asset, expectedPair.to, cache));
	}
}


export function convertAssetOrPairSearchInputToCanonical(input: MovableAsset): MovableAssetSearchCanonical;
export function convertAssetOrPairSearchInputToCanonical(input: AssetPair): AssetPairCanonical;
export function convertAssetOrPairSearchInputToCanonical(input: AssetOrPair): AssetOrPairCanonical;
export function convertAssetOrPairSearchInputToCanonical(input: AssetOrPair): AssetOrPairCanonical {
	if (isAssetPairLike(input)) {
		return({
			from: convertAssetSearchInputToCanonical(input.from),
			to: convertAssetSearchInputToCanonical(input.to)
		});
	} else {
		return(convertAssetSearchInputToCanonical(input));
	}
}


export type Operations = NonNullable<ServiceMetadata['services']['assetMovement']>[string]['operations'];
export type OperationNames = keyof Operations;

export type PersistentAddressReference = { type: 'persistent-address'; persistentAddressId: string; };
export type PersistentAddressTemplateReference = { type: 'persistent-address-template'; persistentAddressTemplateId: string; };
export type PersistentAddressOrTemplateReference = PersistentAddressReference | PersistentAddressTemplateReference;
export type RecipientResolved = AddressResolved | PersistentAddressOrTemplateReference;

/**
 * Optional deposit message to include with the transfer, ex: for wire this is a reference note.
 */
type AddressDepositMessage = string;

type ConvertToExternalRequest<
	Internal extends object,
	Overrides,
	Signed = { signed?: HTTPSignedField | undefined }
> =
	ToJSONSerializable<Omit<Internal, keyof Overrides>> &
	Overrides &
	Signed;

/**
 * The client-side request type for initiating an asset transfer via the Keeta Asset Movement Anchor service
 */
export interface KeetaAssetMovementAnchorInitiateTransferClientRequest {
	/**
	 * Optional KeetaNet account to use for signing the request
	 */
	account?: KeetaNetAccount | undefined;

	/**
	 * The asset or asset pair to transfer, if a pair is given the from and to locations must support both assets in the pair
	 */
	asset: AssetOrPair;

	/**
	 * The source location for the asset transfer
	 */
	from: {
		location: AssetLocationLike;

		/**
		 * If sending from a persistent address (ex ACH pull), this would be the account the user wants to debit from
		 */
		source?: PersistentAddressOrTemplateReference;
	};

	/**
	 * The destination location and recipient for the asset transfer
	 */
	to: {
		location: AssetLocationLike;
		recipient: RecipientResolved;
		depositMessage?: AddressDepositMessage;
	};

	/**
	 * The amount of the asset to transfer, as a string in the asset's smallest unit (e.g. cents for USD).
	 */
	value: string | bigint;

	/**
	 * Optional list of allowed rails for the transfer, the service should throw an error if none of the allowed rails are available
	 */
	allowedRails?: Rail[];
}

// Takes in object (T), mark certain keys (K) as optional, and keep the rest required
type PartialKeys<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>> & Partial<Pick<T, K>>;

export interface KeetaAssetMovementAnchorSimulateTransferClientRequest extends Omit<KeetaAssetMovementAnchorInitiateTransferClientRequest, 'to'> {
	to: PartialKeys<KeetaAssetMovementAnchorInitiateTransferClientRequest['to'], 'recipient'>;
}

/**
 * The serialized HTTP Body for the {@link KeetaAssetMovementAnchorInitiateTransferClientRequest} request
 */
export type KeetaAssetMovementAnchorInitiateTransferRequest = ConvertToExternalRequest<KeetaAssetMovementAnchorInitiateTransferClientRequest, {
	asset: AssetOrPairCanonical;
	from: { location: AssetLocationCanonical; source?: PersistentAddressOrTemplateReference; };
	to: { location: AssetLocationCanonical; recipient: RecipientResolved; depositMessage?: AddressDepositMessage; };
}>;

export type KeetaAssetMovementAnchorSimulateTransferRequest = Omit<KeetaAssetMovementAnchorInitiateTransferRequest, 'to'> & {
	to: PartialKeys<KeetaAssetMovementAnchorInitiateTransferRequest['to'], 'recipient'>;
};

export function getKeetaAssetMovementAnchorInitiateTransferRequestSigningData(input: KeetaAssetMovementAnchorInitiateTransferClientRequest | KeetaAssetMovementAnchorInitiateTransferRequest | KeetaAssetMovementAnchorSimulateTransferRequest | KeetaAssetMovementAnchorSimulateTransferClientRequest): Signable {
	return(objectToSignable({
		asset: convertAssetOrPairSearchInputToCanonical(input.asset),
		from: { location: convertAssetLocationInputToCanonical(input.from.location) },
		to: { location: convertAssetLocationInputToCanonical(input.to.location), recipient: input.to.recipient, depositMessage: input.to.depositMessage },
		value: String(input.value)
	}));
}

export function getKeetaAssetMovementAnchorSimulateTransferRequestSigningData(input: KeetaAssetMovementAnchorSimulateTransferClientRequest | KeetaAssetMovementAnchorSimulateTransferRequest): Signable {
	return(getKeetaAssetMovementAnchorInitiateTransferRequestSigningData(input));
}


type FixedFeeLineItemType = 'RAIL' | 'NETWORK' | 'PROVIDER' | 'OTHER';
type VariableFeeLineItemType = 'VALUE_VARIABLE';

interface AssetWithLocation {
	id: MovableAssetSearchCanonical;
	location: AssetLocationString;
}

export type AssetOrAssetWithLocation = AssetWithLocation | MovableAssetSearchCanonical;

/**
 * Fee line item type in an asset transfer fee breakdown, showing the purpose of each fee line item.
 */
export type AssetFeeLineItemType = VariableFeeLineItemType | FixedFeeLineItemType;

interface BaseAssetFeeLineItem<Purpose extends AssetFeeLineItemType> {
	/**
	 * The purpose of the fee line item. @see AssetFeeLineItemType
	 */
	purpose: Purpose;

	/**
	 * The asset in which the fee line item is denominated. If omitted, it is assumed to be the same as the asset being transferred.
	 */
	asset?: AssetOrAssetWithLocation;

	/**
	 * Additional details about this fee line item that (optionally) can be rendered in the client application.
	 */
	details?: ClientRenderableContent;
}

interface FixedFeeLineItem extends BaseAssetFeeLineItem<FixedFeeLineItemType> {
	/**
	 * The amount of the fee line item, as a string in the asset's smallest unit (e.g. cents for USD).
	 */
	value: string;
}

interface VariableFeeLineItemUnresolved extends BaseAssetFeeLineItem<VariableFeeLineItemType> {
	/**
	 * The basis points (bps) for the variable fee, where 1 bps = 0.01%. For example, a value of 25 would represent a 0.25% fee on the transfer value.
	 */
	basisPoints: number;
}

interface VariableFeeLineItemResolved extends BaseAssetFeeLineItem<VariableFeeLineItemType> {
	basisPoints?: VariableFeeLineItemUnresolved['basisPoints'];

	/**
	 * The resolved amount of the variable fee line item, as a string in the asset's smallest unit (e.g. cents for USD). This should be provided if the total fee breakdown is being provided before the transfer is executed, and can be used by clients to show an estimated fee amount for variable fees. If not provided, clients can calculate an estimated variable fee amount by applying the basis points to the transfer value.
	 */
	value: string;
}

export type ResolvedFeeLineItem = FixedFeeLineItem | VariableFeeLineItemResolved;
export type UnresolvedFeeLineItem = FixedFeeLineItem | VariableFeeLineItemUnresolved;

type BaseAssetFeeBreakdown<LineItemType extends ResolvedFeeLineItem | UnresolvedFeeLineItem> = {
	lineItems: LineItemType[];
} & ({
	total?: never;
	totalPricedIn?: never;
} | {
	lineItems: LineItemType[];

	/**
	 * The total fee amount, as a string in the asset's smallest unit (e.g. cents for USD). If omitted, the total is assumed to be the sum of the line items.
	 */
	total: string;

	/**
	 * The total fee amount priced in a canonical asset. If omitted, the total is assumed to be in the asset being transferred. Only valid when `total` is provided.
	 */
	totalPricedIn?: AssetOrAssetWithLocation;
});

/**
 * Breakdown of fees for an asset transfer, including line items and an optional total amount.
 */
export type AssetFeeBreakdown = BaseAssetFeeBreakdown<ResolvedFeeLineItem>;

/**
 * Breakdown of fees for an asset transfer with unresolved variable fee line items, where the basis points are provided but the exact fee amount is not yet resolved. This can be used for transfer instructions that are returned before execution, where the variable fee amount cannot be calculated until the transfer value is finalized.
 */
export type PersistentAddressAssetFeeBreakdown = BaseAssetFeeBreakdown<UnresolvedFeeLineItem>;

/**
 * An instruction on how to complete a transfer, ex: where to send tokens, or where to wire USD.
 */
export type AssetTransferInstructions = ({
	type: 'KEETA_SEND';

	/**
	 * The location from which to send the asset for this instruction, this will only be a keeta chain location.
	 */
	location: AssetLocationLike;

	/**
	 * The keeta wallet address to send to
	 */
	sendToAddress: ReturnType<GenericAccount['publicKeyString']['get']>;

	/**
	 * Amount to send, as a string in the asset's smallest unit.
	 */
	value: string;

	/**
	 * The token address to send.
	 */
	tokenAddress: TokenPublicKeyString;

	/**
	 * If provided, the value to put in the external field of the send operation.
	 */
	external?: string;
} | {
	type: 'EVM_SEND';
	/**
	 * The EVM location from which to send the asset for this instruction.
	 */
	location: AssetLocationLike;

	/**
	 * EVM address to send to
	 */
	sendToAddress: HexString;

	/**
	 * Amount to send, as a string in the asset's smallest unit.
	 */
	value: string;

	/**
	 * The EVM token contract address to send.
	 */
	tokenAddress: HexString;
} | {
	/**
	 * An EVM contract call instruction, used for assets that require contract interaction to transfer (ex: ERC20 contract deposit() method).
	 */
	type: 'EVM_CALL';

	/**
	 * The EVM location on which the contract call should be made.
	 */
	location: AssetLocationLike;

	/**
	 * The EVM contract address to call.
	 */
	contractAddress: HexString;

	/**
	 * The method name to call on the contract. Should be either the full method signature (ex: deposit(uint256 value)), or the hashed method ID.
	 */
	contractMethodName: string;

	/**
	 * The arguments to pass to the contract method, as an array of strings.
	 */
	contractMethodArgs: string[];
} | {
	type: FiatPushRails;

	/**
	 * The resolved bank account address details to send funds to
	 */
	account: BankAccountAddressResolved;

	depositMessage?: AddressDepositMessage;

	/**
	 * Amount to send, as a string in the asset's smallest unit (e.g. cents for USD).
	 */
	value: string;
} |
/**
 * Instructions when pulling funds from a persistent address.
 * If the user wants to execute this instruction, they will need to call the executeInstruction endpoint with the transfer id
 */
{
	type: FiatPullRails;

	/**
	 * The previously created persistent address template or persistent address to pull funds from
	 */
	pullFrom: PersistentAddressOrTemplateReference;
} | {
	type: 'TRON_SEND';
	location: AssetLocationLike;

	/**
	 * Tron address to send to
	 */
	sendToAddress: string;

	/**
	 * Amount to send, as a string in the asset's smallest unit (e.g. SUN for TRX).
	 */
	value: string;

	/**
	 * TRC20 token contract address if non-TRX.
	 * Omitting will indicate native TRX.
	 */
	tokenAddress?: string;
} | {
	type: 'BITCOIN_SEND';
	location: AssetLocationLike;

	/**
	 * Bitcoin address to send to
	 */
	sendToAddress: string;

	/**
	 * Amount in sats to send, as a string
	 */
	value: string;
} | {
	type: 'MONERO_SEND';
	location: AssetLocationLike;

	/**
	 * Monero address to send to
	 */
	sendToAddress: string;

	/**
	 * Amount in piconero to send, as a string
	 */
	value: string;
} | {
	type: 'SOLANA_SEND';
	location: AssetLocationLike;

	/**
	 * Solana recipient address (base58 pubkey).
	 */
	sendToAddress: string;

	/**
	 * Amount to send, as a string (e.g. in lamports or
	 * normalized units, depending on your convention).
	 */
	value: string;

	/**
	 * SPL token mint address if non-native SOL.
	 * Omitting will indicate native SOL.
	 */
	tokenMintAddress?: string;
}) & ({
	/**
	 * assetFee is an advisory fee estimate for the fee that will be incurred when the instruction is executed.
	 * This can be a total value or a breakdown of line items for the executed transfer.
	 */
	assetFee: string | AssetFeeBreakdown;

	/**
	 * If provided, this is the total amount the recipient should expect to receive after fees are deducted, formatted in the destination asset's smallest unit.
	 */
	totalReceiveAmount?: string;

	/**
	 * If provided, this is the ID of a persistent address created/used for this transfer instruction.
	 */
	persistentAddressId?: string;
});

export type SimulatedAssetTransferInstructions = DistributiveOmit<AssetTransferInstructions, 'sendToAddress' | 'account'>;

export type KeetaAssetMovementAnchorSimulateTransferResponse = {
	ok: true;
	instructionChoices: SimulatedAssetTransferInstructions[];
} | {
	ok: false;
	error: string;
}

export type KeetaAssetMovementAnchorInitiateTransferResponse = {
	ok: true;
	id: string;
	instructionChoices: AssetTransferInstructions[];
} | ({
	ok: false;
	error: string;
})

export interface KeetaAssetMovementAnchorExecuteTransferClientRequest {
	account?: KeetaNetAccount;
	/**
	 * The ID of the transfer to execute the instruction for, which was returned in the initiate transfer response
	 */
	id: string;

	/**
	 * The instruction to execute
	 */
	instruction: Pick<Extract<AssetTransferInstructions, { type: FiatPullRails; }>, 'pullFrom' | 'type'>;
}

export type KeetaAssetMovementAnchorExecuteTransferRequest = ConvertToExternalRequest<Omit<KeetaAssetMovementAnchorExecuteTransferClientRequest, 'id'>, unknown>;

export function getKeetaAssetMovementAnchorExecuteTransferRequestSigningData(input: (KeetaAssetMovementAnchorExecuteTransferRequest | KeetaAssetMovementAnchorExecuteTransferClientRequest) & { id: string; }): Signable {
	return(objectToSignable({
		id: input.id,
		instruction: input.instruction
	}));
}

export type KeetaAssetMovementAnchorExecuteTransferResponse = KeetaAssetMovementAnchorGetTransferStatusResponse;

export interface KeetaAssetMovementAnchorGetTransferStatusClientRequest {
	account?: KeetaNetAccount;
	id: string;
}

export interface KeetaAssetMovementAnchorGetTransferStatusRequest {
	id: string;
}

export function getKeetaAssetMovementAnchorGetTransferStatusRequestSigningData(input: KeetaAssetMovementAnchorGetTransferStatusRequest): Signable {
	return([ 'get-transaction', input.id ]);
}

export interface KeetaAssetMovementAnchorGetAccountStatusClientRequest {
	account?: KeetaNetAccount;
}

export type KeetaAssetMovementAnchorGetAccountStatusRequest = ConvertToExternalRequest<KeetaAssetMovementAnchorGetAccountStatusClientRequest, unknown>;

export function getKeetaAssetMovementAnchorGetAccountStatusRequestSigningData(): Signable {
	return([ 'get-account-status' ]);
}

/**
 * A single account-status blocker, encoded the same way every {@link KeetaAnchorError} serializes
 * over the wire (`asErrorResponse('application/json')`): a generic error envelope keyed by `name`,
 * carrying whatever additional fields that error type serializes (e.g. `code` and `data`). The client
 * parses each entry from this JSON the same way it parses any other error response, rehydrating it into
 * its typed {@link Errors} instance, so callers keep `instanceof` checks. Build these from error
 * instances with {@link encodeKeetaAssetMovementAnchorAccountStatusError}.
 */
export interface KeetaAssetMovementAnchorAccountStatusEntry {
	ok: false;
	name: string;
	error: string;
	[key: string]: unknown;
}

export type KeetaAssetMovementAnchorGetAccountStatusResponse = {
	ok: true;
	actionRequired: false;
} | {
	ok: true;
	actionRequired: true;
	errors: KeetaAssetMovementAnchorAccountStatusEntry[];
} | {
	ok: false;
	error: string;
};

/**
 * The account status: returned by a `getAccountStatus` handler (server side) and resolved by the
 * client, mirroring the wire response's `actionRequired` discriminant. `false` means the account is
 * ready; `true` carries the `errors` the account must resolve as typed {@link Errors} instances (the
 * server encodes them for the wire; the client rehydrates them via `KeetaAnchorError.fromJSON`) so
 * callers can `instanceof`-check each one.
 */
export type KeetaAssetMovementAnchorAccountStatus = {
	actionRequired: false;
} | {
	actionRequired: true;
	errors: KeetaAnchorError[];
};

/**
 * Client-side request to deactivate a persistent forwarding address template.
 * Only requires the template id (plus an account/signature to authenticate the request).
 */
export interface KeetaAssetMovementAnchorDeactivatePersistentForwardingTemplateClientRequest {
	account?: KeetaNetAccount;
	id: string;
}

/**
 * External (wire) request to deactivate a persistent forwarding address template.
 * The id travels in the URL path, so the body carries only authentication information.
 */
export type KeetaAssetMovementAnchorDeactivatePersistentForwardingTemplateRequest = ConvertToExternalRequest<Omit<KeetaAssetMovementAnchorDeactivatePersistentForwardingTemplateClientRequest, 'id'>, unknown>;

export function getKeetaAssetMovementAnchorDeactivatePersistentForwardingTemplateRequestSigningData(input: { id: string }): Signable {
	return([ 'deactivate-persistent-forwarding-template', input.id ]);
}

export type KeetaAssetMovementAnchorDeactivatePersistentForwardingTemplateResponse = {
	ok: true;
} | {
	ok: false;
	error: string;
};

/**
 * Client-side request to deactivate a persistent forwarding address.
 * Only requires the address id (plus an account/signature to authenticate the request).
 */
export interface KeetaAssetMovementAnchorDeactivatePersistentForwardingClientRequest {
	account?: KeetaNetAccount;
	id: string;
}

/**
 * External (wire) request to deactivate a persistent forwarding address.
 * The id travels in the URL path, so the body carries only authentication information.
 */
export type KeetaAssetMovementAnchorDeactivatePersistentForwardingRequest = ConvertToExternalRequest<Omit<KeetaAssetMovementAnchorDeactivatePersistentForwardingClientRequest, 'id'>, unknown>;

export function getKeetaAssetMovementAnchorDeactivatePersistentForwardingRequestSigningData(input: { id: string }): Signable {
	return([ 'deactivate-persistent-forwarding-address', input.id ]);
}

export type KeetaAssetMovementAnchorDeactivatePersistentForwardingResponse = {
	ok: true;
} | {
	ok: false;
	error: string;
};

type TransactionStatus = string;

export type TransactionId = {
	id: string;
	nonce: string;
};

type TransactionIds<T extends string> = {
	[type in T]: TransactionId | null;
};

export type TransactionSourceObfuscated = AddressObfuscated | PersistentAddressOrTemplateReference;

/**
 * Representation of an asset movement transaction in the Asset Movement Anchor's system.
 */
export type KeetaAssetMovementTransaction = {
	/**
	 * The unique (per anchor) identifier for the asset movement transaction.
	 *
	 * This ID is opaque and has no meaning outside of a specific anchor's system.
	 */
	id: string;

	/**
	 * The current status of the asset movement transaction.
	 */
	status: TransactionStatus;

	/**
	 * The asset being moved in the transaction.
	 */
	asset: AssetOrPair;

	/**
	 * Information about the source of the asset movement.
	 */
	from: {
		/**
		 * The location of the source of the movement.
		 */
		location: AssetLocationString;

		/**
		 * The value that was sent/to be sent on the source.
		 */
		value: string;

		/**
		 * A list of transaction IDs related to the source chain.
		 */
		transactions: TransactionIds<'persistentForwarding' | 'deposit' | 'finalization'>;

		/**
		 * A reference to the sender of the transaction, this can be a reference to a persistent address, or general recipient information
		 */
		source?: TransactionSourceObfuscated;
	};

	/**
	 * Information about the destination of the asset movement.
	 */
	to: {
		/**
		 * The location of the destination of the movement.
		 */
		location: AssetLocationString;

		/**
		 * The value that was received/to be received on the destination.
		 */
		value: string;

		/**
		 * A list of transaction IDs related to the destination chain.
		 */
		transactions: TransactionIds<'withdraw'>;
	};

	/**
	 * Information related to the fee charged for the asset movement.
	 */
	fee: {
		asset: MovableAsset;
		value: string;
	} | null;

	/**
	 * Additional details about this rail that (optionally) can be rendered in the client application.
	 *
	 * Ex: If there is a proprietary block explorer for a chain involved in the transfer, this field could contain a URL to view the transaction on that explorer.
	 */
	additionalTransferDetails?: ClientRenderableContent;

	/**
	 * Timestamp for when the transaction was created
	 */
	createdAt: string;

	/**
	 * Timestamp for when the transaction was last updated
	 */
	updatedAt: string;
}

export type KeetaAssetMovementAnchorGetTransferStatusResponse = ({
	ok: true;
	transaction: KeetaAssetMovementTransaction;
} | {
	ok: false;
	error: string;
});

type CryptoAddress = string;
type AddressResolved = BankAccountAddressResolved | MobileWalletAddressResolved | CryptoAddress;
type AddressObfuscated = BankAccountAddressObfuscated | MobileWalletAddressObfuscated | CryptoAddress;

export type PersistentAddressTemplateData = {
	id: string;
	location: AssetLocationLike;
	asset: MovableAsset;
	address: AddressObfuscated;
}

export type KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateClientRequest = {
	account?: KeetaNetAccount;
	asset: MovableAsset;
	location: AssetLocationLike;
}

export type KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateRequest = ConvertToExternalRequest<KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateClientRequest, {
	asset: AssetOrPairCanonical;
	location: AssetLocationCanonical;
}>;

export function getKeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateRequestSigningData(input: KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateClientRequest | KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateRequest): Signable {
	const pair = toAssetPair(input.asset);
	return(objectToSignable({
		asset: { from: convertAssetSearchInputToCanonical(pair.from), to: convertAssetSearchInputToCanonical(pair.to) },
		location: convertAssetLocationInputToCanonical(input.location)
	}));
}

export type PersistentForwardingTemplateSessionData = {
	type: 'plaid';
	plaidLinkToken: string;
} | {
	type: 'other';
	[key: string]: JSONSerializable;
};

export type KeetaAssetMovementAnchorInitiatePersistentForwardingAddressTemplateResponse = ({
	ok: true;
	id: string;
	expiresAt: string;
	data: PersistentForwardingTemplateSessionData;
} | {
	ok: false;
	error: string;
});

export type PersistentForwardingTemplateCompletionData = {
	type: 'plaid';
	plaidPublicToken: string;
	plaidAccountId: string;
	mask?: string;
	bankName?: string;
	accountSubType?: string;
} | {
	type: 'other';
	[key: string]: JSONSerializable;
};

export type KeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateClientRequest = {
	account?: KeetaNetAccount;
	asset: MovableAsset;
	location: AssetLocationLike;
	address: AddressResolved;
} | {
	account?: KeetaNetAccount;
	id?: string;
	data: PersistentForwardingTemplateCompletionData;
}

export type KeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateRequest =
	ConvertToExternalRequest<{ account?: KeetaNetAccount; asset: MovableAsset; location: AssetLocationLike; address: AddressResolved; }, {
		asset: AssetOrPairCanonical;
		location: AssetLocationCanonical;
		address: AddressResolved;
	}> |
	ConvertToExternalRequest<{ account?: KeetaNetAccount; id?: string; data: PersistentForwardingTemplateCompletionData; }, unknown>;

export function getKeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateRequestSigningData(input: KeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateClientRequest | KeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateRequest): Signable {
	if ('data' in input) {
		return(objectToSignable({
			id: input.id,
			data: input.data
		}));
	}
	const pair = toAssetPair(input.asset);
	return(objectToSignable({
		asset: { from: convertAssetSearchInputToCanonical(pair.from), to: convertAssetSearchInputToCanonical(pair.to) },
		location: convertAssetLocationInputToCanonical(input.location),
		address: input.address
	}));
}


export type KeetaAssetMovementAnchorCreatePersistentForwardingAddressTemplateResponse = (({
	ok: true;
} & PersistentAddressTemplateData) | {
	ok: false;
	error: string;
});

export type KeetaAssetMovementAnchorListForwardingAddressTemplateClientRequest = {
	account?: KeetaNetAccount;
	asset?: MovableAsset[];
	location?: AssetLocationLike[];
	pagination?: PaginationQuery;
}

export type KeetaAssetMovementAnchorListForwardingAddressTemplateRequest = ToJSONSerializable<Pick<KeetaAssetMovementAnchorListForwardingAddressTemplateClientRequest, 'account' | 'pagination'>> & {
	asset?: MovableAssetSearchCanonical[] | undefined;
	location?: AssetLocationCanonical[] | undefined;
	signed?: HTTPSignedField;
}

export function getKeetaAssetMovementAnchorListForwardingAddressTemplateRequestSigningData(_ignore_input: KeetaAssetMovementAnchorListForwardingAddressTemplateClientRequest | KeetaAssetMovementAnchorListForwardingAddressTemplateRequest): Signable {
	return([ 'list-templates' ]);
}


export type KeetaAssetMovementAnchorListForwardingAddressTemplateResponse = (({
	ok: true;
	templates: PersistentAddressTemplateData[];
} & PaginationResponseInformation) | {
	ok: false;
	error: string;
});


export type KeetaPersistentForwardingAddressDetails = {
	id?: string;
	address: AddressObfuscated | AddressResolved;
	depositMessage?: AddressDepositMessage;
	asset?: AssetOrPair;
	sourceLocation?: AssetLocationLike;
	destinationLocation?: AssetLocationLike;
	destinationAddress?: AddressResolved | AddressObfuscated;
	outgoingRail?: Rail;
	incomingRail?: Rail[];
	minimumTransferValue?: {
		asset: MovableAssetSearchCanonical;
		value: string;
	}
	fees?: PersistentAddressAssetFeeBreakdown;
}

export type KeetaAssetMovementAnchorCreatePersistentForwardingClientRequest = {
	account?: KeetaNetAccount;
	sourceLocation: AssetLocationLike;
	asset: AssetOrPair;
	outgoingRail?: Rail;
	incomingRail?: Rail;
} & ({
	destinationLocation: AssetLocationLike;
	destinationAddress: AddressResolved;
} | {
	persistentAddressTemplateId: string;
});

export type KeetaAssetMovementAnchorCreatePersistentForwardingRequest = {
	account?: ToJSONSerializable<KeetaNetAccount> | undefined;
	signed?: HTTPSignedField;
	sourceLocation: AssetLocationCanonical;
	asset: AssetOrPairCanonical;
	outgoingRail?: Rail | undefined;
	incomingRail?: Rail | undefined;
} & ({
	destinationLocation: AssetLocationCanonical;
	destinationAddress: AddressResolved;
} | {
	persistentAddressTemplateId: string;
});

export function getKeetaAssetMovementAnchorCreatePersistentForwardingRequestSigningData(input: KeetaAssetMovementAnchorCreatePersistentForwardingClientRequest | KeetaAssetMovementAnchorCreatePersistentForwardingRequest): Signable {
	return(objectToSignable({
		sourceLocation: convertAssetLocationInputToCanonical(input.sourceLocation),
		asset: convertAssetOrPairSearchInputToCanonical(input.asset),
		outgoingRail: input.outgoingRail,
		incomingRail: input.incomingRail,
		...('destinationLocation' in input ? {
			destinationLocation: convertAssetLocationInputToCanonical(input.destinationLocation),
			destinationAddress: input.destinationAddress
		} : {
			persistentAddressTemplateId: input.persistentAddressTemplateId
		})
	}))
}

export type KeetaAssetMovementAnchorCreatePersistentForwardingResponse = (({
	ok: true;
} & KeetaPersistentForwardingAddressDetails) | {
	ok: false;
	error: string;
});

export type KeetaAssetMovementAnchorListPersistentForwardingClientRequest = {
	account?: KeetaNetAccount;
	signed?: HTTPSignedField | undefined;
	search?: {
		sourceLocation?: AssetLocationLike;
		destinationLocation?: AssetLocationLike;
		asset?: AssetOrPair;
		destinationAddress?: string;
		persistentAddressTemplateId?: string;
	}[];
	pagination?: PaginationQuery;
}

export type KeetaAssetMovementAnchorListPersistentForwardingRequest = {
	account?: ToJSONSerializable<KeetaNetAccount> | undefined;
	signed?: HTTPSignedField | undefined;
	search?: {
		sourceLocation?: AssetLocationCanonical | undefined;
		destinationLocation?: AssetLocationCanonical | undefined;
		asset?: AssetOrPairCanonical | undefined;
		destinationAddress?: string | undefined;
		persistentAddressTemplateId?: string | undefined;
	}[] | undefined;
	pagination?: PaginationQuery | undefined;
}

export type KeetaAssetMovementAnchorListPersistentForwardingResponse = (({
	ok: true;
	addresses: KeetaPersistentForwardingAddressDetails[];
} & PaginationResponseInformation) | {
	ok: false;
	error: string;
});

export function getKeetaAssetMovementAnchorListPersistentForwardingRequestSigningData(_ignore_input: KeetaAssetMovementAnchorListPersistentForwardingClientRequest | KeetaAssetMovementAnchorListPersistentForwardingRequest): Signable {
	return([ 'list-persistent-forwarding-addresses' ]);
}

type PaginationQuery = {
	limit?: number;
	offset?: number;
}

type PaginationResponseInformation = {
	total: string;
}

export type KeetaAssetMovementAnchorlistTransactionsClientRequest = {
	account?: KeetaNetAccount;
	persistentAddresses?: ({ location: AssetLocationLike; } & ({ persistentAddress?: string; persistentAddressTemplate: string; } | { persistentAddress: string; persistentAddressTemplate?: string; }))[];
	from?: { location: AssetLocationLike; userAddress?: string; asset?: MovableAsset; };
	to?: { location: AssetLocationLike; userAddress?: string; asset?: MovableAsset; };
	transactions?: { location: AssetLocationLike; transaction: Partial<TransactionId>; }[] | undefined;
	pagination?: PaginationQuery;
}

export type KeetaAssetMovementAnchorlistTransactionsRequest = {
	account?: ToJSONSerializable<KeetaNetAccount> | undefined;
	signed?: HTTPSignedField | undefined;
	persistentAddresses?: ({ location: AssetLocationCanonical; } & ({ persistentAddress?: string | undefined; persistentAddressTemplate: string; } | { persistentAddress: string; persistentAddressTemplate?: string | undefined; }))[] | undefined;
	from?: { location: AssetLocationCanonical; userAddress?: string | undefined; asset?: MovableAsset | undefined; } | undefined;
	to?: { location: AssetLocationCanonical; userAddress?: string | undefined; asset?: MovableAsset | undefined; } | undefined;
	transactions?: { location: AssetLocationCanonical; transaction: Partial<TransactionId>; }[] | undefined;
	pagination?: PaginationQuery | undefined;
}

export function getKeetaAssetMovementAnchorlistTransactionsRequestSigningData(_ignore_input: KeetaAssetMovementAnchorlistTransactionsClientRequest | KeetaAssetMovementAnchorlistTransactionsRequest): Signable {
	return([ 'list-transactions' ]);
}

export type KeetaAssetMovementAnchorlistPersistentForwardingTransactionsResponse = (({
	ok: true;
	transactions: KeetaAssetMovementTransaction[];
} & PaginationResponseInformation) | {
	ok: false;
	error: string;
});

export type KeetaAssetMovementAnchorShareKYCClientRequest = {
	account: KeetaNetAccount;
	attributes: string | SharableCertificateAttributes;
	tosAgreement?: { id: string; };
}

export type KeetaAssetMovementAnchorShareKYCRequest = ConvertToExternalRequest<KeetaAssetMovementAnchorShareKYCClientRequest, {
	attributes: string;
}, { signed: HTTPSignedField }>;

export function getKeetaAssetMovementAnchorShareKYCRequestSigningData(_ignore_input: KeetaAssetMovementAnchorShareKYCClientRequest | KeetaAssetMovementAnchorShareKYCRequest): Signable {
	return([ 'share-kyc' ]);
}

export type KeetaAssetMovementAnchorShareKYCResponse = (({
	ok: true;
} & ({
	isPending?: false;
} | {
	isPending: true;
	promiseURL?: string;
})) | {
	ok: false;
	error: string;
});

type Account = InstanceType<typeof KeetaNet.lib.Account<Exclude<AccountKeyAlgorithm, IdentifierKeyAlgorithm>>>;

type KeetaAssetMovementAnchorKYCExternalURLFlow = {
	type: 'url-flow';
	url: string;
}

export interface KeetaAssetMovementAnchorKYCShareNeededErrorJSONProperties {
	tosFlow: KeetaAssetMovementAnchorKYCExternalURLFlow | undefined;
	neededAttributes: string[] | undefined;
	shareWithPrincipals: ReturnType<Account['publicKeyString']['get']>[];
	acceptedIssuers: { name: string; value: string; }[][];
}


type KeetaAssetMovementAnchorKYCShareNeededErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaAssetMovementAnchorKYCShareNeededErrorJSONProperties;

class KeetaAssetMovementAnchorKYCShareNeededError extends KeetaAnchorUserError {
	static override readonly name: string = 'KeetaAssetMovementAnchorKYCShareNeededError';
	private readonly KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID!: string;
	private static readonly KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID = '3f4d6acd-8915-40de-94fa-4c6c48c01623';

	readonly shareWithPrincipals: Account[];
	readonly neededAttributes: string[] | undefined;
	readonly tosFlow: KeetaAssetMovementAnchorKYCExternalURLFlow | undefined;
	readonly acceptedIssuers: { name: string; value: string; }[][];

	constructor(args: {
		neededAttributes?: string[] | undefined;
		shareWithPrincipals: Account[];
		tosFlow?: KeetaAssetMovementAnchorKYCExternalURLFlow | undefined;
		acceptedIssuers: { name: string; value: string; }[][];
	}, message?: string) {
		super(message ?? 'User Not Onboarded to Asset Movement Service');
		this.statusCode = 403;

		Object.defineProperty(this, 'KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID', {
			value: KeetaAssetMovementAnchorKYCShareNeededError.KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID,
			enumerable: false
		});

		this.neededAttributes = args.neededAttributes;
		this.tosFlow = args.tosFlow;
		this.shareWithPrincipals = args.shareWithPrincipals;
		this.acceptedIssuers = args.acceptedIssuers;
	}

	static isInstance(input: unknown): input is KeetaAssetMovementAnchorKYCShareNeededError {
		return(this.hasPropWithValue(input, 'KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID', KeetaAssetMovementAnchorKYCShareNeededError.KeetaAssetMovementAnchorKYCShareNeededErrorObjectTypeID));
	}


	asErrorResponse(contentType: 'text/plain' | 'application/json'): { error: string; statusCode: number; contentType: string } {
		const { tosFlow, neededAttributes, shareWithPrincipals, acceptedIssuers } = this.toJSON();

		let message = this.message;
		if (contentType === 'application/json') {
			message = JSON.stringify({
				ok: false,
				name: this.name,
				code: 'KEETA_ANCHOR_ASSET_MOVEMENT_KYC_SHARE_NEEDED',
				data: { tosFlow, neededAttributes, shareWithPrincipals, acceptedIssuers },
				error: this.message
			});
		}

		return({
			error: message,
			statusCode: this.statusCode,
			contentType: contentType
		});
	}

	toJSON(): KeetaAssetMovementAnchorKYCShareNeededErrorJSON {
		return({
			...super.toJSON(),
			tosFlow: this.tosFlow,
			neededAttributes: this.neededAttributes,
			shareWithPrincipals: this.shareWithPrincipals.map(function(account) {
				return(account.publicKeyString.get());
			}),
			acceptedIssuers: this.acceptedIssuers
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaAssetMovementAnchorKYCShareNeededError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('data' in other)) {
			throw(new Error('Invalid KeetaAssetMovementAnchorKYCShareNeededError JSON: missing data property'));
		}

		const parsed = assertKeetaAssetMovementAnchorKYCShareNeededErrorJSONProperties(other.data);

		const error = new this(
			{
				shareWithPrincipals: parsed.shareWithPrincipals.map(function(pubKeyString) {
					return(KeetaNet.lib.Account.fromPublicKeyString(pubKeyString).assertAccount());
				}),
				neededAttributes: parsed.neededAttributes,
				tosFlow: parsed.tosFlow,
				acceptedIssuers: parsed.acceptedIssuers
			},
			message
		);

		error.restoreFromJSON(other);
		return(error);
	}
}

export interface KeetaAssetMovementAnchorAdditionalKYCNeededErrorJSONProperties {
	toCompleteFlow: KeetaAssetMovementAnchorKYCExternalURLFlow | undefined;
}


type KeetaAssetMovementAnchorAdditionalKYCNeededErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaAssetMovementAnchorAdditionalKYCNeededErrorJSONProperties;

class KeetaAssetMovementAnchorAdditionalKYCNeededError extends KeetaAnchorUserError {
	static override readonly name: string = 'KeetaAssetMovementAnchorAdditionalKYCNeededError';
	private readonly KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID!: string;
	private static readonly KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID = '6b8c684a-4dba-4cb6-9e1c-a1cf5dfcff03';

	readonly toCompleteFlow: KeetaAssetMovementAnchorKYCExternalURLFlow | undefined;

	constructor(args: KeetaAssetMovementAnchorAdditionalKYCNeededErrorJSONProperties, message?: string) {
		super(message ?? 'User requires additional KYC to proceed with asset movement');
		this.statusCode = 403;

		Object.defineProperty(this, 'KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID', {
			value: KeetaAssetMovementAnchorAdditionalKYCNeededError.KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID,
			enumerable: false
		});

		this.toCompleteFlow = args.toCompleteFlow;
	}

	static isInstance(input: unknown): input is KeetaAssetMovementAnchorAdditionalKYCNeededError {
		return(this.hasPropWithValue(input, 'KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID', KeetaAssetMovementAnchorAdditionalKYCNeededError.KeetaAssetMovementAnchorAdditionalKYCNeededErrorObjectTypeID));
	}


	asErrorResponse(contentType: 'text/plain' | 'application/json'): { error: string; statusCode: number; contentType: string } {
		const { toCompleteFlow } = this.toJSON();

		let message = this.message;
		if (contentType === 'application/json') {
			message = JSON.stringify({
				ok: false,
				name: this.name,
				code: 'KEETA_ANCHOR_ASSET_MOVEMENT_ADDITIONAL_KYC_NEEDED',
				data: { toCompleteFlow },
				error: this.message
			});
		}

		return({
			error: message,
			statusCode: this.statusCode,
			contentType: contentType
		});
	}

	toJSON(): KeetaAssetMovementAnchorAdditionalKYCNeededErrorJSON {
		return({
			...super.toJSON(),
			toCompleteFlow: this.toCompleteFlow
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaAssetMovementAnchorAdditionalKYCNeededError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('data' in other)) {
			throw(new Error('Invalid KeetaAssetMovementAnchorAdditionalKYCNeededError JSON: missing data property'));
		}

		const parsed = assertKeetaAssetMovementAnchorAdditionalKYCNeededErrorJSONProperties(other.data);

		const error = new this(
			{
				toCompleteFlow: parsed.toCompleteFlow
			},
			message
		);

		error.restoreFromJSON(other);
		return(error);
	}
}

export interface KeetaAssetMovementAnchorKYCPendingReviewErrorJSONProperties {
	/**
	 * URL the client may poll to learn when the review completes: HTTP 202
	 * while pending, 200 once approved, an error response otherwise. A
	 * root-relative URL resolves against the provider's `shareKYC` operation.
	 */
	promiseURL: string | undefined;
}


type KeetaAssetMovementAnchorKYCPendingReviewErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaAssetMovementAnchorKYCPendingReviewErrorJSONProperties;

class KeetaAssetMovementAnchorKYCPendingReviewError extends KeetaAnchorUserError {
	static override readonly name: string = 'KeetaAssetMovementAnchorKYCPendingReviewError';
	private readonly KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID!: string;
	private static readonly KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID = 'c1f0a4e7-5b8d-4a2f-9e63-7d14b9a8f2c6';

	readonly promiseURL: string | undefined;

	constructor(args?: Partial<KeetaAssetMovementAnchorKYCPendingReviewErrorJSONProperties>, message?: string) {
		super(message ?? 'User KYC is pending review by the asset movement provider');
		this.statusCode = 403;

		Object.defineProperty(this, 'KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID', {
			value: KeetaAssetMovementAnchorKYCPendingReviewError.KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID,
			enumerable: false
		});

		this.promiseURL = args?.promiseURL;
	}

	static isInstance(input: unknown): input is KeetaAssetMovementAnchorKYCPendingReviewError {
		return(this.hasPropWithValue(input, 'KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID', KeetaAssetMovementAnchorKYCPendingReviewError.KeetaAssetMovementAnchorKYCPendingReviewErrorObjectTypeID));
	}


	asErrorResponse(contentType: 'text/plain' | 'application/json'): { error: string; statusCode: number; contentType: string } {
		const { promiseURL } = this.toJSON();

		let message = this.message;
		if (contentType === 'application/json') {
			message = JSON.stringify({
				ok: false,
				name: this.name,
				code: 'KEETA_ANCHOR_ASSET_MOVEMENT_KYC_PENDING_REVIEW',
				data: { promiseURL },
				error: this.message
			});
		}

		return({
			error: message,
			statusCode: this.statusCode,
			contentType: contentType
		});
	}

	toJSON(): KeetaAssetMovementAnchorKYCPendingReviewErrorJSON {
		return({
			...super.toJSON(),
			promiseURL: this.promiseURL
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaAssetMovementAnchorKYCPendingReviewError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('data' in other)) {
			throw(new Error('Invalid KeetaAssetMovementAnchorKYCPendingReviewError JSON: missing data property'));
		}

		const parsed = assertKeetaAssetMovementAnchorKYCPendingReviewErrorJSONProperties(other.data);

		const error = new this(
			{
				promiseURL: parsed.promiseURL
			},
			message
		);

		error.restoreFromJSON(other);
		return(error);
	}
}


export interface KeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties {
	forAsset?: AssetOrPair | undefined;
	forRail?: Rail | undefined;
}


type KeetaAssetMovementAnchorOperationNotSupportedErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties;

class KeetaAssetMovementAnchorOperationNotSupportedError extends KeetaAnchorUserError implements KeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties {
	static override readonly name: string = 'KeetaAssetMovementAnchorOperationNotSupportedError';
	private readonly KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID!: string;
	private static readonly KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID = 'b613cd80-57ac-4be5-ad4a-bb8644d50de6';

	readonly forAsset: AssetOrPair | undefined;
	readonly forRail: Rail | undefined;

	constructor(args: KeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties, message?: string) {
		super(message ?? `Operation not supported`);
		this.statusCode = 400;

		Object.defineProperty(this, 'KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID', {
			value: KeetaAssetMovementAnchorOperationNotSupportedError.KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID,
			enumerable: false
		});

		this.forAsset = args.forAsset;
		this.forRail = args.forRail;
	}

	static isInstance(input: unknown): input is KeetaAssetMovementAnchorOperationNotSupportedError {
		return(this.hasPropWithValue(input, 'KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID', KeetaAssetMovementAnchorOperationNotSupportedError.KeetaAssetMovementAnchorOperationNotSupportedErrorObjectTypeID));
	}

	asErrorResponse(contentType: 'text/plain' | 'application/json'): { error: string; statusCode: number; contentType: string } {
		const { forAsset, forRail } = this.toJSON();

		let message = this.message;
		if (contentType === 'application/json') {
			message = JSON.stringify({
				ok: false,
				name: this.name,
				code: 'KEETA_ANCHOR_ASSET_MOVEMENT_OPERATION_NOT_SUPPORTED',
				data: { forAsset, forRail },
				error: this.message
			});
		}

		return({
			error: message,
			statusCode: this.statusCode,
			contentType: contentType
		});
	}

	toJSON(): KeetaAssetMovementAnchorOperationNotSupportedErrorJSON {
		return({
			...super.toJSON(),
			forRail: this.forRail,
			forAsset: this.forAsset ? convertAssetOrPairSearchInputToCanonical(this.forAsset) : undefined
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaAssetMovementAnchorOperationNotSupportedError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('data' in other)) {
			throw(new Error('Invalid KeetaAssetMovementAnchorOperationNotSupportedError JSON: missing data property'));
		}

		const parsed = assertKeetaAssetMovementAnchorOperationNotSupportedErrorJSONProperties(other.data);

		const error = new this(
			{
				forAsset: parsed.forAsset,
				forRail: parsed.forRail
			},
			message
		);

		error.restoreFromJSON(other);
		return(error);
	}
}

export type KeetaAssetMovementAnchorUserAction = ({
	type: 'add-certificate';

	account?: GenericAccount;
	certificate: Certificate;
	intermediates?: Certificate[];
} | {
	type: 'grant-permission';
	permissionToGrant: Omit<ACLPermissionRequirement, 'method' | 'entity'> & { entity?: GenericAccount };
}) & {
	details?: ClientRenderableContent;
}

export type KeetaAssetMovementAnchorUserActionJSON =
	ToJSONSerializable<Exclude<KeetaAssetMovementAnchorUserAction, { type: 'add-certificate'; }> |
	(Omit<Extract<KeetaAssetMovementAnchorUserAction, { type: 'add-certificate'; }>, 'certificate' | 'intermediates'> & {
		certificate: string;
		intermediates?: string[];
	})>;

export interface KeetaAssetMovementAnchorUserActionNeededErrorProperties {
	actionsNeeded: KeetaAssetMovementAnchorUserAction[];
}

export interface KeetaAssetMovementAnchorUserActionNeededErrorJSONProperties extends Omit<KeetaAssetMovementAnchorUserActionNeededErrorProperties, 'actionsNeeded'> {
	actionsNeeded: KeetaAssetMovementAnchorUserActionJSON[];
}


type KeetaAssetMovementAnchorUserActionNeededErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaAssetMovementAnchorUserActionNeededErrorJSONProperties;

class KeetaAssetMovementAnchorUserActionNeededError extends KeetaAnchorUserError implements KeetaAssetMovementAnchorUserActionNeededErrorProperties {
	static override readonly name: string = 'KeetaAssetMovementAnchorUserActionNeededError';
	private readonly KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID!: string;
	private static readonly KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID = 'f2160fd8-a1d3-4a6d-ae22-da0dd642c44e';

	readonly actionsNeeded: KeetaAssetMovementAnchorUserAction[];

	constructor(args: KeetaAssetMovementAnchorUserActionNeededErrorProperties, message?: string) {
		super(message ?? `Actions are needed to perform operation`);
		this.statusCode = 400;

		Object.defineProperty(this, 'KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID', {
			value: KeetaAssetMovementAnchorUserActionNeededError.KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID,
			enumerable: false
		});

		this.actionsNeeded = args.actionsNeeded;
	}

	static #parseJSONActions(actions: KeetaAssetMovementAnchorUserActionNeededErrorJSONProperties['actionsNeeded']): KeetaAssetMovementAnchorUserActionNeededErrorProperties['actionsNeeded'] {
		return(actions.map(function(action): KeetaAssetMovementAnchorUserAction {
			const shared = {
				...(action.details ? { details: action.details } : {})
			} as const;

			if (action.type === 'add-certificate') {
				return({
					...shared,
					type: action.type,
					...(action.account ? { account: KeetaNet.lib.Account.fromPublicKeyString(action.account).assertAccount() } : {}),
					certificate: new KeetaNet.lib.Utils.Certificate.Certificate(action.certificate),
					...(action.intermediates ? {
						intermediates: action.intermediates.map(function(cert) {
							return(new KeetaNet.lib.Utils.Certificate.Certificate(cert));
						})
					} : {})
				});
			} else if (action.type === 'grant-permission') {
				return({
					...shared,
					type: action.type,
					permissionToGrant: {
						principal: KeetaNet.lib.Account.fromPublicKeyString(action.permissionToGrant.principal),
						...(action.permissionToGrant.entity ? { entity: KeetaNet.lib.Account.fromPublicKeyString(action.permissionToGrant.entity) } : {}),
						...(action.permissionToGrant.target ? { target: KeetaNet.lib.Account.fromPublicKeyString(action.permissionToGrant.target) } : {}),
						permissions: new KeetaNet.lib.Permissions(BigInt(action.permissionToGrant.permissions[0]), BigInt(action.permissionToGrant.permissions[1]))
					}
				});
			} else {
				assertNever(action);
			}

			throw(new Error('Unsupported action type'));
		}));
	}

	static isInstance(input: unknown): input is KeetaAssetMovementAnchorUserActionNeededError {
		return(this.hasPropWithValue(input, 'KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID', KeetaAssetMovementAnchorUserActionNeededError.KeetaAssetMovementAnchorUserActionNeededErrorObjectTypeID));
	}

	asErrorResponse(contentType: 'text/plain' | 'application/json'): { error: string; statusCode: number; contentType: string } {
		const { actionsNeeded } = this.toJSON();

		let message = this.message;
		if (contentType === 'application/json') {
			message = JSON.stringify({
				ok: false,
				name: this.name,
				code: 'KEETA_ANCHOR_ASSET_MOVEMENT_USER_ACTION_NEEDED',
				data: { actionsNeeded },
				error: this.message
			});
		}

		return({
			error: message,
			statusCode: this.statusCode,
			contentType: contentType
		});
	}

	static addOperationsToBuilder(actions: KeetaAssetMovementAnchorUserAction[], builder: UserClientBuilder): void {
		for (const action of actions) {
			if (action.type === 'add-certificate') {
				let intermediates;
				if (action.intermediates) {
					intermediates = new KeetaNet.lib.Utils.Certificate.CertificateBundle(action.intermediates);
				}
				builder.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, action.certificate, intermediates, action.account ? { account: action.account } : undefined);
			} else if (action.type === 'grant-permission') {
				builder.updatePermissions(action.permissionToGrant.principal, action.permissionToGrant.permissions, action.permissionToGrant.target, KeetaNet.lib.Block.AdjustMethod.ADD, action.permissionToGrant.entity ? { account: action.permissionToGrant.entity } : {})
			}
		}
	}

	toJSON(): KeetaAssetMovementAnchorUserActionNeededErrorJSON {
		return({
			...super.toJSON(),
			actionsNeeded: this.actionsNeeded.map(function(action): KeetaAssetMovementAnchorUserActionNeededErrorJSONProperties['actionsNeeded'][number] {
				const shared = {
					...(action.details ? { details: action.details } : {})
				} as const;

				if (action.type === 'add-certificate') {
					return({
						...shared,
						type: action.type,
						...(action.account ? { account: action.account.publicKeyString.get() } : {}),
						certificate: action.certificate.toPEM(),
						...(action.intermediates ? { intermediates: action.intermediates.map(function(cert) {
							return(cert.toPEM());
						}) } : {})
					});
				} else if (action.type === 'grant-permission') {
					return({
						...shared,
						type: action.type,
						permissionToGrant: {
							principal: action.permissionToGrant.principal.publicKeyString.get(),
							...(action.permissionToGrant.entity ? { entity: action.permissionToGrant.entity.publicKeyString.get() } : {}),
							...(action.permissionToGrant.target ? { target: action.permissionToGrant.target.publicKeyString.get() } : {}),
							permissions: [ String(action.permissionToGrant.permissions.base.bigint), String(action.permissionToGrant.permissions.external.bigint) ]
						}
					});
				} else {
					assertNever(action);
				}

				throw(new Error('Unsupported action type'));
			})
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaAssetMovementAnchorUserActionNeededError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('data' in other)) {
			throw(new Error('Invalid KeetaAssetMovementAnchorUserActionNeededError JSON: missing data property'));
		}

		const parsed = assertKeetaAssetMovementAnchorUserActionNeededErrorJSONProperties(other.data);

		const error = new this({ actionsNeeded: this.#parseJSONActions(parsed.actionsNeeded) }, message);

		error.restoreFromJSON(other);
		return(error);
	}
}

export const Errors: {
	KYCShareNeeded: typeof KeetaAssetMovementAnchorKYCShareNeededError;
	AdditionalKYCNeeded: typeof KeetaAssetMovementAnchorAdditionalKYCNeededError;
	KYCPendingReview: typeof KeetaAssetMovementAnchorKYCPendingReviewError;
	OperationNotSupported: typeof KeetaAssetMovementAnchorOperationNotSupportedError;
	UserActionNeeded: typeof KeetaAssetMovementAnchorUserActionNeededError;
} = {
	/**
	 * The user is required to share KYC details
	 */
	KYCShareNeeded: KeetaAssetMovementAnchorKYCShareNeededError,

	/**
	 * The user is required to complete additional KYC steps
	 */
	AdditionalKYCNeeded: KeetaAssetMovementAnchorAdditionalKYCNeededError,

	/**
	 * The user has supplied everything required and is waiting on the
	 * provider to finish reviewing it
	 */
	KYCPendingReview: KeetaAssetMovementAnchorKYCPendingReviewError,

	/**
	 * The requested operation is not supported
	 */
	OperationNotSupported: KeetaAssetMovementAnchorOperationNotSupportedError,

	/**
	 * An action is required by the user to complete the requested operation
	 */
	UserActionNeeded: KeetaAssetMovementAnchorUserActionNeededError
};

/**
 * Encode an account-status error instance into a {@link KeetaAssetMovementAnchorAccountStatusEntry}.
 * The server uses this to turn the error instances an account-status handler returns into the wire
 * response. Reuses the error's own `asErrorResponse` serialization (the same one thrown errors use), so
 * an entry is identical to what the error would produce if thrown and is parsed client-side the same way.
 */
export function encodeKeetaAssetMovementAnchorAccountStatusError(error: KeetaAnchorError): KeetaAssetMovementAnchorAccountStatusEntry {
	return(assertKeetaAssetMovementAnchorAccountStatusEntry(JSON.parse(error.asErrorResponse('application/json').error)));
}

/**
 * Whether an error is one of the asset movement errors {@link Errors}
 */
export function isKeetaAssetMovementAnchorError(error: unknown): error is KeetaAnchorError {
	for (const ErrorClass of Object.values(Errors)) {
		if (ErrorClass.isInstance(error)) {
			return(true);
		}
	}
	return(false)
}
