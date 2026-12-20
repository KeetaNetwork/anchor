import type { KeetaAnchorHTTPServerConfig, Routes } from './http-server/index.js';
import { parseSignatureFromURL } from './http-server/common.js';
import type { SignableAccount } from './utils/signing.js';
import type { SharedAnchorMetadataSignedExtension } from './metadata.types.js';
import { assertSupportURL } from './metadata.types.js';
import { KeetaNetAnchorHTTPServer } from './http-server/index.js';
import { SignData, VerifySignedData, objectToSignable } from './utils/signing.js';
import type { SignableServiceMetadata } from './anchor-metadata-signing.js';
import { extractSignedFields } from './anchor-metadata-signing.js';
import type { Account, GenericAccount } from '@keetanetwork/keetanet-client/lib/account.js';
import { KeetaAnchorUserValidationError } from './error.js';
import Resolver from './resolver.js';
import { KeetaNet } from '../client/index.js';

export { METADATA_SIGNATURE_NAMESPACE, extractSignedFields, verifyMetadataSignature } from './anchor-metadata-signing.js';
export type { SignableServiceMetadata, SignedServiceMetadataFields } from './anchor-metadata-signing.js';

export interface KeetaAnchorMetadataServerConfig extends KeetaAnchorHTTPServerConfig {
	/** Signs the published metadata. Omit for unsigned metadata. */
	metadataSigner?: SignableAccount | undefined;

	serviceMetadataEndpoint?: {
		expose: false;
	} | {
		expose: true;

		authentication?: {
			required: false;
		} | {
			required: true;
			allowAccount: InstanceType<typeof Account.Set> | ((account: GenericAccount) => Promise<boolean>);
		}
	}
}

/**
 * Publishes anchor service metadata, optionally signed by `metadataSigner`.
 * Subclasses implement {@link buildServiceMetadata}.
 */
export abstract class KeetaAnchorMetadataServer<
	Built extends SignableServiceMetadata,
	C extends KeetaAnchorMetadataServerConfig = KeetaAnchorMetadataServerConfig
> extends KeetaNetAnchorHTTPServer<C> {
	readonly #metadataSigner: SignableAccount | undefined;

	constructor(config: C) {
		super(config);
		this.#metadataSigner = config.metadataSigner;
	}

	get metadataSigner(): SignableAccount | undefined {
		return(this.#metadataSigner);
	}

	protected async initRoutes(config: C): Promise<Routes> {
		const routes: Routes = {};

		if (config.serviceMetadataEndpoint?.expose) {
			const endpointConfig = config.serviceMetadataEndpoint;
			routes['GET /serviceMetadata'] = {
				bodyType: 'none',
				handler: async (_ignore_params, _ignore_data, _ignore_headers, url: URL) => {
					if (endpointConfig.authentication?.required) {
						const signature = parseSignatureFromURL(url);

						try {
							if (!signature.account || !signature.signedField) {
								throw(new KeetaAnchorUserValidationError({ fields: [] }, 'Missing signature fields in request URL'));
							}

							const signable = Resolver.getExternalURLSignable(url);
							const verified = await VerifySignedData(signature.account, signable, signature.signedField);

							if (!verified) {
								throw(new KeetaAnchorUserValidationError({ fields: [] }, 'Invalid signature in request URL'));
							}

							let allowAccount = false;
							if (typeof endpointConfig.authentication.allowAccount === 'function') {
								allowAccount = await endpointConfig.authentication.allowAccount(signature.account);
							} else {
								allowAccount = endpointConfig.authentication.allowAccount.has(signature.account);
							}

							if (!allowAccount) {
								throw(new KeetaAnchorUserValidationError({ fields: [] }, 'Account not allowed to access this endpoint'));
							}
						} catch (error) {
							this.logger?.debug('KeetaAnchorMetadataServer', 'serviceMetadata endpoint authentication failed:', error);

							return({
								statusCode: 404,
								headers: { 'Content-Type': 'text/plain' },
								output: 'Not Found'
							});
						}
					}

					const serviceMetadata = await this.serviceMetadata();
					const serializable = KeetaNet.lib.Utils.Conversion.toJSONSerializable(serviceMetadata);

					return({
						output: JSON.stringify(serializable),
						headers: { 'Content-Type': 'application/json' },
						statusCode: 200
					})
				}
			}
		}

		return(routes);
	}

	protected abstract buildServiceMetadata(): Promise<Built>;

	async serviceMetadata(): Promise<Built & SharedAnchorMetadataSignedExtension> {
		let built = await this.buildServiceMetadata();

		/*
		 * Refuse to publish (and sign) a supportURL that every client
		 * would drop, and publish the normalized URL that was validated
		 */
		const supportURL = built.legal?.supportURL;
		if (supportURL !== undefined) {
			built = { ...built, legal: { ...built.legal, supportURL: assertSupportURL(supportURL) }};
		}

		const signer = this.#metadataSigner;
		if (signer === undefined) {
			return(built);
		}

		const account = signer.publicKeyString.get();
		const signedFields = extractSignedFields(account, built);
		const signable = objectToSignable(signedFields);
		const signed = await SignData(signer, signable);

		return({
			...built,
			account,
			signed
		});
	}
}
