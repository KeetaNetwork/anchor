import { test, expect } from 'vitest';
import * as KeetaNetAnchor from '../../client/index.js';
import KeetaAnchorResolver from '../../lib/resolver.js';
import { createNodeAndClient } from '../../lib/utils/tests/node.js';
import {
	Certificate as KYCCertificate,
	CertificateBuilder as KYCCertificateBuilder,
	SensitiveAttribute
} from '../../lib/certificates.js';
import * as KeetaNet from '@keetanetwork/keetanet-client';
import { KeetaNetKYCAnchorHTTPServer } from './server.js';
import type { KeetaKYCAnchorCreateVerificationRequest } from './common.ts';
import { Errors as KeetaAnchorKYCErrors } from './common.js';
import { KYCVerificationStatus } from './status.js';
import * as util from 'util';

const DEBUG = false;

test('KYC Anchor Client Test', async function() {
	/*
	 * Enable Debug logging if requested
	 */
	const loggerBase = DEBUG ? console : undefined;
	const logger = loggerBase ? { logger: loggerBase } : {};

	/*
	 * Create an account to  use for the node
	 */
	const seed = 'B56AA6594977F94A8D40099674ADFACF34E1208ED965E5F7E76EE6D8A2E2744E';
	const account = KeetaNet.lib.Account.fromSeed(seed, 0);

	/*
	 * Start a KeetaNet Node and get the UserClient for it
	 */
	const { userClient: client } = await createNodeAndClient(account);

	/*
	 * Create a dummy Root CA
	 */
	const rootCAAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const rootCABuilder = new KeetaNet.lib.Utils.Certificate.CertificateBuilder({
		subjectPublicKey: rootCAAccount,
		issuerDN: [{ name: 'commonName', value: 'Root CA' }],
		subjectDN: [{ name: 'commonName', value: 'Root CA' }],
		issuer: rootCAAccount,
		serial: 1,
		validFrom: new Date(Date.now() - 30_000),
		validTo: new Date(Date.now() + 120_000)
	});
	const rootCA = await rootCABuilder.build();

	const kycCAAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const kycCABuilder = new KeetaNet.lib.Utils.Certificate.CertificateBuilder({
		subjectPublicKey: kycCAAccount,
		issuerDN: [{ name: 'commonName', value: 'Root CA' }],
		subjectDN: [{ name: 'commonName', value: 'Intermediate/KYC CA' }],
		issuer: rootCAAccount,
		serial: 2,
		isCA: true,
		validFrom: new Date(Date.now() - 30_000),
		validTo: new Date(Date.now() + 120_000)
	});
	const kycCA = await kycCABuilder.build();

	/*
	 * Start a testing KYC Anchor HTTP Server
	 */
	const signer = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

	const verifications = new Map<string, KeetaKYCAnchorCreateVerificationRequest>;
	const certificates = new Map<string, string>();
	// eslint-disable-next-line prefer-const
	let serverURL: string;
	await using server = new KeetaNetKYCAnchorHTTPServer({
		signer: signer,
		ca: kycCA,
		client: client,
		kyc: {
			countryCodes: ['US'],
			entityTypes: ['individual', 'business'],
			verificationStarted: async function(request) {
				const id = crypto.randomUUID();
				verifications.set(id, request);

				return({
					ok: true,
					id: id,
					expectedCost: {
						min: '0',
						max: '0',
						token: client.baseToken.publicKeyString.get()
					}
				});
			},
			getCertificates: async function(verificationID) {
				const request = verifications.get(verificationID);
				if (request === undefined) {
					throw(new KeetaAnchorKYCErrors.VerificationNotFound(`Verification ID ${verificationID} not found`));
				}

				let certificate = certificates.get(verificationID);
				if (certificate === undefined) {
					/*
					 * Issue a new certificate for this verification
					 */
					const userAccount = KeetaNet.lib.Account.fromPublicKeyString(request.account).assertAccount();
					const certificateBuilder = new KYCCertificateBuilder({
						subject: userAccount,
						subjectDN: [{ name: 'commonName', value: 'KYC Verified User' }],
						issuerDN: kycCA.subjectDN,
						issuer: kycCAAccount,
						serial: 3,
						validFrom: new Date(Date.now() - 30_000),
						validTo: new Date(Date.now() + 120_000)
					});
					const fullName = await SensitiveAttribute.create(userAccount, 'fullName', 'John Doe');

					certificateBuilder.setSensitiveAttribute('fullName', fullName);

					const builtCertificate = await certificateBuilder.build();
					certificate = builtCertificate.toPEM();
					certificates.set(verificationID, certificate);
				}

				return([{
					certificate: certificate,
					intermediates: [kycCA.toPEM()]
				}]);
			},
			getVerificationStatus: async function(verificationID, _ignore_requester) {
				const request = verifications.get(verificationID);
				if (request === undefined) {
					throw(new KeetaAnchorKYCErrors.VerificationNotFound(`Verification ID ${verificationID} not found`));
				}

				return({
					status: KYCVerificationStatus.PASSED
				});
			},
			getVerificationURL: async function(verificationID, requester) {
				const request = verifications.get(verificationID);
				if (request === undefined || request.account !== requester.account.publicKeyString.get()) {
					throw(new KeetaAnchorKYCErrors.VerificationNotFound(`Verification ID ${verificationID} not found`));
				}

				return({
					webURL: new URL(`/provider/${verificationID}?resume=1`, serverURL).toString()
				});
			}
		},
		kycProviderURL: function(verificationID: string) {
			return(new URL(`/provider/${verificationID}`, serverURL).toString());
		},
		...logger
	});

	await server.start();
	serverURL = server.url;

	const results = await client.setInfo({
		description: 'KYC Anchor Test Root',
		name: 'TEST',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			services: {
				kyc: {
					Bad: {
						countryCodes: ['XX'],
						ca: 'FOO',
						operations: {
							createVerification: 'https://example.com/createVerification.json',
							getCertificates: 'https://example.com/getCertificates/{id}.json'
						}
					},
					Test: await server.serviceMetadata()
				}
			}
		})
	});
	loggerBase?.log('Set info results:', results);

	const kycClient = new KeetaNetAnchor.KYC.Client(client, {
		root: account,
		...loggerBase
	});

	/*
	 * Test getSupportedCountries method
	 */
	const supportedCountries = await kycClient.getSupportedCountries();
	loggerBase?.log('Supported Countries:', supportedCountries.map(c => c.code));
	expect(supportedCountries).toBeDefined();
	expect(Array.isArray(supportedCountries)).toBe(true);
	expect(supportedCountries.length).toBeGreaterThan(0);
	// The test service is configured with 'US' country code
	const usCountry = supportedCountries.find(c => c.code === 'US');
	expect(usCountry).toBeDefined();
	expect(usCountry?.code).toBe('US');
	// Test negative case: verify a country that isn't in test data
	const absentCountry = supportedCountries.find(c => c.code === 'CA');
	expect(absentCountry).toBeUndefined();

	const providers = await kycClient.createVerification({
		countryCodes: ['US'],
		account: account
	});

	if (providers.length === 0) {
		throw(new Error('No providers returned'));
	}

	/**
	 * Print out information about the providers
	 */
	loggerBase?.log('Providers:');
	for (const provider of providers) {
		const providerCA = await provider.ca();
		const providerName = providerCA.subject;
		expect(providerName).toBe('commonName=Intermediate/KYC CA');

		loggerBase?.log('  Provider:');
		loggerBase?.log('    ID:', provider.id);
		loggerBase?.log('    Name:', providerName);
	}
	expect(providers.length).toBeGreaterThan(0);

	/*
	 * Pick a random provider
	 */
	const provider = providers[0];
	if (provider === undefined) {
		throw(new Error('internal error: no providers available'));
	}

	const providerCountryCodes = await provider.countryCodes();
	expect(providerCountryCodes).toBeDefined();
	expect(providerCountryCodes?.[0]?.code).toBe('US');

	/*
	 * Drive a business (KYB) createVerification through the client. The
	 * provider advertises both entity types, so requesting `business`
	 * resolves a provider and starts a redirect flow with a webURL, just
	 * like individual. The provider hosts the business-details form, so the
	 * request carries no entity-specific details.
	 */
	const businessProviders = await kycClient.createVerification({
		countryCodes: ['US'],
		account: account,
		entityType: 'business'
	});
	expect(businessProviders.length).toBeGreaterThan(0);
	const businessProvider = businessProviders[0];
	if (businessProvider === undefined) {
		throw(new Error('internal error: no business provider available'));
	}
	const businessVerification = await businessProvider.startVerification();
	expect(businessVerification.webURL).toBeDefined();
	expect(verifications.get(businessVerification.id)?.entityType).toBe('business');

	/* The status poll must resolve the same provider, so it carries the entity type too. */
	const businessStatus = await businessVerification.getVerificationStatus();
	expect(businessStatus.status).toBe(KYCVerificationStatus.PASSED);

	const verification = await provider.startVerification();
	loggerBase?.log('Request ID:', verification.id, 'on provider', verification.providerID);

	/* Direct the user to the WebURL */
	loggerBase?.log('Web URL:', verification.webURL);

	/*
	 * Reopen the same verification through a new link, which only
	 * the account that started it can get
	 */
	const resumedURL = await verification.getVerificationURL();
	expect(resumedURL?.toString()).toBe(new URL(`/provider/${verification.id}?resume=1`, serverURL).toString());

	const otherAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await expect(kycClient.getVerificationURL(verification.providerID, {
		id: verification.id,
		account: otherAccount,
		countryCodes: ['US']
	})).rejects.toThrow('Failed to get verification URL: Bad Request');

	/**
	 * Poll for the verification status
	 */
	const rootCAObject = new KeetaNet.lib.Utils.Certificate.Certificate(rootCA, {
		isTrustedRoot: true
	});

	const checkIssuerCert = await verification.getProviderIssuerCertificate();
	expect(checkIssuerCert.subject).toEqual('commonName=Intermediate/KYC CA');

	while (true) {
		const { status } = await verification.getVerificationStatus();
		if (status === KYCVerificationStatus.PENDING || status === KYCVerificationStatus.INCOMPLETE) {
			await KeetaNet.lib.Utils.Helper.asleep(500);
			continue;
		}
		if (status !== KYCVerificationStatus.PASSED) {
			throw(new Error(`KYC verification did not pass: ${status}`));
		}

		break;
	}

	const certificateResults = await verification.getCertificates();
	if (!certificateResults.ok) {
		throw(new Error(`Failed to fetch certificates after passing status: ${certificateResults.reason}`));
	}

	loggerBase?.log('Certificates:');
	const output = (await Promise.all(certificateResults.results.map(async function(certificateGroup) {
		let intermediates = certificateGroup.intermediates;
		if (intermediates === undefined) {
			intermediates = new Set();
		}
		const trustedCertificate = new KYCCertificate(certificateGroup.certificate.toPEM(), {
			store: {
				root: new Set([rootCAObject]),
				intermediate: intermediates
			},
			/* If you remove this, you will not be able to retrieve the sensitive attributes */
			subjectKey: account
		});

		let fullName: string;
		if ('fullName' in trustedCertificate.attributes) {
			if (trustedCertificate.attributes['fullName'].sensitive) {
				try {
					const result = await trustedCertificate.attributes['fullName'].value.getValue();
					fullName = 'SENSITIVE: ' + result;
				} catch {
					fullName = 'SENSITIVE (unable to retrieve)';
				}
			} else {
				// XXX:TODO Fix depth issue
				// @ts-ignore
				fullName = await trustedCertificate.getAttributeValue('fullName');
			}
		} else {
			fullName = 'Not provided';
		}

		return(util.inspect({
			certificate: trustedCertificate.toPEM(),
			certificateValue: trustedCertificate,
			intermediates: [...certificateGroup.intermediates?.values() ?? []].map(function(intermediate) {
				return(intermediate.toPEM());
			}),
			chain: trustedCertificate.chain,
			attributes: trustedCertificate.attributes,
			fullName: fullName,
			valid: trustedCertificate.checkValid()
		}, { depth: null, colors: true }));
	}))).join('\n\n');
	loggerBase?.log(output);
}, 30000);

