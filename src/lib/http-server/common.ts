import type { Account } from "@keetanetwork/keetanet-client/lib/account.js";
import type { ResolvedCertificateChainRequirement } from "../utils/certificate-network.js";
import type { Signable } from "../utils/signing.js";
import { KeetaAnchorUserError, KeetaAnchorUserValidationError } from "../error.js";
import * as KeetaNet from "@keetanetwork/keetanet-client";
import { assertAccountCertificateChain } from "../utils/certificate-network.js";
import { createAssertEquals } from "typia";
import type { RequestAuthContext } from "./request-signing.js";
import { claimRequestNonce, verifyRequestSignature } from "./request-signing.js";
import type { DistributiveOmit } from "@keetanetwork/keetanet-client/lib/utils/helper.js";

export type ExtractOk<T> = DistributiveOmit<Extract<T, { ok: true }>, 'ok'>;

export type HTTPSignedField = {
	nonce: string;
	/* Date and time of the request in ISO 8601 format */
	timestamp: string;
	/* Signature of the account public key and the nonce as an ASN.1 Sequence, Base64 DER */
	signature: string;
};

export const assertHTTPSignedField: (input: unknown) => HTTPSignedField = createAssertEquals<HTTPSignedField>();

/**
 * Run a typia assertion on user-supplied input, turning a type guard
 * failure into a {@link KeetaAnchorUserValidationError} so the HTTP
 * server answers 400 with the offending field instead of 500.
 */
export function assertUserInput<T>(assert: (input: unknown) => T, input: unknown): T {
	try {
		return(assert(input));
	} catch (error) {
		if (KeetaAnchorUserValidationError.isTypeGuardErrorLike(error)) {
			throw(KeetaAnchorUserValidationError.fromTypeGuardError(error));
		}

		throw(error);
	}
}

export interface HTTPSignedFieldURLParameters {
	signedField: HTTPSignedField;
	account: Account;
}

export function addSignatureToURL(input: URL | string, data: HTTPSignedFieldURLParameters): URL {
	let url: URL;

	if (typeof input === 'string') {
		url = new URL(input);
	} else {
		url = new URL(input.toString());
	}

	for (const key of [ 'nonce', 'timestamp', 'signature' ] as const) {
		const searchKey = `signed.${key}`;

		if (url.searchParams.has(searchKey)) {
			throw(new KeetaAnchorUserError(`URL already has signed field parameter: ${searchKey}`));
		}

		url.searchParams.set(`signed.${key}`, data.signedField[key]);
	}

	url.searchParams.set('account', data.account.publicKeyString.get());

	return(url);
}

export function parseSignatureFromURL(input: URL | string): Partial<HTTPSignedFieldURLParameters> {
	let url: URL;

	if (typeof input === 'string') {
		url = new URL(input);
	} else {
		url = new URL(input.toString());
	}

	const retVal: Partial<HTTPSignedFieldURLParameters> = {};

	const signedField = ((): HTTPSignedField | undefined => {
		const nonce = url.searchParams.get('signed.nonce');
		const timestamp = url.searchParams.get('signed.timestamp');
		const signature = url.searchParams.get('signed.signature');

		if (!nonce && !timestamp && !signature) {
			return(undefined);
		}

		if (!nonce || !timestamp || !signature) {
			throw(new KeetaAnchorUserError('Incomplete signature fields in URL'));
		}

		return({ nonce, timestamp, signature });
	})();

	if (signedField) {
		retVal.signedField = signedField;
	}

	const account = ((): Account | undefined => {
		const accountParam = url.searchParams.get('account');
		if (!accountParam) {
			return(undefined);
		}

		return(KeetaNet.lib.Account.fromPublicKeyString(accountParam).assertAccount());
	})();

	if (account) {
		retVal.account = account;
	}

	return(retVal);
}

/**
 * Verify a signed body, then enforce the cert-chain gate. Returns the
 * authenticated account. Throws `KeetaAnchorUserError` on missing or
 * invalid auth, and `KeetaAnchorCertificateRequiredError` when the
 * caller's on-chain cert chain doesn't satisfy `certificateChain`.
 */
export async function verifyBodyAuth<T extends { account?: string; signed?: unknown }>(
	context: RequestAuthContext,
	request: T,
	getSigningData: (req: T) => Signable,
	certificateChain?: ResolvedCertificateChainRequirement
): Promise<Account> {
	if (!request.account || !request.signed) {
		throw(new KeetaAnchorUserError('Authentication required'));
	}

	const account = KeetaNet.lib.Account.fromPublicKeyString(request.account).assertAccount();

	const signable = getSigningData(request);
	const signed = assertUserInput(assertHTTPSignedField, request.signed);
	const valid = await verifyRequestSignature(account, context, signable, signed);
	if (!valid) {
		throw(new KeetaAnchorUserError('Invalid signature'));
	}

	/* Only a caller that passes the cert-chain gate spends a nonce */
	await assertAccountCertificateChain(account, certificateChain);
	await claimRequestNonce(account, context, signed);

	return(account);
}

/**
 * Verify a URL-signed request, then enforce the cert-chain gate. Returns
 * the authenticated account. The signable is built by the caller from a
 * request derived from the URL-bound account public key.
 */
export async function verifyURLAuth(
	context: RequestAuthContext,
	getSigningData: (account: Account) => Signable,
	certificateChain?: ResolvedCertificateChainRequirement
): Promise<Account> {
	const parsed = parseSignatureFromURL(context.url);
	if (!parsed.account || !parsed.signedField) {
		throw(new KeetaAnchorUserError('Authentication required'));
	}

	const signable = getSigningData(parsed.account);
	const valid = await verifyRequestSignature(parsed.account, context, signable, parsed.signedField);
	if (!valid) {
		throw(new KeetaAnchorUserError('Invalid signature'));
	}

	await assertAccountCertificateChain(parsed.account, certificateChain);
	await claimRequestNonce(parsed.account, context, parsed.signedField);

	return(parsed.account);
}
