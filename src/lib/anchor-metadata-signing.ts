import type { HTTPSignedField } from './http-server/common.js';
import type { VerifiableAccount } from './utils/signing.js';
import type { ServiceMetadataEndpoint, SharedAnchorMetadataLegalExtension } from './metadata.types.js';
import { VerifySignedData, objectToSignable } from './utils/signing.js';

/**
 * Namespace tag bound into every service metadata signature.
 */
export const METADATA_SIGNATURE_NAMESPACE = 'keetanet/anchor/service-metadata/v1';

/**
 * Service metadata shape whose signed fields can be authenticated
 * by `KeetaAnchorMetadataServer`.
 */
export type SignableServiceMetadata = SharedAnchorMetadataLegalExtension & {
	operations: { [operationName: string]: ServiceMetadataEndpoint | undefined };
};

/**
 * Canonical fields covered by the metadata signature. `namespace` scopes
 * the signature to this protocol/version.
 */
export type SignedServiceMetadataFields = {
	namespace: typeof METADATA_SIGNATURE_NAMESPACE;
	account: string;
	operations: SignableServiceMetadata['operations'];
	legal?: SignableServiceMetadata['legal'];
};

/**
 * Extracts the subset of `metadata` that is covered by the signature.
 * `account` is the public-key string of the claimed signer.
 */
export function extractSignedFields(account: string, metadata: SignableServiceMetadata): SignedServiceMetadataFields {
	const fields: SignedServiceMetadataFields = {
		namespace: METADATA_SIGNATURE_NAMESPACE,
		account: account,
		operations: metadata.operations
	};
	if (metadata.legal !== undefined) {
		fields.legal = metadata.legal;
	}

	return(fields);
}

/**
 * Verifies that `signed` was produced by `account` over the signed
 * fields of `metadata` (see {@link extractSignedFields}).
 */
export async function verifyMetadataSignature(account: VerifiableAccount, metadata: SignableServiceMetadata, signed: HTTPSignedField): Promise<boolean> {
	const signedFields = extractSignedFields(account.publicKeyString.get(), metadata);
	const signable = objectToSignable(signedFields);
	const verifyOptions = { maxSkewMs: Number.POSITIVE_INFINITY };

	return(await VerifySignedData(account, signable, signed, verifyOptions));
}