test('KYC Anchor Client Test - business-only provider and the individual default', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { userClient: client } = await createNodeAndClient(account);

	const kycCAAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const kycCABuilder = new KeetaNet.lib.Utils.Certificate.CertificateBuilder({
		subjectPublicKey: kycCAAccount,
		issuer: kycCAAccount,
		serial: 1,
		validFrom: new Date(Date.now() - 30_000),
		validTo: new Date(Date.now() + 120_000)
	});
	const kycCA = await kycCABuilder.build();

	await using server = new KeetaNetKYCAnchorHTTPServer({
		signer: account,
		ca: kycCA,
		client: client,
		kycProviderURL: 'https://example.com/journey/{id}',
		kyc: {
			countryCodes: ['CA'],
			entityTypes: ['business'],
			verificationStarted: async function() {
				return({
					ok: true,
					id: crypto.randomUUID(),
					expectedCost: {
						min: '0',
						max: '0',
						token: client.baseToken.publicKeyString.get()
					}
				});
			},
			getCertificates: async function() {
				return([{ certificate: '' }]);
			},
			getVerificationStatus: async function() {
				return({ status: KYCVerificationStatus.PASSED });
			}
		}
	});

	await server.start();

	await client.setInfo({
		name: 'TEST',
		description: 'KYC Anchor Test Root (business-only)',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			services: {
				kyc: {
					Test: await server.serviceMetadata()
				}
			}
		})
	});

	const kycClient = new KeetaNetAnchor.KYC.Client(client, { root: account });

	/* Omitting entityType means individual, which this provider does not verify. */
	await expect(kycClient.createVerification({
		countryCodes: ['CA'],
		account: account
	})).rejects.toThrow('No KYC endpoints found for the given criteria');

	const businessProviders = await kycClient.createVerification({
		countryCodes: ['CA'],
		account: account,
		entityType: 'business'
	});
	expect(businessProviders.length).toBeGreaterThan(0);

	/*
	 * A caller polling by provider ID must reach a business-only provider even
	 * without repeating entityType: the ID already picked the provider, so the
	 * lookup behind these two methods must not filter it back out.
	 */
	const businessProvider = businessProviders[0];
	if (businessProvider === undefined) {
		throw(new Error('internal error: no business provider available'));
	}
	const businessVerification = await businessProvider.startVerification();
	const directStatus = await kycClient.getVerificationStatus(businessVerification.providerID, {
		id: businessVerification.id,
		account: account,
		countryCodes: ['CA']
	});
	expect(directStatus.status).toBe(KYCVerificationStatus.PASSED);

	/* This provider does not publish getVerificationURL, so the caller keeps the link it already has. */
	expect(await businessVerification.getVerificationURL()).toBeNull();

	const individualCountries = (await kycClient.getSupportedCountries()).map(function(country) {
		return(country.code);
	});
	expect(individualCountries).not.toContain('CA');

	const businessCountries = (await kycClient.getSupportedCountries('business')).map(function(country) {
		return(country.code);
	});
	expect(businessCountries).toContain('CA');
}, 30000);

