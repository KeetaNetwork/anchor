import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import type { ToJSONSerializable } from '../../lib/utils/json.ts';
import type { HTTPSignedField } from '../../lib/http-server/common.js';
import type { Signable } from '../../lib/utils/signing.js';
import { KeetaAnchorCertificateRequiredError, KeetaAnchorUserError, KeetaAnchorUserValidationError } from '../../lib/error.js';
// Explicit named re-exports (instead of `export *`) so bundlers can statically
// tree-shake unused runtime validators. Client-safe validators are defined in
// common.generated.ts; server-only request validators live in common.server.generated.ts
// and are re-exported transitively through common.generated.ts for back-compat.
export {
	isKeetaUsernameAnchorResolveResponseJSON,
	isKeetaUsernameAnchorClaimResponseJSON,
	isKeetaUsernameAnchorReleaseResponseJSON,
	isKeetaUsernameAnchorSearchResponseJSON,
	isKeetaUsernameAnchorListResponseJSON,
	isKeetaUsernameAnchorChangesResponseJSON,
	isKeetaNetPublicKeyString,
	assertKeetaUsernameAnchorClaimRequestJSON,
	assertKeetaUsernameAnchorReleaseRequestJSON
} from './common.generated.js';

export const USERNAME_DELIMITER = '$';
export const USERNAME_MIN_LENGTH = 1;
export const USERNAME_MAX_LENGTH = 256;
export const USERNAME_MAX_PAGE_SIZE = 1000;
export const USERNAME_CURSOR_MAX_LENGTH = 1024;

export type UsernameValidationReason = 'length' | 'latin1';

export interface UsernameValidationIssue {
	reason: UsernameValidationReason;
	message: string;
}

type ValidateUsernameOptions = {
	pattern?: string | RegExp | undefined;
	fieldPath?: string;
};

export function validateUsernameDefault(username: string, options: ValidateUsernameOptions = {}): void {
	const fieldPath = options.fieldPath ?? 'username';

	if (username.length > USERNAME_MAX_LENGTH || username.length < USERNAME_MIN_LENGTH) {
		throw(new KeetaAnchorUserValidationError({
			fields: [
				{
					path: fieldPath,
					message: `Username must be between ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters`,
					receivedValue: username
				}
			]
		}));
	}

	if (username.includes(USERNAME_DELIMITER)) {
		throw(new KeetaAnchorUserValidationError({
			fields: [
				{
					path: fieldPath,
					message: `Username must not contain "${USERNAME_DELIMITER}" character`,
					receivedValue: username
				}
			]
		}));
	}

	const isUSAscii = /^[\x20-\x7E]*$/.test(username);
	if (!isUSAscii) {
		throw(new KeetaAnchorUserValidationError({
			fields: [
				{
					path: fieldPath,
					message: 'Username must contain only US ASCII characters',
					receivedValue: username
				}
			]
		}));
	}

	if (options.pattern !== undefined) {
		const pattern = typeof options.pattern === 'string' ? new RegExp(options.pattern) : options.pattern;
		pattern.lastIndex = 0;
		if (!pattern.test(username)) {
			throw(new KeetaAnchorUserValidationError({
				fields: [
					{
						path: fieldPath,
						message: 'Provider issued name does not match required pattern',
						receivedValue: username,
						expected: pattern.source
					}
				]
			}));
		}
	}
}

export type KeetaNetAccount = InstanceType<typeof KeetaNetLib.Account>;
export type GloballyIdentifiableUsername = `${string}${typeof USERNAME_DELIMITER}${string}`;
export interface UsernameComponents {
	username: string;
	providerID: string;
};

export interface KeetaUsernameAnchorAccountResolutionContext { account: KeetaNetAccount; }

export interface KeetaUsernameAnchorUsernameResolutionContext { username: string; }

export interface KeetaUsernameAnchorSearchRequestParameters {
	search: string;
}

export interface KeetaUsernameAnchorUsernameWithAccount {
	username: string;
	account: KeetaNetAccount;
}

export type KeetaUsernameAnchorSearchResponse = ({
	ok: true;
	results: KeetaUsernameAnchorUsernameWithAccount[];
}) | ({
	ok: false;
	error: string;
})

export type KeetaUsernameAnchorSearchResponseJSON = ToJSONSerializable<KeetaUsernameAnchorSearchResponse>;

export interface KeetaUsernameAnchorPageRequestParameters {
	cursor?: string;
	limit?: number;
}

/**
 * Check that a `list` or `changes` cursor is a string of 1 to
 * `USERNAME_CURSOR_MAX_LENGTH` characters
 */
export function isUsernameCursorValid(cursor: unknown): boolean {
	return(typeof cursor === 'string' && cursor.length >= 1 && cursor.length <= USERNAME_CURSOR_MAX_LENGTH);
}

/**
 * A change to a username. A `claim` means the name is now held by
 * `account`. A `release` means nobody holds it.
 */
export type KeetaUsernameAnchorUsernameChange = {
	id: string;
	/* Date and time the provider applied the change, in ISO 8601 format */
	timestamp: string;
	username: string;
} & ({
	type: 'claim';
	account: KeetaNetAccount;
} | {
	type: 'release';
});

export type KeetaUsernameAnchorUsernameChangeJSON = ToJSONSerializable<KeetaUsernameAnchorUsernameChange>;

export type KeetaUsernameAnchorListResponse = ({
	ok: true;
	results: KeetaUsernameAnchorUsernameWithAccount[];
	nextCursor?: string;
	changesCursor?: string;
}) | ({
	ok: false;
	error: string;
});

export type KeetaUsernameAnchorListResponseJSON = ToJSONSerializable<KeetaUsernameAnchorListResponse>;

export type KeetaUsernameAnchorChangesResponse = ({
	ok: true;
	changes: KeetaUsernameAnchorUsernameChange[];
	nextCursor: string;
}) | ({
	ok: false;
	error: string;
});

export type KeetaUsernameAnchorChangesResponseJSON = ToJSONSerializable<KeetaUsernameAnchorChangesResponse>;

export type KeetaUsernameAnchorResolveResponse = ({
	ok: true;
} & KeetaUsernameAnchorUsernameWithAccount) | ({
	ok: false;
	error: string;
});

export type KeetaUsernameAnchorResolveResponseJSON = ToJSONSerializable<KeetaUsernameAnchorResolveResponse>;

export interface KeetaUsernameAnchorClaimContext {
	username: string;
	account: KeetaNetAccount;
	fromUser: KeetaNetAccount | null;
}

export interface KeetaUsernameAnchorClaimRequestPayload {
	transfer?: Pick<TransferUsernameOwnershipSignablePayload, 'from'> & {
		signed: HTTPSignedField;
	};

	username: string;
	account: KeetaNetAccount;
};


export interface KeetaUsernameAnchorClaimRequest extends KeetaUsernameAnchorClaimRequestPayload {
	signed: HTTPSignedField;
};

export type KeetaUsernameAnchorClaimRequestJSON = ToJSONSerializable<KeetaUsernameAnchorClaimRequest>;

export type KeetaUsernameAnchorClaimResponseJSON = ({
	ok: true;
}) | ({
	ok: false;
	error: string;
});


export interface KeetaUsernameAnchorReleaseRequestPayload {
	account: KeetaNetAccount;
}

export interface KeetaUsernameAnchorReleaseRequest extends KeetaUsernameAnchorReleaseRequestPayload {
	signed: HTTPSignedField;
}

export type KeetaUsernameAnchorReleaseRequestJSON = ToJSONSerializable<KeetaUsernameAnchorReleaseRequest>;

export type KeetaUsernameAnchorReleaseResponseJSON = ({
	ok: true;
}) | ({
	ok: false;
	error: string;
});

function assertSegment(value: string, type: 'provider issued unique name' | 'provider ID'): string {
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		throw(new Error(`Globally identifiable username ${type} must not be empty`));
	}

	if (trimmed.includes(USERNAME_DELIMITER)) {
		throw(new Error(`Globally identifiable username ${type} must not contain "${USERNAME_DELIMITER}"`));
	}

	return(trimmed);
}

export function formatGloballyIdentifiableUsername(providerIssuedName: string, providerID: string): GloballyIdentifiableUsername {
	const safeName = assertSegment(providerIssuedName, 'provider issued unique name');
	const safeProviderID = assertSegment(providerID, 'provider ID');

	return(`${safeName}${USERNAME_DELIMITER}${safeProviderID}`);
}

function attemptParseGloballyIdentifiableUsername(input: unknown): UsernameComponents {
	if (typeof input !== 'string') {
		throw(new Error('Globally identifiable username must be a string'));
	}

	const trimmed = input.trim();

	if (trimmed.length !== input.length) {
		throw(new Error('Globally identifiable username must not have leading or trailing whitespace'));
	}

	const separatorIndex = trimmed.lastIndexOf(USERNAME_DELIMITER);
	if (separatorIndex === -1) {
		throw(new Error(`Globally identifiable username must contain "${USERNAME_DELIMITER}" separator`));
	}

	const providerIssuedNameSegment = trimmed.slice(0, separatorIndex);
	const providerIDSegment = trimmed.slice(separatorIndex + 1);

	const username = assertSegment(providerIssuedNameSegment, 'provider issued unique name');
	const providerID = assertSegment(providerIDSegment, 'provider ID');

	return({
		username,
		providerID
	});
}