test('KYC Anchor Client Test - provider country codes the SDK cannot parse', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { userClient: client } = await createNodeAndClient(account);

	const kycCAAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const kycCABuilder = new KeetaNet.lib.Utils.Certificate.CertificateBuilder({
		subjectPublicKey: kycCAAccount,
		issuer: kycCAAccount,
		serial: 1,
		validFrom: new Date(Date.now() - 30_000),
		validTo: new Date(Date.now() + 120_000)
	});
	const kycCA = await kycCABuilder.build();

	await using server = new KeetaNetKYCAnchorHTTPServer({
		signer: account,
		ca: kycCA,
		client: client,
		kycProviderURL: 'https://example.com/journey/{id}',
		kyc: {
			countryCodes: ['US'],
			verificationStarted: async function() {
				return({
					ok: true,
					id: crypto.randomUUID(),
					expectedCost: {
						min: '0',
						max: '0',
						token: client.baseToken.publicKeyString.get()
					}
				});
			},
			getCertificates: async function() {
				return([{ certificate: '' }]);
			},
			getVerificationStatus: async function() {
				return({ status: KYCVerificationStatus.PASSED });
			}
		}
	});

	await server.start();

	/*
	 * The provider publishes one country code the SDK does not
	 * recognize next to one it does.
	 */
	await client.setInfo({
		name: 'TEST',
		description: 'KYC Anchor Test Root (unknown country code)',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			services: {
				kyc: {
					Test: {
						...await server.serviceMetadata(),
						countryCodes: ['US', 'XX']
					}
				}
			}
		})
	});

	const debugLogs: unknown[][] = [];
	function ignore(): void {
		/* Only debug messages are checked */
	}
	const kycClient = new KeetaNetAnchor.KYC.Client(client, {
		root: account,
		logger: {
			log: ignore,
			debug: function(...args: unknown[]) {
				debugLogs.push(args);
			},
			info: ignore,
			warn: ignore,
			error: ignore
		}
	});

	/* The resolver lists only the codes it can parse */
	const supportedCountries = (await kycClient.getSupportedCountries()).map(function(country) {
		return(country.code);
	});
	expect(supportedCountries).toEqual(['US']);

	/*
	 * Picking a listed country must reach the provider, and the
	 * provider must report the same codes the resolver listed.
	 */
	const providers = await kycClient.createVerification({
		countryCodes: ['US'],
		account: account
	});
	expect(providers.length).toBe(1);
	const provider = providers[0];
	if (provider === undefined) {
		throw(new Error('internal error: no provider available'));
	}
	const providerCountryCodes = (await provider.countryCodes())?.map(function(country) {
		return(country.code);
	});
	expect(providerCountryCodes).toEqual(supportedCountries);

	/* The lookups by provider ID resolve the same provider */
	const verification = await provider.startVerification();
	const status = await kycClient.getVerificationStatus(verification.providerID, {
		id: verification.id,
		account: account,
		countryCodes: ['US']
	});
	expect(status.status).toBe(KYCVerificationStatus.PASSED);

	/* The skipped code is logged at debug level */
	const skippedLogs = debugLogs.filter(function(args) {
		return(String(args[0]).startsWith('Ignoring invalid country code from KYC provider'));
	});
	expect(skippedLogs.length).toBeGreaterThan(0);
	expect(String(skippedLogs[0]?.[1])).toContain('XX');
}, 30000);