export function isGloballyIdentifiableUsername(input: unknown): input is GloballyIdentifiableUsername {
	try {
		attemptParseGloballyIdentifiableUsername(input);
		return(true);
	} catch {
		return(false);
	}
}

export function parseGloballyIdentifiableUsername(input: GloballyIdentifiableUsername): UsernameComponents {
	return(attemptParseGloballyIdentifiableUsername(input));
}

// Namespace for the Username Anchor signable claims
const usernameNamespace = 'c26e65bf-ad9f-4000-bc81-12c31dc86b8b';
export function getUsernameClaimSignable(request: KeetaUsernameAnchorClaimRequestPayload): Signable {
	return([
		usernameNamespace,
		'CLAIM_USERNAME',
		request.username,
		request.account.publicKeyString.get(),

		// Transfer data
		request.transfer?.from ?? 0,
		request.transfer?.signed.signature ?? 0,
		request.transfer?.signed.nonce ?? 0,
		request.transfer?.signed.timestamp ?? 0
	]);
}

export interface TransferUsernameOwnershipSignablePayload {
	username: string;
	to: KeetaNetAccount;
	from: KeetaNetAccount;
}

export function getUsernameTransferSignable(payload: TransferUsernameOwnershipSignablePayload): Signable {
	return([
		usernameNamespace,
		'TRANSFER_USERNAME',
		payload.username,
		payload.from,
		payload.to
	]);
}


export function getUsernameReleaseSignable(payload: KeetaUsernameAnchorReleaseRequestPayload): Signable {
	return([
		usernameNamespace,
		'RELEASE_USERNAME',
		payload.account
	]);
}

interface KeetaUsernameAnchorUsernameAlreadyTakenErrorProperties {
	username: string;
}

type KeetaUsernameAnchorUsernameAlreadyTakenErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaUsernameAnchorUsernameAlreadyTakenErrorProperties;

class KeetaUsernameAnchorUsernameAlreadyTakenError extends KeetaAnchorUserError implements KeetaUsernameAnchorUsernameAlreadyTakenErrorProperties {
	static override readonly name: string = 'KeetaUsernameAnchorUsernameAlreadyTakenError';
	private readonly KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID!: string;
	private static readonly KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID = 'e5bba4dd-0217-4d96-8f66-2b9a61069c11';
	override readonly logLevel = 'INFO';
	readonly username: string;

	constructor(properties: KeetaUsernameAnchorUsernameAlreadyTakenErrorProperties, message?: string) {
		super(message ?? `Username ${properties.username} already taken`);
		this.statusCode = 409;

		Object.defineProperty(this, 'KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID', {
			value: KeetaUsernameAnchorUsernameAlreadyTakenError.KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID,
			enumerable: false
		});

		this.username = properties.username;
	}

	static isInstance(input: unknown): input is KeetaUsernameAnchorUsernameAlreadyTakenError {
		return(this.hasPropWithValue(input, 'KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID', KeetaUsernameAnchorUsernameAlreadyTakenError.KeetaUsernameAnchorUsernameAlreadyTakenErrorObjectTypeID));
	}

	toJSON(): KeetaUsernameAnchorUsernameAlreadyTakenErrorJSON {
		return({
			...super.toJSON(),
			username: this.username
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaUsernameAnchorUsernameAlreadyTakenError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('username' in other) || typeof other.username !== 'string') {
			throw(new Error('Invalid KeetaUsernameAnchorUsernameAlreadyTakenError JSON object: missing or invalid username'));
		}

		const error = new this({ username: other.username }, message);
		error.restoreFromJSON(other);
		return(error);
	}
}

interface KeetaUsernameAnchorUserNotFoundErrorProperties {
	username?: string | undefined;
	account?: KeetaNetAccount | undefined;
}

type KeetaUsernameAnchorUserNotFoundErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaUsernameAnchorUserNotFoundErrorProperties;

class KeetaUsernameAnchorUserNotFoundError extends KeetaAnchorUserError implements KeetaUsernameAnchorUserNotFoundErrorProperties {
	static override readonly name: string = 'KeetaUsernameAnchorUserNotFoundError';
	private readonly KeetaUsernameAnchorUserNotFoundErrorObjectTypeID!: string;
	private static readonly KeetaUsernameAnchorUserNotFoundErrorObjectTypeID = 'd4831db5-ca33-4c21-9780-ec86929f2e4c';
	override readonly logLevel = 'INFO';
	readonly username: string | undefined;
	readonly account: KeetaNetAccount | undefined;

	constructor(properties: KeetaUsernameAnchorUserNotFoundErrorProperties, message?: string) {
		super(message ?? `${properties.username ?? properties.account?.publicKeyString.get() ?? '<UNKNOWN>'} not found`);
		this.statusCode = 404;

		Object.defineProperty(this, 'KeetaUsernameAnchorUserNotFoundErrorObjectTypeID', {
			value: KeetaUsernameAnchorUserNotFoundError.KeetaUsernameAnchorUserNotFoundErrorObjectTypeID,
			enumerable: false
		});

		this.username = properties.username;
		this.account = properties.account;
	}

	static isInstance(input: unknown): input is KeetaUsernameAnchorUserNotFoundError {
		return(this.hasPropWithValue(input, 'KeetaUsernameAnchorUserNotFoundErrorObjectTypeID', KeetaUsernameAnchorUserNotFoundError.KeetaUsernameAnchorUserNotFoundErrorObjectTypeID));
	}

	toJSON(): KeetaUsernameAnchorUserNotFoundErrorJSON {
		return({
			...super.toJSON(),
			username: this.username
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaUsernameAnchorUserNotFoundError> {
		const { message, other } = this.extractErrorProperties(input, this);

		const properties: KeetaUsernameAnchorUserNotFoundErrorProperties = {};
		if ('username' in other) {
			if (typeof other.username !== 'string') {
				throw(new Error('Invalid KeetaUsernameAnchorUserNotFoundError JSON object: missing or invalid username'));
			}

			properties.username = other.username;
		}

		if ('account' in other && other.account) {
			if (typeof other.account !== 'string' && !(KeetaNetLib.Account.isInstance(other.account))) {
				throw(new Error('Invalid KeetaUsernameAnchorUserNotFoundError JSON object: account must be a string or KeetaNet Account object'));
			}
			properties.account = KeetaNetLib.Account.toAccount(other.account);
		}

		const error = new this(properties, message);
		error.restoreFromJSON(other);
		return(error);
	}
}

/**
 * The provider no longer keeps the position a `list` or `changes` cursor
 * points to. A caller that keeps a copy of the names discards it and reads
 * `list` again. The changes from the gap are lost to it.
 */
class KeetaUsernameAnchorCursorExpiredError extends KeetaAnchorUserError {
	static override readonly name: string = 'KeetaUsernameAnchorCursorExpiredError';
	private readonly KeetaUsernameAnchorCursorExpiredErrorObjectTypeID!: string;
	private static readonly KeetaUsernameAnchorCursorExpiredErrorObjectTypeID = '438f78b9-ae89-40eb-8512-cf8d231ee195';
	override readonly logLevel = 'INFO';

	constructor(message?: string) {
		super(message ?? 'Cursor has expired');
		this.statusCode = 410;

		Object.defineProperty(this, 'KeetaUsernameAnchorCursorExpiredErrorObjectTypeID', {
			value: KeetaUsernameAnchorCursorExpiredError.KeetaUsernameAnchorCursorExpiredErrorObjectTypeID,
			enumerable: false
		});
	}

	static isInstance(input: unknown): input is KeetaUsernameAnchorCursorExpiredError {
		return(this.hasPropWithValue(input, 'KeetaUsernameAnchorCursorExpiredErrorObjectTypeID', KeetaUsernameAnchorCursorExpiredError.KeetaUsernameAnchorCursorExpiredErrorObjectTypeID));
	}

	static async fromJSON(input: unknown): Promise<KeetaUsernameAnchorCursorExpiredError> {
		const { message, other } = this.extractErrorProperties(input, this);

		const error = new this(message);
		error.restoreFromJSON(other);
		return(error);
	}
}

export const Errors: {
	UsernameAlreadyTaken: typeof KeetaUsernameAnchorUsernameAlreadyTakenError;
	UserNotFound: typeof KeetaUsernameAnchorUserNotFoundError;
	CertificateRequired: typeof KeetaAnchorCertificateRequiredError;
	CursorExpired: typeof KeetaUsernameAnchorCursorExpiredError;
} = {
	UsernameAlreadyTaken: KeetaUsernameAnchorUsernameAlreadyTakenError,
	UserNotFound: KeetaUsernameAnchorUserNotFoundError,
	CertificateRequired: KeetaAnchorCertificateRequiredError,
	CursorExpired: KeetaUsernameAnchorCursorExpiredError
};
