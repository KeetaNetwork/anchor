import { test, expect } from 'vitest';
import { KeetaNet } from '../../client/index.js';
import * as KeetaNetAnchor from '../../client/index.js';
import { createNodeAndClient } from '../../lib/utils/tests/node.js';
import KeetaAnchorResolver from '../../lib/resolver.js';
import type { ServiceMetadataExternalizable } from '../../lib/resolver.js';
import { AnchorExternal } from '../../lib/anchor-external.js';
import { KeetaNetFXAnchorEstimateHTTPServer, KeetaNetFXAnchorHTTPServer } from './server.js';
import type { KeetaAnchorFXServerConfig, KeetaFXInternalPriceQuote } from './server.js';
import type { KeetaAnchorQueueEntry } from '../../lib/queue/index.js';
import { KeetaAnchorQueueStorageDriverMemory } from '../../lib/queue/index.js';
import { asleep } from '../../lib/utils/asleep.js';
import type { ConversionInput, ConversionInputCanonicalJSON, KeetaFXAnchorQuote, KeetaNetToken } from './common.js';
import { assertConversionInputCanonicalJSON, isKeetaFXAnchorEstimateResponse, Errors as FXErrors } from './common.js';
import type { JSONSerializable } from '../../lib/utils/json.js';
import { acceptShownTerms } from '../../lib/utils/tests/fx.js';
import type KeetaFXAnchorClient from './client.js';
import { KeetaAnchorError, KeetaAnchorUserError } from '../../lib/error.js';
import type { Routes } from '../../lib/http-server/index.js';
import type { TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import type { ISOCurrencyCode } from '@keetanetwork/currency-info';
import type { GetPricesArgs } from './client.js';
import type { SharedAnchorMetadataLegalExtension } from '../../lib/metadata.types.js';

const DEBUG = false;
const logger = DEBUG ? console : undefined;
const toJSONSerializable = KeetaNet.lib.Utils.Conversion.toJSONSerializable;

const testCurrencyBTC = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0, KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
const seed = 'B56AA6594977F94A8D40099674ADFACF34E1208ED965E5F7E76EE6D8A2E2744E';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NonNullableReturn<T> = T extends (...args: any[]) => infer R ? NonNullable<Awaited<R>> : never;

type KeetaFXAnchorExchangeWithProvider = NonNullableReturn<NonNullableReturn<KeetaFXAnchorClient['getQuotes']>[number]['createExchange']>;
async function waitForExchangeToComplete(server: KeetaNetFXAnchorHTTPServer, exchangeInput: KeetaFXAnchorExchangeWithProvider) {
	const timeout = Date.now() + 20_000;
	await server.pipeline.run();
	await server.pipeline.maintain();

	let exchangeStatus: Awaited<ReturnType<typeof exchangeInput.getExchangeStatus>>;
	exchangeStatus = await exchangeInput.getExchangeStatus();

	while (exchangeStatus?.status !== 'completed') {
		if (Date.now() > timeout) {
			throw(new Error(`Timeout waiting for exchangeID ${exchangeInput.exchange.exchangeID} to complete -- status is ${JSON.stringify(exchangeStatus)}`));
		}

		exchangeStatus = await exchangeInput.getExchangeStatus();
		// logger?.debug('waitForExchangeToComplete', `Polled exchange status for exchangeID ${exchangeInput.exchange.exchangeID}:`, exchangeStatus);
		await asleep(50);
	}
	return(exchangeStatus);
}

const testingLegalField: SharedAnchorMetadataLegalExtension = {
	legal: {
		anchorDetails: {
			name: 'Test FX Anchor',
			description: { type: 'markdown', content: 'Test FX anchor details' },
			logo: 'https://example.com/fx-logo.png'
		},
		supportURL: 'https://example.com/fx-support',
		disclaimers: [
			{ purpose: 'general', content: { type: 'plaintext', content: 'Test disclaimer' }},
			{ purpose: 'general', content: { type: 'markdown', content: 'Test disclaimer' }}
		]
	}
};

for (const useDeprecated of [false, true]) {
	let addName = '';
	if (useDeprecated) {
		addName = ' (deprecated)';
	}
	test(`FX Anchor Client Test${addName}`, async function() {
		const account = KeetaNet.lib.Account.fromSeed(seed, 0);
		const quoteSigner = KeetaNet.lib.Account.fromSeed(seed, 2);

		let liquidityProviders: InstanceType<typeof KeetaNet.lib.Account>[];
		if (useDeprecated) {
			liquidityProviders = [KeetaNet.lib.Account.fromSeed(seed, 3)];
		} else {
			liquidityProviders = [
				KeetaNet.lib.Account.fromSeed(seed, 1000),
				KeetaNet.lib.Account.fromSeed(seed, 1001),
				KeetaNet.lib.Account.fromSeed(seed, 1002),
				KeetaNet.lib.Account.fromSeed(seed, 1003),
				KeetaNet.lib.Account.fromSeed(seed, 1004),
				KeetaNet.lib.Account.fromSeed(seed, 1005),
				KeetaNet.lib.Account.fromSeed(seed, 1006),
				KeetaNet.lib.Account.fromSeed(seed, 1007),
				KeetaNet.lib.Account.fromSeed(seed, 1008),
				KeetaNet.lib.Account.fromSeed(seed, 1009)
			];
		}
		await using nodeAndClient = await createNodeAndClient(account);
		const client = nodeAndClient.userClient;
		const baseToken = client.baseToken;
		const giveTokens = nodeAndClient.give.bind(nodeAndClient);

		const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
		if (!testCurrencyUSD.isToken()) {
			throw(new Error('USD is not a token'));
		}
		const initialAccountUSDBalance = 500000n;
		await client.modTokenSupplyAndBalance(initialAccountUSDBalance, testCurrencyUSD);

		const initialAccountBalanceUSD = await client.balance(testCurrencyUSD);
		expect(initialAccountBalanceUSD).toBe(initialAccountUSDBalance);

		const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
		if (!testCurrencyEUR.isToken()) {
			throw(new Error('USD is not a token'));
		}
		const initialLiquidityProviderEURBalancePerLiquidityProvider = 100000n;
		const initialLiquidityProviderEURBalanceTotal = initialLiquidityProviderEURBalancePerLiquidityProvider * BigInt(liquidityProviders.length);

		/**
		 * Allocate some tokens for the user account to send to the liquidity providers
		 */
		await giveTokens(client.account, 50n * BigInt(liquidityProviders.length));

		for (const liquidityProvider of liquidityProviders) {
			await client.modTokenSupplyAndBalance(initialLiquidityProviderEURBalancePerLiquidityProvider, testCurrencyEUR, { account: liquidityProvider });
			const permissionsPublish = await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyEUR });
			expect(permissionsPublish.publish).toBe(true);
			const permissionsPublishUSD = await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyUSD });
			expect(permissionsPublishUSD.publish).toBe(true);

			const initialLiquidityProviderBalances = await client.allBalances({ account: liquidityProvider });
			expect(toJSONSerializable(initialLiquidityProviderBalances)).toEqual(toJSONSerializable([{ token: testCurrencyEUR, balance: initialLiquidityProviderEURBalancePerLiquidityProvider }]));

			/**
			 * Give the liquidity provider some KTA to pay fees
			 */
			await client.send(liquidityProvider, 50n, baseToken);
		}

		await using invalidServer = new KeetaNetFXAnchorHTTPServer({
			account: liquidityProviders[0],
			client: client,
			quoteSigner: quoteSigner,
			fx: {
				// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
				getConversionRateAndFee: async function() { return({} as Omit<KeetaFXAnchorQuote, 'request' | 'signed' >) }
			}
		});

		let serverArgs: Partial<ConstructorParameters<typeof KeetaNetFXAnchorHTTPServer>[0]>;
		if (useDeprecated) {
			serverArgs = {
				account: liquidityProviders[0]
			};
		} else {
			const liquidityProviderSigner = KeetaNet.lib.Account.fromSeed(seed, 3);

			/*
			 * Grant the liquidity provider signer SEND_ON_BEHALF permission to all liquidity providers
			 */
			for (const liquidityProvider of liquidityProviders) {
				const builder = client.client.makeBuilder({ signer: liquidityProvider.assertAccount() });
				builder.updatePermissions(liquidityProviderSigner, new KeetaNet.lib.Permissions(['SEND_ON_BEHALF']));
				await client.publishBuilder(builder);
			}

			serverArgs = {
				accounts: new KeetaNet.lib.Account.Set(liquidityProviders),
				signer: liquidityProviderSigner
			};
		}

		await using server = new KeetaNetFXAnchorHTTPServer({
			logger: logger,
			...serverArgs,
			quoteSigner: quoteSigner,
			client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
			storage: {
				queue: new KeetaAnchorQueueStorageDriverMemory({
					logger: logger,
					id: 'queue'
				}),
				autoRun: false
			},
			fx: {
				...testingLegalField,
				from: [
					{
						currencyCodes: [testCurrencyUSD.publicKeyString.get()],
						to: [testCurrencyEUR.publicKeyString.get(), testCurrencyUSD.publicKeyString.get()]
					},
					{
						currencyCodes: [testCurrencyEUR.publicKeyString.get()],
						to: [testCurrencyUSD.publicKeyString.get()]
					},
					{
						currencyCodes: [testCurrencyUSD.publicKeyString.get()],
						to: [testCurrencyBTC.publicKeyString.get()]
					}
				],
				getConversionRateAndFee: async function(request) {
					let rate = 0.88;
					if (request.affinity === 'to') {
						rate = 1 / rate;
					}
					const liquidityProviderAccount = liquidityProviders[Math.floor(Math.random() * liquidityProviders.length)];
					if (liquidityProviderAccount === undefined) {
						throw(new Error('internal error: No liquidity provider account'));
					}
					return({
						account: liquidityProviderAccount,
						convertedAmount: BigInt(request.amount) * BigInt(Math.round(rate * 1000)) / 1000n,
						cost: {
							amount: 5n,
							token: baseToken
						}
					});
				}
			}
		});

		/*
		 * Start the FX Anchor Server and get the URL
		 */
		await invalidServer.start();
		const invalidServerURL = invalidServer.url;
		await server.start();
		const serverURL = server.url;

		const results = await client.setInfo({
			description: 'FX Anchor Test Root',
			name: 'TEST',
			metadata: KeetaAnchorResolver.Metadata.formatMetadata({
				version: 1,
				currencyMap: {
					USD: testCurrencyUSD.publicKeyString.get(),
					EUR: testCurrencyEUR.publicKeyString.get(),
					'$BTC': testCurrencyBTC.publicKeyString.get()
				},
				services: {
					fx: {
						Bad: {
							from: [{
								currencyCodes: ['FOO'],
								to: ['BAR']
							}],
							operations: {
								getEstimate: 'https://example.com/getEstimate.json',
								getQuote: 'https://example.com/getQuote.json',
								createExchange: 'https://example.com/createExchange.json',
								getExchangeStatus: 'https://example.com/createVerification.json'
							}
						},
						// XXX:TODO Figure out why this type is not assignable to ServiceMetadataExternalizable
						// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any, @typescript-eslint/consistent-type-assertions
						Test: await server.serviceMetadata() as any,
						Test2: {
							/* Not built by a server, so nothing rejected this http: supportURL before publishing */
							legal: {
								anchorDetails: { name: 'Test2 FX Anchor' },
								supportURL: 'http://example.com/fx-support'
							},
							from: [
								{
									currencyCodes: [testCurrencyUSD.publicKeyString.get()],
									to: [testCurrencyBTC.publicKeyString.get()],
									kycProviders: ['Test']
								},
								{
									currencyCodes: [testCurrencyEUR.publicKeyString.get()],
									to: [testCurrencyBTC.publicKeyString.get()],
									kycProviders: ['Test']
								}
							],
							operations: {
								getEstimate: `${invalidServerURL}/api/getEstimate`,
								getQuote: `${invalidServerURL}/api/getQuote`,
								createExchange: `${invalidServerURL}/api/createExchange`
							}
						},
						TestAffinityFromOnly: {
							from: [
								{
									currencyCodes: [testCurrencyUSD.publicKeyString.get()],
									to: [testCurrencyBTC.publicKeyString.get()],
									supportedAffinities: { from: true, to: false }
								}
							],
							operations: {
								getEstimate: `${serverURL}/api/getEstimate`,
								getQuote: `${serverURL}/api/getQuote`,
								createExchange: `${serverURL}/api/createExchange`,
								getExchangeStatus: `${serverURL}/api/getExchangeStatus/{id}`
							}
						}
					}
				}
			})
		});
		logger?.log('Set info results:', results);

		await expect(async function() {
			const noSignerUserClient = new KeetaNet.UserClient({
				client: client.client,
				network: client.network,
				networkAlias: client.config.networkAlias,
				account: KeetaNet.lib.Account.fromPublicKeyString(account.publicKeyString.get()),
				signer: null,
				usePublishAid: false
			});
			// Should fail with no signer error
			new KeetaNetAnchor.FX.Client(noSignerUserClient, {
				root: account,
				logger: logger
			});
		}).rejects.toThrow();

		const fxClientConversions = new KeetaNetAnchor.FX.Client(client, {
			root: account,
			signer: account,
			account: account,
			logger: logger
		});

		const conversionTests = [
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({ from: 'USD' })) },
				result: { conversions: [testCurrencyEUR.publicKeyString.get(), testCurrencyBTC.publicKeyString.get()] }
			},
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({ from: 'EUR' })) },
				result: { conversions: [testCurrencyUSD.publicKeyString.get(), testCurrencyBTC.publicKeyString.get()] }
			},
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({ from: '$BTC' })) },
				result: null
			},
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({ to: '$BTC' })) },
				result: { conversions: [testCurrencyUSD.publicKeyString.get(), testCurrencyEUR.publicKeyString.get()] }
			},
			{
				// no provider offers this pair
				test: async function() { return(await fxClientConversions.getEstimates({ from: '$BTC', to: 'USD', amount: 10n, affinity: 'from' })) },
				result: null
			},
			{
				test: async function() { return(await fxClientConversions.getQuotes({ from: '$BTC', to: 'USD', amount: 10n, affinity: 'from' })) },
				result: null
			},
			{
				// invalid currency codes
				// @ts-expect-error
				test: async function() { return(await fxClientConversions.getEstimates({ from: 'FOO', to: 'BAR', amount: 10n, affinity: 'from' })) },
				result: false
			},
			{
				// @ts-expect-error
				test: async function() { return(await fxClientConversions.getQuotes({ from: 'FOO', to: 'BAR', amount: 10n, affinity: 'from' })) },
				result: false
			},
			{
				// Cannot convert negative amount
				test: async function() { return(await fxClientConversions.getEstimates({ from: 'USD', to: 'EUR', amount: -10n, affinity: 'from' })) },
				result: false
			},
			{
				test: async function() { return(await fxClientConversions.getQuotes({ from: 'USD', to: 'EUR', amount: -10n, affinity: 'from' })) },
				result: false
			},
			{
				// invalid anchor server throws an error but SDK returns null
				test: async function() { return(await fxClientConversions.getEstimates({ from: 'EUR', to: '$BTC', amount: 10n, affinity: 'from' })) },
				result: null
			},
			{
				test: async function() { return(await fxClientConversions.getQuotes({ from: 'EUR', to: '$BTC', amount: 10n, affinity: 'from' })) },
				result: null
			},
			{
				// @ts-expect-error
				test: async function() { return(await fxClientConversions.listPossibleConversions({ from: 'FOO' })) },
				result: false
			},
			{
				// @ts-expect-error
				test: async function() { return(await fxClientConversions.listPossibleConversions({ to: 'BAR' })) },
				result: false
			},
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({})) },
				result: false
			},
			{
				test: async function() { return(await fxClientConversions.listPossibleConversions({ from: 'USD', to: 'EUR' })) },
				result: false
			}
		];

		for (const test of conversionTests) {
			if (test.result === false) {
				await expect(test.test()).rejects.toThrow();
			} else {
				const result = await test.test();
				expect(result).toEqual(test.result);
			}
		}

		/*
		 * Verify that supportedAffinities filtering works correctly in getBaseProvidersForConversion.
		 * TestAffinityFromOnly supports USD->BTC with affinity 'from' only (to: false).
		 */
		const fromAffinityProviders = await fxClientConversions.getBaseProvidersForConversion({
			from: 'USD',
			to: testCurrencyBTC,
			amount: 100n,
			affinity: 'from'
		});
		expect(fromAffinityProviders?.map(p => String(p.providerID))).toContain('TestAffinityFromOnly');

		const toAffinityProviders = await fxClientConversions.getBaseProvidersForConversion({
			from: 'USD',
			to: testCurrencyBTC,
			amount: 100n,
			affinity: 'to'
		});
		expect(toAffinityProviders?.map(p => String(p.providerID))).not.toContain('TestAffinityFromOnly');

		const fxClient = new KeetaNetAnchor.FX.Client(client, {
			root: account,
			logger: logger
		});

		{
			// Ensure legal field is properly exposed on client metadata
			const providers = await fxClient.getBaseProvidersForConversion({
				from: 'USD',
				to: 'EUR',
				amount: 100n,
				affinity: 'from'
			}, undefined, { providerIDs: [ 'Test' ] });

			expect(providers?.length).toEqual(1);
			expect(providers?.[0]?.serviceInfo.legal).toEqual(testingLegalField.legal);
			expect(providers?.[0]?.serviceInfo.legal?.anchorDetails).toEqual(testingLegalField.legal?.anchorDetails);

			const disclaimersFromClient = await fxClient.getLegalDisclaimersById('Test');
			expect(disclaimersFromClient).toEqual(testingLegalField.legal?.disclaimers)
			expect(disclaimersFromClient).toEqual(providers?.[0]?.serviceInfo.legal?.disclaimers)

			const disclaimersFromClientFromTest2 = await fxClient.getLegalDisclaimersById('Test2');
			expect(disclaimersFromClientFromTest2).toEqual(null)

			/* An http: supportURL is dropped on resolve while the rest of legal is kept */
			const test2Providers = await fxClient.getBaseProvidersForConversion({
				from: 'USD',
				to: '$BTC',
				amount: 100n,
				affinity: 'from'
			}, undefined, { providerIDs: [ 'Test2' ] });
			expect(test2Providers?.length).toEqual(1);
			expect(test2Providers?.[0]?.serviceInfo.legal).toEqual({ anchorDetails: { name: 'Test2 FX Anchor' }});

			/* A server configured with an http: supportURL refuses to build its metadata */
			await using misconfiguredServer = new KeetaNetFXAnchorHTTPServer({
				account: liquidityProviders[0],
				client: client,
				quoteSigner: quoteSigner,
				fx: {
					legal: { ...testingLegalField.legal, supportURL: 'http://example.com/fx-support' },
					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
					getConversionRateAndFee: async function() { return({} as Omit<KeetaFXAnchorQuote, 'request' | 'signed' >) }
				}
			});
			await misconfiguredServer.start();
			await expect(misconfiguredServer.serviceMetadata()).rejects.toThrow('Invalid supportURL protocol');
		}

		/* Get Estimate from Currency Codes */
		const requestCurrencyCodes: ConversionInput = { from: 'USD', to: 'EUR', amount: 100n, affinity: 'from' };
		/* Get Estimate from Tokens */
		const requestTokens: ConversionInput = { from: testCurrencyUSD, to: testCurrencyEUR, amount: 100n, affinity: 'from' };
		/* Get Estimate from Currency Codes Affinity: to */
		// TODO - provide more dynamic KeetaNetFXAnchorHTTPServer responses
		const requestCurrencyCodesTo: ConversionInput = { from: 'USD', to: 'EUR', amount: 88n, affinity: 'to' };

		let cumulativeEURChange = 0n;
		let cumulativeUSDChange = 0n;
		for (const request of [requestCurrencyCodes, requestTokens, requestCurrencyCodesTo]) {
			const requestCanonical = {
				from: testCurrencyUSD,
				to: testCurrencyEUR,
				amount: request.amount,
				affinity: request.affinity
			};

			const estimates = await fxClient.getEstimates(request);
			if (estimates === null) {
				throw(new Error('Estimates is NULL'));
			}
			const estimate = estimates[0];
			if (estimate === undefined) {
				throw(new Error('Estimate is undefined'));
			}
			let rate = 0.88;
			if (request.affinity === 'to') {
				rate = 1 / rate;
			}
			expect(toJSONSerializable(estimate.estimate)).toEqual(toJSONSerializable({
				requiresQuote: true,
				request: requestCanonical,
				convertedAmount: BigInt(requestCanonical.amount) * BigInt(Math.round(rate * 1000)) / 1000n,
				expectedCost: {
					min: 5n,
					max: 5n,
					token: baseToken
				}
			}));

			const quotes = await fxClient.getQuotes(request);
			if (quotes === null) {
				throw(new Error('Quotes is NULL'));
			}
			const quote = quotes[0];
			if (quote === undefined) {
				throw(new Error('Quote is undefined'));
			}

			/*
			 * Ensure the quote is from one of the liquidity providers
			 */
			expect(liquidityProviders.find(function(liquidityProvider) {
				return(liquidityProvider.comparePublicKey(quote.quote.account));
			})).toBeDefined();

			/*
			 * Ensure the quote is correct based on hard-coded values
			 */
			expect(toJSONSerializable(quote.quote)).toEqual(toJSONSerializable({
				request: requestCanonical,
				account: quote.quote.account,
				convertedAmount: BigInt(requestCanonical.amount) * BigInt(Math.round(rate * 1000)) / 1000n,
				cost: {
					amount: 5n,
					token: baseToken
				},
				signed: {
					...quote.quote.signed
				}
			}));

			// TODO - figure out a way to create a different estimate than quote on the http server
			// await expect(async function(){
			// 	await estimate.getQuote(0.001);
			// }).rejects.toThrow();

			const quoteFromEstimate = await estimate.getQuote();

			/*
			 * Ensure the quote is from one of the liquidity providers
			 */
			expect(liquidityProviders.find(function(liquidityProvider) {
				return(liquidityProvider.comparePublicKey(quoteFromEstimate.quote.account));
			})).toBeDefined();

			/*
			 * Ensure the quote is correct based on hard-coded values
			 */
			expect(toJSONSerializable(quoteFromEstimate.quote)).toEqual(toJSONSerializable({
				request: requestCanonical,
				account: quoteFromEstimate.quote.account,
				convertedAmount: BigInt(requestCanonical.amount) * BigInt(Math.round(rate * 1000)) / 1000n,
				cost: {
					amount: 5n,
					token: baseToken
				},
				signed: {
					...quoteFromEstimate.quote.signed
				}
			}));

			/*
			 * Create Exchange with Block
			 */
			const sendAmount = requestCanonical.affinity === 'from' ? requestCanonical.amount : quoteFromEstimate.quote.convertedAmount;
			const receiveAmount = requestCanonical.affinity === 'from' ? quoteFromEstimate.quote.convertedAmount : requestCanonical.amount;
			const headBlock = await client.head();
			const swapBlockBuilder = new KeetaNet.lib.Block.Builder({
				account,
				network: client.network,
				previous: headBlock ?? KeetaNet.lib.Block.NO_PREVIOUS,
				operations: [
					{
						type: KeetaNet.lib.Block.OperationType.SEND,
						to: quoteFromEstimate.quote.account,
						token: requestCanonical.from,
						amount: sendAmount
					},
					{
						type: KeetaNet.lib.Block.OperationType.RECEIVE,
						from: quoteFromEstimate.quote.account,
						token: requestCanonical.to,
						amount: receiveAmount,
						exact: true
					}
				]
			});

			const invalidSwapBlock = await swapBlockBuilder.seal();
			await expect((async function() {
				// Missing cost operation so server should reject it
				await quoteFromEstimate.createExchange(invalidSwapBlock);
			})).rejects.toThrow();

			swapBlockBuilder.unseal();
			// Add the cost to the operations
			swapBlockBuilder.addOperation(
				{
					type: KeetaNet.lib.Block.OperationType.SEND,
					to: quoteFromEstimate.quote.account,
					token: quoteFromEstimate.quote.cost.token,
					amount: quoteFromEstimate.quote.cost.amount
				}
			);
			const swapRequestBlock = await swapBlockBuilder.seal();

			const exchangeWithBlock = await quoteFromEstimate.createExchange(swapRequestBlock);

			// TODO - fix createConversionSwap in server setup to complete swap and return ID
			expect(exchangeWithBlock.exchange.exchangeID).toBeDefined();

			const exchangeStatusFirst = await exchangeWithBlock.getExchangeStatus();
			expect(exchangeStatusFirst.exchangeID).toBe(exchangeWithBlock.exchange.exchangeID);
			expect(exchangeStatusFirst.status).toBe('pending');
			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-member-access
			expect((exchangeStatusFirst as any).blockhash).toBeUndefined();

			/**
			 * Wait for exchange to complete in the queue -- because we're using the same
			 * account, if we do not wait for it to complete the account head block
			 * will be wrong on the second block submission
			 */
			const exchangeStatusWithBlock = await waitForExchangeToComplete(server, exchangeWithBlock);
			expect(exchangeStatusWithBlock.exchangeID).toBe(exchangeWithBlock.exchange.exchangeID);
			expect(exchangeStatusWithBlock.status).toBe('completed');
			expect(exchangeStatusWithBlock.blockhash).toBeDefined();

			/* A quote pays for one exchange, so the second swap needs a new quote */
			const reuseError = await quoteFromEstimate.createExchange(undefined, acceptShownTerms(quoteFromEstimate)).then(function() {
				return(null);
			}, function(error: unknown) {
				return(error);
			});
			expect(FXErrors.QuoteValidationFailed.isInstance(reuseError)).toBe(true);

			const secondQuote = await estimate.getQuote();
			const exchange = await secondQuote.createExchange(undefined, acceptShownTerms(secondQuote));
			expect(exchange.exchange.exchangeID).toBeDefined();

			const exchangeStatus = await waitForExchangeToComplete(server, exchange);
			expect(exchangeStatus.exchangeID).toBe(exchange.exchange.exchangeID);
			expect(exchangeStatus.status).toBe('completed');
			expect(exchangeStatus.blockhash).toBeDefined();

			/* Multiply by 2 since the same swap was exchanged twice */
			cumulativeEURChange += BigInt(receiveAmount) * 2n;
			cumulativeUSDChange += BigInt(sendAmount) * 2n;

			const sortBalances = (a: { balance: bigint, token: KeetaNetToken; }, b: { balance: bigint, token: KeetaNetToken; }) => Number(a.balance - b.balance);
			const removeBaseTokenBalanceEntry = function(balanceEntry: { balance: bigint, token: KeetaNetToken; }) {
				/* Remove the KTA token balance since it may have changed due to fees */
				return(!balanceEntry.token.comparePublicKey(baseToken));
			};
			const newAccountBalances = (await client.allBalances({ account })).filter(removeBaseTokenBalanceEntry);

			expect(toJSONSerializable([...newAccountBalances].sort(sortBalances))).toEqual(toJSONSerializable([{ token: testCurrencyEUR, balance: cumulativeEURChange }, { token: testCurrencyUSD, balance: (initialAccountUSDBalance - cumulativeUSDChange) }].sort(sortBalances)));

			/*
			 * Sum the balances of all tokens of all liquidity providers
			 */
			const newLiquidityBalances = (await Promise.all(liquidityProviders.map(async function(liquidityProvider) {
				return((await client.allBalances({ account: liquidityProvider })).filter(removeBaseTokenBalanceEntry));
			}))).reduce(function(sum, current) {
				for (const entry of current) {
					const existingEntry = sum.find(function(sumEntry) {
						return(sumEntry.token.comparePublicKey(entry.token));
					});
					if (existingEntry) {
						existingEntry.balance += entry.balance;
					} else {
						sum.push({ token: entry.token, balance: entry.balance });
					}
				}

				return(sum);
			}, []);

			try {
				expect(toJSONSerializable([...newLiquidityBalances].sort(sortBalances))).toEqual(toJSONSerializable([{ token: testCurrencyUSD, balance: cumulativeUSDChange }, { token: testCurrencyEUR, balance: (initialLiquidityProviderEURBalanceTotal - cumulativeEURChange) }].sort(sortBalances)));
			} catch (balanceCheckError) {
				console.error('Liquidity Provider Balances:', newLiquidityBalances);
				console.error('Expected Balances:', [{ token: testCurrencyUSD.publicKeyString.get(), balance: cumulativeUSDChange, tokenName: 'USD' }, { token: testCurrencyEUR.publicKeyString.get(), balance: (initialLiquidityProviderEURBalanceTotal - cumulativeEURChange), tokenName: 'EUR' }]);
				throw(balanceCheckError);
			}

		}

		{
			/**
			 * Check sending blocks that are able to get to the queue but fail later mark the queue as failed
			 */

			const userBalanceUSD = await client.balance(testCurrencyUSD);
			const swapValue = userBalanceUSD + 5n;
			const quotes = await fxClient.getQuotes({ from: 'USD', to: 'EUR', amount: swapValue, affinity: 'from' });

			const quote = quotes?.[0];

			if (!quote) {
				throw(new Error('could not get single quote in test'));
			}

			const negativeBalanceSwapBlockBuilder = client.initBuilder();
			negativeBalanceSwapBlockBuilder.receive(quote.quote.account, quote.quote.convertedAmount, quote.quote.request.to);
			negativeBalanceSwapBlockBuilder.send(quote.quote.account, swapValue, quote.quote.request.from);
			negativeBalanceSwapBlockBuilder.send(quote.quote.account, quote.quote.cost.amount, quote.quote.cost.token);
			const computeResult = await negativeBalanceSwapBlockBuilder.computeBlocks();
			const computedBlock = computeResult.blocks[0];
			if (!computedBlock) {
				throw(new Error('No computed block'));
			}

			/* Limits cannot be checked against a block the caller built, so they are refused */
			await expect(quote.createExchange(computedBlock, { limits: { maxSend: 1n }})).rejects.toThrow('createExchange applies limits only to a block it builds');
			const exchange = await quote.createExchange(computedBlock);

			let gotError;

			try {
				await waitForExchangeToComplete(server, exchange);
			} catch (error) {
				gotError = error;
			}

			if (!gotError || !(gotError instanceof Error)) {
				throw(new Error('expected queue to fail'));
			}

			expect(gotError.message.includes('FX request failed: Exchange failed')).toEqual(true);
		}
	}, 30_000);
}


test('createExchange handles missing status field', async function() {
	const account = KeetaNet.lib.Account.fromSeed(seed, 0);
	const quoteSigner = KeetaNet.lib.Account.fromSeed(seed, 2);
	const liquidityProvider = KeetaNet.lib.Account.fromSeed(seed, 3);

	await using nodeAndClient = await createNodeAndClient(account);
	const client = nodeAndClient.userClient;
	const baseToken = client.baseToken;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyUSD.isToken()) {
		throw(new Error('USD is not a token'));
	}
	await client.modTokenSupplyAndBalance(500000n, testCurrencyUSD);

	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyEUR.isToken()) {
		throw(new Error('EUR is not a token'));
	}

	await giveTokens(client.account, 50n);
	await client.modTokenSupplyAndBalance(100000n, testCurrencyEUR, { account: liquidityProvider });
	await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyEUR });
	await client.send(liquidityProvider, 50n, baseToken);

	let fetchIntercepted = false;

	// Create a custom server that returns responses without status field
	await using server = new (class MockedKeetaNetFXAnchorHTTPServer extends KeetaNetFXAnchorHTTPServer {
		protected async initRoutes(config: KeetaAnchorFXServerConfig): Promise<Routes> {
			const routes = await super.initRoutes(config);

			// Override the createExchange route to return response without status field
			routes['POST /api/createExchange'] = async function() {
				fetchIntercepted = true;
				return({
					output: JSON.stringify({
						// Note: status field is intentionally missing
						ok: true,
						exchangeID: 'test-exchange-123'
					})
				});
			};

			return(routes);
		}
	})({
		logger: logger,
		account: liquidityProvider,
		quoteSigner: quoteSigner,
		client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
		storage: {
			queue: new KeetaAnchorQueueStorageDriverMemory({
				logger: logger,
				id: 'queue'
			}),
			autoRun: false
		},
		fx: {
			from:  [{
				currencyCodes: [testCurrencyUSD.publicKeyString.get()],
				to: [testCurrencyEUR.publicKeyString.get()]
			}],
			getConversionRateAndFee: async function(request) {
				return({
					account: liquidityProvider,
					convertedAmount: BigInt(request.amount) * 88n / 100n,
					cost: {
						amount: 5n,
						token: baseToken
					}
				});
			}
		}
	});

	await server.start();

	const results = await client.setInfo({
		description: 'FX Anchor Test - Missing Status',
		name: 'TEST',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: { Test: await server.serviceMetadata() }
			}
		})
	});
	logger?.log('Set info results:', results);

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: account,
		logger: logger
	});

	const request: ConversionInput = { from: 'USD', to: 'EUR', amount: 100n, affinity: 'from' };
	const quotes = await fxClient.getQuotes(request);

	const quote = quotes?.[0];

	if (!quote) {
		throw(new Error('No quotes available'));
	}

	const exchange = await quote.createExchange(undefined, acceptShownTerms(quote));

	expect(fetchIntercepted).toBe(true);
	expect(exchange.exchange.exchangeID).toBe('test-exchange-123');
	expect(exchange.exchange.status).toBe('completed');
}, 30_000);

test('FX Client resolves a settled exchange by account and reports its conversion summary', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const quoteSigner = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const liquidityProvider = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

	await using nodeAndClient = await createNodeAndClient(account);
	const client = nodeAndClient.userClient;
	const baseToken = client.baseToken;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	await client.modTokenSupplyAndBalance(500000n, testCurrencyUSD);
	await giveTokens(client.account, 50n);
	await client.modTokenSupplyAndBalance(100000n, testCurrencyEUR, { account: liquidityProvider });
	await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyEUR });
	await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyUSD });
	await client.send(liquidityProvider, 50n, baseToken);

	await using server = new KeetaNetFXAnchorHTTPServer({
		logger: logger,
		account: liquidityProvider,
		metadataSigner: liquidityProvider,
		quoteSigner: quoteSigner,
		client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
		storage: {
			queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'queue' }),
			autoRun: false
		},
		fx: {
			from: [{
				currencyCodes: [testCurrencyUSD.publicKeyString.get()],
				to: [testCurrencyEUR.publicKeyString.get()]
			}],
			getConversionRateAndFee: async function(request) {
				return({
					account: liquidityProvider,
					convertedAmount: BigInt(request.amount) * 88n / 100n,
					cost: { amount: 5n, token: baseToken }
				});
			}
		}
	});

	await server.start();

	await client.setInfo({
		description: 'FX Anchor provider-by-account Test',
		name: 'TEST',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: { Test: await server.serviceMetadata() }
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, { root: account, signer: account, account: account, logger: logger });
	const quotes = await fxClient.getQuotes({ from: 'USD', to: 'EUR', amount: 100n, affinity: 'from' });
	const quote = quotes?.[0];
	if (quote === undefined) {
		throw(new Error('Expected a USD to EUR quote'));
	}

	const exchange = await quote.createExchange(undefined, acceptShownTerms(quote));
	const completed = await waitForExchangeToComplete(server, exchange);
	expect(completed.status).toBe('completed');

	const provider = await fxClient.getProviderByAccount(liquidityProvider.publicKeyString.get(), [ 'getExchangeStatus' ]);
	if (provider === null) {
		throw(new Error('Expected to resolve the FX provider by liquidity provider account'));
	}

	const status = await provider.getExchangeStatus(exchange.exchange.exchangeID);
	expect(status.exchangeID).toBe(exchange.exchange.exchangeID);
	expect(status.status).toBe('completed');

	if (status.status !== 'completed' || status.conversion === undefined) {
		throw(new Error('Expected a completed exchange with a conversion summary'));
	}

	expect(status.conversion.from).toEqual({ token: testCurrencyUSD.publicKeyString.get(), amount: '100' });
	expect(status.conversion.to).toEqual({ token: testCurrencyEUR.publicKeyString.get(), amount: '88' });
	expect(status.conversion.cost).toEqual({ token: baseToken.publicKeyString.get(), amount: '5' });
	expect(status.conversion.liquidityProvider).toBe(liquidityProvider.publicKeyString.get());
}, 30_000);

test('createExchange succeeds when FX fee is charged in the send token', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const quoteSigner = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const liquidityProvider = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

	await using nodeAndClient = await createNodeAndClient(account);
	const client = nodeAndClient.userClient;
	const baseToken = client.baseToken;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const initialUSDBalance = 500000n;
	const swapAmount = 100n;
	const feeAmount = 5n;

	await client.modTokenSupplyAndBalance(initialUSDBalance, testCurrencyUSD);
	await giveTokens(client.account, 50n);
	await client.modTokenSupplyAndBalance(100000n, testCurrencyEUR, { account: liquidityProvider });
	await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyEUR });
	await client.updatePermissions(liquidityProvider, new KeetaNet.lib.Permissions(['ACCESS']), undefined, undefined, { account: testCurrencyUSD });
	await client.send(liquidityProvider, 50n, baseToken);

	await using server = new KeetaNetFXAnchorHTTPServer({
		logger: logger,
		account: liquidityProvider,
		metadataSigner: liquidityProvider,
		quoteSigner: quoteSigner,
		client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
		storage: {
			queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'queue' }),
			autoRun: false
		},
		fx: {
			from: [{
				currencyCodes: [testCurrencyUSD.publicKeyString.get()],
				to: [testCurrencyEUR.publicKeyString.get()]
			}],
			getConversionRateAndFee: async function(request) {
				return({
					account: liquidityProvider,
					convertedAmount: BigInt(request.amount) * 88n / 100n,
					cost: { amount: feeAmount, token: testCurrencyUSD }
				});
			}
		}
	});

	await server.start();

	await client.setInfo({
		description: 'FX Anchor same-token fee Test',
		name: 'TEST',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: { Test: await server.serviceMetadata() }
			}
		})
	});

	/* The fixture's fee is 5% of the swap, past the client's default fee cap */
	const fxClient = new KeetaNetAnchor.FX.Client(client, { root: account, signer: account, account: account, logger: logger, defaultLimits: { maxCostBps: null }});
	const quotes = await fxClient.getQuotes({ from: 'USD', to: 'EUR', amount: swapAmount, affinity: 'from' });
	const quote = quotes?.[0];
	if (quote === undefined) {
		throw(new Error('Expected a USD to EUR quote'));
	}

	expect(quote.quote.cost.token.comparePublicKey(testCurrencyUSD)).toBe(true);
	expect(quote.quote.cost.amount).toBe(feeAmount);

	const usdBefore = await client.balance(testCurrencyUSD);
	const eurBefore = await client.balance(testCurrencyEUR);

	const exchange = await quote.createExchange(undefined, acceptShownTerms(quote));
	const completed = await waitForExchangeToComplete(server, exchange);
	expect(completed.status).toBe('completed');

	const usdAfter = await client.balance(testCurrencyUSD);
	const eurAfter = await client.balance(testCurrencyEUR);
	expect(usdBefore - usdAfter).toBe(swapAmount + feeAmount);
	expect(eurAfter - eurBefore).toBe(88n);

	const provider = await fxClient.getProviderByAccount(liquidityProvider.publicKeyString.get(), [ 'getExchangeStatus' ]);
	if (provider === null) {
		throw(new Error('Expected to resolve the FX provider by liquidity provider account'));
	}

	const status = await provider.getExchangeStatus(exchange.exchange.exchangeID);
	if (status.status !== 'completed' || status.conversion === undefined) {
		throw(new Error('Expected a completed exchange with a conversion summary'));
	}

	expect(status.conversion.from).toEqual({ token: testCurrencyUSD.publicKeyString.get(), amount: String(swapAmount) });
	expect(status.conversion.to).toEqual({ token: testCurrencyEUR.publicKeyString.get(), amount: '88' });
	expect(status.conversion.cost).toEqual({ token: testCurrencyUSD.publicKeyString.get(), amount: String(feeAmount) });
}, 30_000);

test('Swap Function Negative Tests', async function() {
	const account = KeetaNet.lib.Account.fromSeed(seed, 0);
	const account2 = KeetaNet.lib.Account.fromSeed(seed, 1);
	await using nodeAndClient = await createNodeAndClient(account);
	const client = nodeAndClient.userClient;
	const fees = nodeAndClient.fees;

	/**
	 * Disable fees to avoid tests failing due to fee issues
	 */
	fees.disable();

	const { account: newToken } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!newToken.isToken()) {
		throw(new Error('New Token not Token'));
	}
	const from = { account, token: testCurrencyBTC, amount: 10n }
	const to = { account: account2, token: newToken, amount: 15n }
	const swapBlockNewToken = await client.createSwapRequest({ from, to });

	const swapMissingReceive = await (new KeetaNet.lib.Block.Builder({
		account,
		network: client.network,
		previous: KeetaNet.lib.Block.NO_PREVIOUS,
		operations: [
			{
				type: KeetaNet.lib.Block.OperationType.SEND,
				to: account,
				token: testCurrencyBTC,
				amount: 5n
			}
		]
	}).seal());

	const testFails = [
		// @ts-expect-error
		async function() { await client.acceptSwapRequest(undefined, undefined) },
		async function() { await client.acceptSwapRequest({ block: swapBlockNewToken, expected: {}}) },
		async function() { await client.acceptSwapRequest({ block: swapBlockNewToken, expected: { token: testCurrencyBTC }}) },
		async function() { await client.acceptSwapRequest({ block: swapBlockNewToken, expected: { amount: 5n }}) },
		async function() { await client.acceptSwapRequest({ block: swapMissingReceive, expected: {}}) }
	]

	for (const testFail of testFails) {
		await expect(async function() {
			await testFail()
		}).rejects.toThrow();
	}
});

async function ExpectKeetaAnchorError(errorName: string, method: () => unknown): Promise<KeetaAnchorError | KeetaAnchorUserError> {
	try {
		await method();
		expect(errorName).toEqual('Function resolved and did not throw');
		throw(new Error('expected method to throw'));
	} catch (error) {
		if (KeetaAnchorUserError.isInstance(error) || KeetaAnchorError.isInstance(error)) {
			expect(error.name).toEqual(errorName);
			return(error);
		} else {
			throw(error);
		}
	}

}

test('FX Server Estimate to Exchange Test', async function() {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const initialAccountTokenBalance = 500000n;
	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyGBP } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken() || !testCurrencyGBP.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const allTokenRecipients = [];
	allTokenRecipients.push(client.account);

	async function makeServerConfig(
		config: Pick<KeetaAnchorFXServerConfig, 'quoteConfiguration'>,
		getRate: (request: ConversionInputCanonicalJSON) => Promise<Pick<KeetaFXInternalPriceQuote, 'convertedAmount' | 'convertedAmountBound' | 'cost'>>
	): Promise<KeetaAnchorFXServerConfig> {
		const signerLiquidityAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
		allTokenRecipients.push(signerLiquidityAccount);

		await giveTokens(signerLiquidityAccount, 10000n);

		return({
			logger: logger,
			accounts: new KeetaNet.lib.Account.Set([ signerLiquidityAccount ]),
			signer: signerLiquidityAccount,
			client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
			quoteSigner: signerLiquidityAccount,
			...config,
			fx: {
				from: [{
					currencyCodes: [testCurrencyUSD.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()],
					to: [testCurrencyEUR.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()]
				}],
				acceptedCostAssets: [testCurrencyGBP.publicKeyString.get()],
				getConversionRateAndFee: async function(request) {
					const rateAndFee = await getRate(request);
					return({
						account: signerLiquidityAccount,
						...rateAndFee
					});
				}
			}
		});
	}

	await using serverRequiresQuote = new KeetaNetFXAnchorHTTPServer(await makeServerConfig({}, async function() {
		return({
			convertedAmount: 1003n,
			convertedAmountBound: 900n,
			cost: {
				amount: 0n,
				token: testCurrencyUSD
			}
		});
	}));

	const serverDoesNotRequireQuoteReturnValue = {
		convertedAmount: 1002n,
		convertedAmountBound: 850n,
		cost: {
			amount: 0n,
			token: testCurrencyUSD
		}
	};

	await using serverDoesNotRequireQuote = new KeetaNetFXAnchorHTTPServer(await makeServerConfig({
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	}, async function() {
		return(serverDoesNotRequireQuoteReturnValue);
	}));

	await using serverDoesNotRequireDoesNotIssueQuote = new KeetaNetFXAnchorHTTPServer(await makeServerConfig({
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: false
		}
	}, async function() {
		return({
			convertedAmount: 1001n,
			convertedAmountBound: 750n,
			cost: {
				amount: 0n,
				token: testCurrencyUSD
			}
		});
	}));

	for (const token of [testCurrencyUSD, testCurrencyEUR, testCurrencyGBP]) {
		await client.setInfo({ name: '', description: '', metadata: '', defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], []) }, { account: token });
		await client.modTokenSupplyAndBalance(initialAccountTokenBalance, token);

		for (const recipient of allTokenRecipients) {
			await client.send(recipient, 2000n, token);
		}
	}

	await serverRequiresQuote.start();
	await serverDoesNotRequireQuote.start();
	await serverDoesNotRequireDoesNotIssueQuote.start();

	await client.setInfo({
		name: 'TEST', description: 'FX Anchor Test Root',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get(),
				GBP: testCurrencyGBP.publicKeyString.get()
			},
			services: {
				fx: {
					TestRequiresQuote: await serverRequiresQuote.serviceMetadata(),
					TestDoesNotRequireQuote: await serverDoesNotRequireQuote.serviceMetadata(),
					TestDoesNotRequireDoesNotIssueQuote: await serverDoesNotRequireDoesNotIssueQuote.serviceMetadata()
				}
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger,
		/* Some fixtures bound their estimate 25% from its converted amount */
		defaultLimits: { maxEstimateBoundBps: null }
	});

	const localeCompareArgs = [
		'en', { usage: 'sort', sensitivity: 'base' }
	] as const;

	{
		/**
		 * Ensure server that requires quote throws correct error.
		 */
		const estimates = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' }, undefined, {
			providerIDs: [ 'TestRequiresQuote' ]
		});

		const estimate = estimates?.[0];

		if (!estimate) {
			throw(new Error('estimate should be defined'));
		}

		await ExpectKeetaAnchorError('KeetaFXAnchorQuoteRequiredError', async function() {
			await estimate.createExchange();
		})
	}

	{
		/**
		 * Check estimates
		 */
		const estimates = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' });
		if (estimates === null) {
			throw(new Error('Estimates is NULL'));
		}

		const sortedEstimates = estimates.sort(function(a, b) {
			return(String(a['provider'].providerID).localeCompare(String(b['provider'].providerID), ...localeCompareArgs));
		});

		expect(sortedEstimates.map(function(entry) {
			return({ convertedAmount: entry.estimate.convertedAmount, convertedAmountBound: entry.estimate.convertedAmountBound });
		})).toEqual([
			{ convertedAmount: 1001n, convertedAmountBound: 750n },
			{ convertedAmount: 1002n, convertedAmountBound: 850n },
			{ convertedAmount: 1003n, convertedAmountBound: 900n }
		]);
	}

	{
		/**
		 * Check quote issuing
		 */
		const quotes = await fxClient.getQuotes({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' });
		if (quotes === null) {
			throw(new Error('Estimates is NULL'));
		}

		const sortedQuotes = quotes.sort(function(a, b) {
			return(String(a['provider'].providerID).localeCompare(String(b['provider'].providerID), ...localeCompareArgs));
		});

		expect(sortedQuotes.map(function(entry) {
			return({ convertedAmount: entry.quote.convertedAmount });
		})).toEqual([
			{ convertedAmount: 1002n },
			{ convertedAmount: 1003n }
		]);
	}

	{
		/**
		 * Check quote/estimate issuing
		 */
		const quotes = await fxClient.getQuotesOrEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' });
		if (quotes === null) {
			throw(new Error('quotes/estimates is NULL'));
		}

		const sortedQuotes = quotes.sort(function(a, b) {
			return(String(a.provider.providerID).localeCompare(String(b.provider.providerID), ...localeCompareArgs));
		});

		expect(sortedQuotes.map(function(entry) {
			if (entry.isQuote) {
				return({ isQuote: true, convertedAmount: entry.quote.convertedAmount });
			} else {
				return({ isQuote: false, convertedAmount: entry.estimate.convertedAmount, convertedAmountBound: entry.estimate.convertedAmountBound });
			}
		})).toEqual([
			{ isQuote: false, convertedAmount: 1001n, convertedAmountBound: 750n },
			{ isQuote: true, convertedAmount: 1002n },
			{ isQuote: true, convertedAmount: 1003n }
		]);
	}

	{
		const estimates = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' }, undefined, {
			providerIDs: [ 'TestDoesNotRequireDoesNotIssueQuote' ]
		});



		const singleEstimate = estimates?.[0];
		if (singleEstimate === undefined) {
			throw(new Error('Could not get estimate from TestDoesNotRequireDoesNotIssueQuote'));
		}

		if (singleEstimate.isQuote) {
			throw(new Error('Expected estimate, got quote'));
		}

		expect(singleEstimate['provider'].providerID).toBe('TestDoesNotRequireDoesNotIssueQuote');

		expect(singleEstimate.estimate.convertedAmount).toBe(1001n);
		expect(singleEstimate.estimate.convertedAmountBound).toBe(750n);

		const exchange = await singleEstimate.createExchange(undefined, acceptShownTerms(singleEstimate));

		const completedStatus = await waitForExchangeToComplete(serverDoesNotRequireDoesNotIssueQuote, exchange);

		expect(completedStatus.status).toBe('completed');

		const staple = await client.client.getVoteStaple(completedStatus.blockhash);

		if (!staple) {
			throw(new Error('No staple found for exchange blockhash'));
		}

		const blocksWithoutFee = staple.blocks.filter(function(block) {
			return(block.purpose !== KeetaNet.lib.Block.Purpose.FEE);
		});
		expect(blocksWithoutFee.length).toEqual(2);

		if (singleEstimate.estimate.canPerformExchange === false || singleEstimate.estimate.requiresQuote !== false) {
			throw(new Error('Estimate should not require quote and should be able to perform exchange'));
		}

		const liquidityAccount = singleEstimate.estimate.account;

		for (let i = 0; i < blocksWithoutFee.length; i++) {
			const block = staple.blocks[i];

			if (!block) {
				throw(new Error('Missing block in staple'));
			}

			if (i === 0) {
				expect(block.account.comparePublicKey(liquidityAccount)).toBe(true);
				expect(toJSONSerializable(block.operations)).toEqual(toJSONSerializable([
					{
						type: KeetaNet.lib.Block.OperationType.SEND,
						to: userAccount,
						token: testCurrencyEUR,
						amount: 1001n
					},
					{
						type: KeetaNet.lib.Block.OperationType.RECEIVE,
						from: userAccount,
						token: testCurrencyUSD,
						amount: 1000n,
						exact: true
					}
				]));
			} else if (i === 1) {
				expect(block.account.comparePublicKey(userAccount)).toBe(true);

				/*
				 * The principal send carries an anchor external naming the FX provider with a correlation id
				 */
				const principalSend = block.operations.find(function(operation) {
					return(operation.type === KeetaNet.lib.Block.OperationType.SEND);
				});
				if (principalSend === undefined || principalSend.type !== KeetaNet.lib.Block.OperationType.SEND || principalSend.external === undefined) {
					throw(new Error('Expected the principal send to carry an anchor external'));
				}

				const decoded = await AnchorExternal.fromPlainExternal(principalSend.external);
				const anchorEntry = decoded.envelope.anchors[liquidityAccount.publicKeyString.get()];
				if (anchorEntry === undefined || !('transactionId' in anchorEntry)) {
					throw(new Error('Expected the external to name the FX provider with a correlation id'));
				}

				expect(toJSONSerializable(block.operations)).toEqual(toJSONSerializable([
					{
						type: KeetaNet.lib.Block.OperationType.SEND,
						to: liquidityAccount,
						token: testCurrencyUSD,
						amount: 1000n,
						external: principalSend.external
					},
					{
						type: KeetaNet.lib.Block.OperationType.RECEIVE,
						from: liquidityAccount,
						token: testCurrencyEUR,
						amount: 750n,
						exact: false
					}
				]));
			} else {
				expect(false).toBe(true);
			}
		}
	}

	{
		/**
		 * Ensure server is validating block being sent by client
		 */
		const quoteOrEstimates = await fxClient.getQuotesOrEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' });

		expect(quoteOrEstimates?.length).toEqual(3);

		for (const quoteOrEstimate of quoteOrEstimates ?? []) {
			let liquidityAccount;

			if (quoteOrEstimate.isQuote) {
				liquidityAccount = quoteOrEstimate.quote.account;
			} else if (quoteOrEstimate.estimate.canPerformExchange !== false && quoteOrEstimate.estimate.requiresQuote === false) {
				liquidityAccount = quoteOrEstimate.estimate.account;
			} else {
				throw(new Error('could not get liquidityAccount'));
			}

			const testCases: {
				builder: () => Promise<InstanceType<typeof KeetaNet['Client']['Builder']>>,
				errorCode: string;
				errorMessageContains?: string;
			}[] = [
				{
					async builder() {
						const builder = client.initBuilder();
						builder.send(liquidityAccount, 999n, testCurrencyUSD);
						return(builder);
					},
					errorCode: 'KeetaAnchorUserError',
					errorMessageContains: 'send'
				},
				{
					async builder() {
						const builder = client.initBuilder();
						builder.send(liquidityAccount, 1000n, testCurrencyUSD);
						builder.receive(liquidityAccount, 2000n, testCurrencyEUR);
						return(builder);
					},
					errorCode: 'KeetaAnchorUserError',
					errorMessageContains: 'receive'
				},
				{
					async builder() {
						const builder = client.initBuilder();
						const randomAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
						builder.send(randomAccount, 1000n, testCurrencyUSD);
						builder.receive(liquidityAccount, 900n, testCurrencyEUR);
						return(builder);
					},
					errorCode: 'KeetaAnchorUserError'
				},
				{
					async builder() {
						const builder = client.initBuilder();
						const randomAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
						builder.send(liquidityAccount, 1000n, testCurrencyUSD);
						builder.receive(randomAccount, 900n, testCurrencyEUR);
						return(builder);
					},
					errorCode: 'KeetaAnchorUserError',
					errorMessageContains: 'liquidity account'
				}
			];

			for (const testCase of testCases) {
				const error = await ExpectKeetaAnchorError(testCase.errorCode, async function() {
					const builder = await testCase.builder();
					const { blocks } = await builder.computeBlocks();
					const block = blocks[0];
					await quoteOrEstimate.createExchange(block);
				});

				if (testCase.errorMessageContains) {
					expect(error.message.toLowerCase()).includes(testCase.errorMessageContains.toLowerCase());
				}
			}
		}

		{
			/**
			 * Check refetching quotes
			 */

			const quotes = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' }, undefined, {
				providerIDs: [ 'TestDoesNotRequireQuote' ]
			});

			const singleEstimate = quotes?.[0];
			if (singleEstimate === undefined) {
				throw(new Error('Could not get quote from TestDoesNotRequireQuote'));
			}

			expect(singleEstimate.estimate.convertedAmount).toBe(1002n);

			serverDoesNotRequireQuoteReturnValue.convertedAmount = 999n;

			const refetchedEstimate = await singleEstimate.refetch();
			expect(refetchedEstimate.estimate.convertedAmount).toBe(999n);

			const singleQuote = await singleEstimate.getQuote();
			expect(singleQuote.quote.convertedAmount).toBe(999n);

			serverDoesNotRequireQuoteReturnValue.convertedAmount = 1002n;
			const refetchedQuote = await singleQuote.refetch();
			expect(refetchedQuote.quote.convertedAmount).toBe(1002n);
		}

		{
			/**
			 * Check that excess value is refunded
			 */

			const tests: {
				quote: { convertedAmount: bigint; cost: { token: TokenAddress; amount: bigint; }; };
				request: Pick<ConversionInput, 'amount' | 'affinity' | 'preferredCostAsset'>;
				send: { sendValue: bigint; costValue: bigint; }
				expectedChange: { sendToken: bigint; costToken?: bigint; };
			}[] = [
				{
					request: { amount: 1000n, affinity: 'from' },
					quote: { cost: { token: testCurrencyUSD, amount: 0n }, convertedAmount: 1002n },
					send: { sendValue: 2000n, costValue: 0n },
					// No expected additional refund as affinity is from
					expectedChange: { sendToken: 2000n }
				},
				{
					request: { amount: 1000n, affinity: 'to' },
					quote: { cost: { token: testCurrencyUSD, amount: 0n }, convertedAmount: 1002n },
					send: { sendValue: 2000n, costValue: 0n },
					expectedChange: { sendToken: 1002n }
				},
				{
					request: { amount: 1000n, affinity: 'to' },
					quote: { cost: { token: testCurrencyUSD, amount: 5n }, convertedAmount: 1002n },
					send: { sendValue: 2000n, costValue: 1000n },
					expectedChange: { sendToken: 1007n }
				},
				{
					request: { amount: 100n, affinity: 'to' },
					quote: { cost: { token: testCurrencyEUR, amount: 5n }, convertedAmount: 105n },
					send: { sendValue: 200n, costValue: 100n },
					expectedChange: { sendToken: 105n, costToken: -95n }
				},
				{
					request: { amount: 100n, affinity: 'to' },
					quote: { cost: { token: testCurrencyBTC, amount: 0n }, convertedAmount: 200n },
					send: { sendValue: 300n, costValue: 0n },
					expectedChange: { sendToken: 200n, costToken: 0n }
				},
				{
					request: { amount: 100n, affinity: 'to' },
					quote: { cost: { token: testCurrencyUSD, amount: 5n }, convertedAmount: 200n },
					send: { sendValue: 300n, costValue: 10n },
					expectedChange: { sendToken: 205n }
				},
				{
					request: { amount: 100n, affinity: 'to', preferredCostAsset: testCurrencyGBP.publicKeyString.get() },
					quote: { cost: { token: testCurrencyGBP, amount: 5n }, convertedAmount: 200n },
					send: { sendValue: 300n, costValue: 10n },
					expectedChange: { sendToken: 200n, costToken: 5n }
				}
			];

			for (const testCase of tests) {
				serverDoesNotRequireQuoteReturnValue.convertedAmount = testCase.quote.convertedAmount;
				serverDoesNotRequireQuoteReturnValue.convertedAmountBound = testCase.quote.convertedAmount;
				serverDoesNotRequireQuoteReturnValue.cost = testCase.quote.cost;

				const quotes = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, ...testCase.request }, undefined, {
					providerIDs: [ 'TestDoesNotRequireQuote' ]
				});

				const singleEstimate = quotes?.[0];
				if (singleEstimate === undefined || singleEstimate.estimate.canPerformExchange === false || singleEstimate.estimate.requiresQuote !== false) {
					throw(new Error('Could not get valid estimate from TestDoesNotRequireQuote'));
				}

				await client.send(singleEstimate.estimate.account, 10000n, testCurrencyEUR);

				const builder = client.initBuilder();
				builder.send(singleEstimate.estimate.account, testCase.send.sendValue, testCurrencyUSD);

				if (testCase.send.costValue > 0n) {
					builder.send(singleEstimate.estimate.account, testCase.send.costValue, testCase.quote.cost.token);
				}

				builder.receive(singleEstimate.estimate.account, 1n, testCurrencyEUR);

				const block = (await builder.computeBlocks()).blocks[0];

				if (!block) {
					throw(new Error('No block computed'));
				}

				const costTokenBalancePre = await client.balance(testCase.quote.cost.token);
				const sendTokenBalancePre = await client.balance(testCurrencyUSD);

				const exchange = await singleEstimate.createExchange(block);

				await waitForExchangeToComplete(serverDoesNotRequireQuote, exchange);

				const costTokenBalancePost = await client.balance(testCase.quote.cost.token);
				const sendTokenBalancePost = await client.balance(testCurrencyUSD);

				let expectedCostTokenChange = testCase.expectedChange.costToken;
				if (expectedCostTokenChange === undefined) {
					if (!testCase.quote.cost.token.comparePublicKey(testCurrencyUSD)) {
						throw(new Error('expectedChange.costToken is undefined but cost token is not send token'));
					}
					expectedCostTokenChange = testCase.expectedChange.sendToken;
				}
				expect(costTokenBalancePre - costTokenBalancePost).toBe(expectedCostTokenChange);
				expect(sendTokenBalancePre - sendTokenBalancePost).toBe(testCase.expectedChange.sendToken);
			}
		}

		{
			/** Exchanges can be completed using funds from storage accounts */
			const { account: storageAccount } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.STORAGE);

			await client.setInfo({
				name: '',
				description: 'Storage account with permissions from user account',
				metadata: '',
				defaultPermission: new KeetaNet.lib.Permissions(['STORAGE_CAN_HOLD', 'STORAGE_DEPOSIT'])
			}, { account: storageAccount });

			const request = { from: testCurrencyUSD, to: testCurrencyEUR, amount: 1000n, affinity: 'from' } as const;
			const quote = { cost: { token: testCurrencyUSD, amount: 0n }, convertedAmount: 1001n }

			serverDoesNotRequireQuoteReturnValue.convertedAmount = quote.convertedAmount;
			serverDoesNotRequireQuoteReturnValue.convertedAmountBound = quote.convertedAmount;
			serverDoesNotRequireQuoteReturnValue.cost = quote.cost;

			await client.send(storageAccount, 1000n, testCurrencyUSD);
			await client.send(storageAccount, 10n, client.baseToken);

			const estimates = await fxClient.getEstimates(
				request,
				{ account: storageAccount },
				{ providerIDs: ['TestDoesNotRequireDoesNotIssueQuote'] }
			);

			const singleEstimate = estimates?.[0];
			if (singleEstimate === undefined) {
				throw(new Error('Could not get estimate from TestDoesNotRequireDoesNotIssueQuote'));
			}
			if (singleEstimate.estimate.canPerformExchange === false || singleEstimate.estimate.requiresQuote !== false) {
				throw(new Error('Estimate should not require quote and should be able to perform exchange'));
			}

			await client.send(singleEstimate.estimate.account, 10000n, testCurrencyEUR);

			const userFromTokenBalancePre = await client.balance(request.from);
			const userToTokenBalancePre = await client.balance(request.to);
			const storageFromTokenBalancePre = await client.balance(request.from, { account: storageAccount });
			const storageToTokenBalancePre = await client.balance(request.to, { account: storageAccount });

			const exchange = await singleEstimate.createExchange(undefined, acceptShownTerms(singleEstimate));
			const completedStatus = await waitForExchangeToComplete(serverDoesNotRequireQuote, exchange);
			expect(completedStatus.status).toBe('completed');

			const userFromTokenBalancePost = await client.balance(request.from);
			const userToTokenBalancePost = await client.balance(request.to);
			const storageFromTokenBalancePost = await client.balance(request.from, { account: storageAccount });
			const storageToTokenBalancePost = await client.balance(request.to, { account: storageAccount });

			expect(storageFromTokenBalancePre - storageFromTokenBalancePost).toBe(request.amount);
			expect(storageToTokenBalancePost - storageToTokenBalancePre).toBe(quote.convertedAmount);

			expect(userFromTokenBalancePre).toBe(userFromTokenBalancePost);
			expect(userToTokenBalancePre).toBe(userToTokenBalancePost);
		}
	}
}, 10_000);

test('FX Server Pricing test', async function() {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyGBP } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken() || !testCurrencyGBP.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const currencyMap = {
		USD: testCurrencyUSD,
		EUR: testCurrencyEUR,
		GBP: testCurrencyGBP
	} satisfies {
		[Code in ISOCurrencyCode]?: TokenAddress;
	}

	interface ServerPriceConfig {
		prices: { from: keyof typeof currencyMap; to: keyof typeof currencyMap; ratePerThousand: bigint; }[];
	}

	const prices: ServerPriceConfig[] = [
		{
			prices: [
				{ from: 'USD', to: 'EUR', ratePerThousand: 1002n },
				{ from: 'EUR', to: 'USD', ratePerThousand: 998n },
				{ from: 'USD', to: 'GBP', ratePerThousand: 750n },
				{ from: 'GBP', to: 'EUR', ratePerThousand: 1250n },
				{ from: 'GBP', to: 'USD', ratePerThousand: 1300n }
			]
		},
		{
			prices: [
				{ from: 'USD', to: 'EUR', ratePerThousand: 1003n },
				{ from: 'USD', to: 'GBP', ratePerThousand: 900n },
				{ from: 'GBP', to: 'USD', ratePerThousand: 1333n }
			]
		},
		{
			prices: [
				{ from: 'GBP', to: 'USD', ratePerThousand: 1200n }
			]
		}
	];

	await using serverCreateResponse = await (async () => {
		const innerServers: KeetaNetFXAnchorEstimateHTTPServer[] = [];

		for (const priceConfig of prices) {
			const signerLiquidityAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

			const server = new KeetaNetFXAnchorEstimateHTTPServer({
				logger: logger,
				fx: {
					from: priceConfig.prices.map(function(entry) {
						return({
							currencyCodes: [currencyMap[entry.from].publicKeyString.get()],
							to: [currencyMap[entry.to].publicKeyString.get()]
						});
					}),
					performExchanges: false,
					estimateRateAndFee: async function(request) {
						const priceEntry = priceConfig.prices.find(function(entry) {
							return(currencyMap[entry.from].comparePublicKey(request.from) && currencyMap[entry.to].comparePublicKey(request.to));
						});

						if (!priceEntry) {
							throw(new Error(`No price found for conversion from ${request.from} to ${request.to}`));
						}

						let convertedAmount;
						if (request.affinity === 'from') {
							convertedAmount = BigInt(request.amount) * priceEntry.ratePerThousand / 1000n;
						} else {
							convertedAmount = BigInt(request.amount) * 1000n / priceEntry.ratePerThousand;
						}

						return({
							convertedAmount: convertedAmount,
							account: signerLiquidityAccount,
							cost: { amount: 0n, token: testCurrencyUSD }
						})
					}
				}
			});

			innerServers.push(server);

			await server.start();
		}

		return({
			servers: innerServers,
			[Symbol.asyncDispose]: async function() {
				for (const server of innerServers) {
					await server.stop();
				}
			}
		})
	})();

	const servers = serverCreateResponse.servers;

	await client.setInfo({
		name: 'TEST', description: '',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: Object.fromEntries(Object.entries(currencyMap).map(function([ key, value ]) {
				return([ key, value.publicKeyString.get() ]);
			})),
			services: {
				// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
				fx: Object.fromEntries(await Promise.all(servers.map(async function(server, index) {
					return([ `TestServer${index}`, await server.serviceMetadata() ]);
				})))
			}
		} satisfies ServiceMetadataExternalizable)
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger
	});

	{
		// Basic test
		const retval = await fxClient.getPrices({
			assets: [ testCurrencyUSD, 'GBP' ],
			priceIn: testCurrencyEUR,
			conversionValue: 10000n,
			conversionAffinity: 'from'
		});

		expect(retval.size).toBe(2);

		const gbpResult = retval.get('GBP');
		if (!gbpResult) {
			throw(new Error('No result for GBP'));
		}
		expect(gbpResult.averageConvertedAmount).toBe(12500n);
		expect(gbpResult.providerMarketPrices.length + gbpResult.providerEstimates.length).toBe(1);

		const usdResult = retval.get(testCurrencyUSD);
		if (!usdResult) {
			throw(new Error('No result for USD'));
		}
		expect(usdResult.averageConvertedAmount).toBe(10025n);
		expect(usdResult.providerMarketPrices.length + usdResult.providerEstimates.length).toBe(2);
	}

	{
		// Deeper test validation
		const tests: {
			arguments: GetPricesArgs<keyof typeof currencyMap | TokenAddress>;
			expected: {
				asset: keyof typeof currencyMap | TokenAddress;
				average: bigint;
				providerCount: number;
			}[]
		}[] = [
			{
				arguments: {
					assets: [ testCurrencyUSD, 'GBP' ],
					priceIn: testCurrencyEUR,
					conversionValue: 10000n,
					conversionAffinity: 'from'
				},
				expected: [
					{ asset: 'GBP', average: 12500n, providerCount: 1 },
					{ asset: testCurrencyUSD, average: 10025n, providerCount: 2 }
				]
			},
			{
				arguments: {
					assets: [ 'USD' ],
					priceIn: 'EUR',
					conversionValue: 10000n,
					conversionAffinity: 'to'
				},
				expected: [
					// Rounded up: affinity "to" is the amount that has to be sent
					{ asset: 'USD', average: 9976n, providerCount: 2 }
				]
			},
			{
				arguments: {
					assets: [ 'EUR', 'GBP' ],
					priceIn: 'USD',
					conversionValue: (asset) => {
						if (asset === 'EUR') {
							return(10000n);
						} else if (asset === 'GBP') {
							return(20000n);
						} else {
							throw(new Error(`Unexpected asset ${toJSONSerializable(asset)}`));
						}
					},
					conversionAffinity: 'from'
				},
				expected: [
					{ asset: 'EUR', average: 9980n, providerCount: 1 },
					{ asset: 'GBP', average: 25553n, providerCount: 3 }
				]
			}
		];

		for (const testCase of tests) {
			const retval = await fxClient.getPrices(testCase.arguments);

			expect(retval.size).toBe(testCase.expected.length);
			for (const expectedEntry of testCase.expected) {
				const result = retval.get(expectedEntry.asset);
				if (!result) {
					throw(new Error(`No result for ${toJSONSerializable(expectedEntry.asset)}`));
				}
				expect(result.averageConvertedAmount).toBe(expectedEntry.average);
				expect(result.providerMarketPrices.length + result.providerEstimates.length).toBe(expectedEntry.providerCount);
			}
		}
	}

	{
		const usdString = testCurrencyUSD.publicKeyString.get();
		const eurString = testCurrencyEUR.publicKeyString.get();
		const gbpString = testCurrencyGBP.publicKeyString.get();

		const marketPrices = await fxClient.getMarketPrices('TestServer0', {
			quoteAssets: [usdString, gbpString],
			base: eurString
		});
		expect(marketPrices).toEqual({
			base: eurString,
			quoteAssets: {
				[usdString]: {
					valueRatio: {
						quote: '1000000',
						base: '1002000'
					}
				},
				[gbpString]: {
					valueRatio: {
						quote: '1000000',
						base: '1250000'
					}
				}
			}
		});
	}
});

test('getPrices omits or throws invalid market price ratios based on onInvalidRatio', async function() {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	await using server = new KeetaNetFXAnchorEstimateHTTPServer({
		logger: logger,
		fx: {
			from: [{
				currencyCodes: [testCurrencyUSD.publicKeyString.get()],
				to: [testCurrencyEUR.publicKeyString.get()]
			}],
			performExchanges: false,
			estimateRateAndFee: async function() {
				return({
					convertedAmount: 100n,
					cost: { amount: 0n, token: testCurrencyUSD }
				});
			},
			getMarketPrices: {
				get: async function(request) {
					return({
						base: request.base,
						quoteAssets: Object.fromEntries(request.quoteAssets.map(function(quoteAsset) {
							return([quoteAsset, {
								valueRatio: {
									quote: '0',
									base: '100'
								}
							}]);
						}))
					});
				}
			}
		}
	});

	await server.start();

	await client.setInfo({
		name: 'TEST',
		description: '',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: {
					InvalidRatio: await server.serviceMetadata()
				}
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger
	});

	const omitted = await fxClient.getPrices({
		assets: [testCurrencyUSD],
		priceIn: testCurrencyEUR,
		conversionValue: 100n,
		onInvalidRatio: 'omit'
	});
	expect(omitted.get(testCurrencyUSD)).toBeNull();

	await expect(fxClient.getPrices({
		assets: [testCurrencyUSD],
		priceIn: testCurrencyEUR,
		conversionValue: 100n,
		onInvalidRatio: 'throw'
	})).rejects.toThrow(/Invalid market price ratio/);
});

test.each([
	{ label: 'by default', getPricesBatching: undefined, expectBatched: true },
	{ label: 'when getPricesBatching is true', getPricesBatching: true, expectBatched: true },
	{ label: 'when getPricesBatching is false', getPricesBatching: false, expectBatched: false }
] as const)('getPrices batches concurrent same-base calls $label', async function({ getPricesBatching, expectBatched }) {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyGBP } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken() || !testCurrencyGBP.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const usdString = testCurrencyUSD.publicKeyString.get();
	const eurString = testCurrencyEUR.publicKeyString.get();
	const gbpString = testCurrencyGBP.publicKeyString.get();

	const marketPriceRequests: { quoteAssets: string[]; base: string; }[] = [];

	await using server = new KeetaNetFXAnchorEstimateHTTPServer({
		logger: logger,
		fx: {
			from: [{
				currencyCodes: [usdString, gbpString],
				to: [eurString]
			}],
			performExchanges: false,
			estimateRateAndFee: async function() {
				return({
					convertedAmount: 100n,
					cost: { amount: 0n, token: testCurrencyUSD }
				});
			},
			getMarketPrices: {
				get: async function(request) {
					marketPriceRequests.push({
						quoteAssets: [...request.quoteAssets].sort(),
						base: request.base
					});
					return({
						base: request.base,
						quoteAssets: Object.fromEntries(request.quoteAssets.map(function(quoteAsset) {
							const ratio = quoteAsset === usdString
								? { quote: '1000', base: '1002' }
								: { quote: '1000', base: '1250' };
							return([quoteAsset, { valueRatio: ratio }]);
						}))
					});
				}
			}
		}
	});

	await server.start();

	await client.setInfo({
		name: 'TEST',
		description: '',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: usdString,
				EUR: eurString,
				GBP: gbpString
			},
			services: {
				fx: {
					BatchPrices: await server.serviceMetadata()
				}
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger,
		...(getPricesBatching === undefined ? {} : { getPricesBatching })
	});

	const [usdPrices, gbpPrices] = await Promise.all([
		fxClient.getPrices({
			assets: [testCurrencyUSD],
			priceIn: testCurrencyEUR,
			conversionValue: 10000n
		}),
		fxClient.getPrices({
			assets: [testCurrencyGBP],
			priceIn: testCurrencyEUR,
			conversionValue: 10000n
		})
	]);

	if (expectBatched) {
		expect(marketPriceRequests).toEqual([{
			quoteAssets: [gbpString, usdString].sort(),
			base: eurString
		}]);
	} else {
		expect(marketPriceRequests).toHaveLength(2);
		expect(marketPriceRequests).toEqual(expect.arrayContaining([
			{ quoteAssets: [usdString], base: eurString },
			{ quoteAssets: [gbpString], base: eurString }
		]));
	}

	expect(usdPrices.get(testCurrencyUSD)?.averageConvertedAmount).toBe(10020n);
	expect(gbpPrices.get(testCurrencyGBP)?.averageConvertedAmount).toBe(12500n);
});

test('FX Server Queue extensions', async function() {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const initialAccountTokenBalance = 500000n;
	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const allTokenRecipients = [];
	allTokenRecipients.push(client.account);

	const serverDoesNotRequireQuoteReturnValue = {
		convertedAmount: 1002n,
		convertedAmountBound: 850n,
		cost: {
			amount: 0n,
			token: testCurrencyUSD
		}
	};
	const signerLiquidityAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	allTokenRecipients.push(signerLiquidityAccount);

	const successHandledBlockhashes: { [blockhash: string]: number; } = {};
	const failureHandledBlockhashes: { [blockhash: string]: number; } = {};

	type StageResult = { blockhash: string; blocks: string[] };
	type QueueEntryLike<Request> = KeetaAnchorQueueEntry<Request, unknown>;

	await using server = new KeetaNetFXAnchorHTTPServer({
		logger: logger,
		accounts: new KeetaNet.lib.Account.Set([ signerLiquidityAccount ]),
		signer: signerLiquidityAccount,
		client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
		quoteSigner: signerLiquidityAccount,
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		},
		fx: {
			from: [{
				currencyCodes: [testCurrencyUSD.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()],
				to: [testCurrencyEUR.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()]
			}],
			getConversionRateAndFee: async function() {
				return({
					account: signerLiquidityAccount,
					...serverDoesNotRequireQuoteReturnValue
				});
			}
		},
		queueRunnerExtensions: {
			success: async function(entry: QueueEntryLike<StageResult>) {
				const cur = successHandledBlockhashes[entry.request.blockhash.toString()] ?? 0
				successHandledBlockhashes[entry.request.blockhash.toString()] = cur + 1;
				return({
					status: 'completed',
					output: entry.request
				});
			},
			failure: async function(entry) {
				const cur = failureHandledBlockhashes[entry.request.block.hash.toString()] ?? 0
				failureHandledBlockhashes[entry.request.block.hash.toString()] = cur + 1;
				return({
					status: 'completed',
					output: null
				});
			}
		}
	});

	for (const recipient of allTokenRecipients) {
		await giveTokens(recipient, 10000n);
	}

	for (const token of [testCurrencyUSD, testCurrencyEUR]) {
		await client.setInfo({ name: '', description: '', metadata: '', defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], []) }, { account: token });
		await client.modTokenSupplyAndBalance(initialAccountTokenBalance, token);

		for (const recipient of allTokenRecipients) {
			await client.send(recipient, 2000n, token);
		}
	}

	await server.start();

	await client.setInfo({
		name: 'TEST', description: 'FX Anchor Test Root',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: {
					Provider: await server.serviceMetadata()
				}
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger
	});

	const quotes = await fxClient.getQuotes({ from: 'USD', to: 'EUR', amount: 1000n, affinity: 'from' });
	if (!quotes || quotes.length === 0) {
		throw(new Error('No FX quotes returned while testing queue extensions'));
	}

	const successfulQuote = quotes[0];
	if (!successfulQuote) {
		throw(new Error('FX quote unexpectedly undefined after length check'));
	}
	const successExchange = await successfulQuote.createExchange(undefined, acceptShownTerms(successfulQuote));
	const successExchangeStatus = await waitForExchangeToComplete(server, successExchange);

	expect(successHandledBlockhashes[successExchangeStatus.blockhash]).toBe(1);

	const userBalanceUSD = await client.balance(testCurrencyUSD);
	const userFailureSwapAmount = userBalanceUSD + 1n;
	const failureQuotes = await fxClient.getQuotes({ from: 'USD', to: 'EUR', amount: userFailureSwapAmount, affinity: 'from' });
	if (!failureQuotes || failureQuotes.length === 0) {
		throw(new Error('No FX quotes returned for failure scenario'));
	}
	const failingQuote = failureQuotes[0];
	if (!failingQuote) {
		throw(new Error('FX quote unexpectedly undefined in failure scenario'));
	}

	const failureSwapBuilder = client.initBuilder();
	failureSwapBuilder.receive(failingQuote.quote.account, failingQuote.quote.convertedAmount, failingQuote.quote.request.to);
	failureSwapBuilder.send(failingQuote.quote.account, userFailureSwapAmount, failingQuote.quote.request.from);
	if (failingQuote.quote.cost.amount > 0n) {
		failureSwapBuilder.send(failingQuote.quote.account, failingQuote.quote.cost.amount, failingQuote.quote.cost.token);
	}
	const failureSwapBlocks = await failureSwapBuilder.computeBlocks();
	const failureBlock = failureSwapBlocks.blocks[0];
	if (!failureBlock) {
		throw(new Error('No computed block for failure scenario'));
	}

	const failingExchange = await failingQuote.createExchange(failureBlock);

	let failureError: unknown;
	try {
		await waitForExchangeToComplete(server, failingExchange);
	} catch (error) {
		failureError = error;
	}

	if (!(failureError instanceof Error)) {
		throw(new Error('Expected failure exchange to throw an error'));
	}
	expect(failureError.message.includes('Exchange failed')).toBe(true);

	expect(failureHandledBlockhashes[failureBlock.hash.toString()]).toBe(1);
});

test('FX Server Converted Amount Bound Validation', async function() {
	const userAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(userAccount);
	const client = nodeAndClient.userClient;
	const giveTokens = nodeAndClient.give.bind(nodeAndClient);

	const { account: testCurrencyUSD } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: testCurrencyEUR } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

	if (!testCurrencyUSD.isToken() || !testCurrencyEUR.isToken()) {
		throw(new Error('Test currencies not tokens'));
	}

	const serverReturnValue = {
		convertedAmount: 1000n,
		convertedAmountBound: 1000n,
		cost: {
			amount: 5n,
			token: testCurrencyUSD
		}
	};

	async function makeServerConfig(
		config: Pick<KeetaAnchorFXServerConfig, 'quoteConfiguration'>
	): Promise<KeetaAnchorFXServerConfig> {
		const liquidityAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
		await giveTokens(liquidityAccount, 10000n);

		return({
			logger: logger,
			accounts: new KeetaNet.lib.Account.Set([liquidityAccount]),
			signer: liquidityAccount,
			client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
			quoteSigner: liquidityAccount,
			...config,
			fx: {
				from: [{
					currencyCodes: [testCurrencyUSD.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()],
					to: [testCurrencyEUR.assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN).publicKeyString.get()]
				}],
				getConversionRateAndFee: async function() {
					return({
						account: liquidityAccount,
						...serverReturnValue
					});
				}
			}
		});
	}

	await using server = new KeetaNetFXAnchorHTTPServer(await makeServerConfig({
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	}));

	await server.start();

	await client.setInfo({
		name: 'TEST', description: '',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: {
					BoundTest: await server.serviceMetadata()
				}
			}
		})
	});

	const fxClient = new KeetaNetAnchor.FX.Client(client, {
		root: userAccount,
		signer: userAccount,
		account: userAccount,
		logger: logger
	});

	const testCases: { convertedAmount: bigint; convertedAmountBound: bigint; affinity: 'to' | 'from'; shouldSucceed: boolean; }[] = [
		{ convertedAmount: 1000n, convertedAmountBound: 1000n, affinity: 'to', shouldSucceed: true },
		{ convertedAmount: 1100n, convertedAmountBound: 1000n, affinity: 'to', shouldSucceed: false },
		{ convertedAmount: 950n, convertedAmountBound: 950n, affinity: 'from', shouldSucceed: true },
		{ convertedAmount: 900n, convertedAmountBound: 950n, affinity: 'from', shouldSucceed: false },
		{ convertedAmount: 900n, convertedAmountBound: 1000n, affinity: 'to', shouldSucceed: true },
		{ convertedAmount: 1000n, convertedAmountBound: 950n, affinity: 'from', shouldSucceed: true }
	];

	for (const testCase of testCases) {
		serverReturnValue.convertedAmount = testCase.convertedAmount;
		serverReturnValue.convertedAmountBound = testCase.convertedAmountBound;

		const estimates = await fxClient.getEstimates({ from: testCurrencyUSD, to: testCurrencyEUR, amount: 900n, affinity: testCase.affinity });
		if (testCase.shouldSucceed) {
			expect(estimates).toBeTruthy();
			expect(estimates?.[0]?.estimate.canPerformExchange !== false && estimates?.[0]?.estimate.requiresQuote).toBe(false);
		} else {
			// Server should reject this due to bound violation, so either no estimates or requiresQuote: true
			expect(estimates === null || estimates.length === 0).toBe(true);
		}
	}
});

type ConversionMismatch = 'from' | 'to' | 'amount' | 'affinity' | 'preferredCostAsset';

function sentBlockOf(postData: JSONSerializable | undefined): string | undefined {
	if (typeof postData !== 'object' || postData === null || !('request' in postData)) {
		return(undefined);
	}

	const request = postData.request;
	if (typeof request !== 'object' || request === null || !('block' in request) || typeof request.block !== 'string') {
		return(undefined);
	}

	return(request.block);
}

/**
 * Runs `body` against an FX server that can price a different conversion
 * than the client asked for. The server signs what it prices, so the
 * conversion is the only field that differs from an honest answer.
 */
async function withConversionBindingServer(body: (context: {
	fxClient: KeetaFXAnchorClient;
	request: ConversionInput;
	setMismatch: (mismatch: ConversionMismatch | null) => void;
	setCost: (cost: { amount: bigint; token: KeetaNetToken; }) => void;
	setEstimateBoundOffset: (offset: bigint | null) => void;
	sentSends: () => { token: string; amount: bigint; }[];
	testCurrencyUSD: KeetaNetToken;
	testCurrencyGBP: KeetaNetToken;
	baseToken: KeetaNetToken;
}) => Promise<void>) {
	const account = KeetaNet.lib.Account.fromSeed(seed, 0);
	const quoteSigner = KeetaNet.lib.Account.fromSeed(seed, 2);
	const liquidityProvider = KeetaNet.lib.Account.fromSeed(seed, 3);

	await using nodeAndClient = await createNodeAndClient(account);
	const client = nodeAndClient.userClient;
	const baseToken = client.baseToken;

	async function generateToken(): Promise<KeetaNetToken> {
		const { account: token } = await client.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
		if (!token.isToken()) {
			throw(new Error('Generated identifier is not a token'));
		}

		return(token);
	}

	const testCurrencyUSD = await generateToken();
	const testCurrencyEUR = await generateToken();
	const testCurrencyGBP = await generateToken();

	let mismatch: ConversionMismatch | null = null;
	let cost = { amount: 0n, token: baseToken };
	let estimateBoundOffset: bigint | null = null;
	const sentBlocks: InstanceType<typeof KeetaNet.lib.Block>[] = [];

	function alterRequest(request: ConversionInputCanonicalJSON, field: ConversionMismatch): ConversionInputCanonicalJSON {
		const altered: ConversionInputCanonicalJSON = { ...request };
		switch (field) {
			case 'from':
				altered.from = baseToken.publicKeyString.get();
				break;
			case 'to':
				altered.to = testCurrencyGBP.publicKeyString.get();
				break;
			case 'amount':
				altered.amount = toJSONSerializable(BigInt(request.amount) * 1000n);
				break;
			case 'affinity':
				altered.affinity = request.affinity === 'from' ? 'to' : 'from';
				break;
			case 'preferredCostAsset':
				altered.preferredCostAsset = baseToken.publicKeyString.get();
				break;
		}

		return(altered);
	}

	function alterConversion(postData: JSONSerializable | undefined, field: ConversionMismatch): { [key: string]: JSONSerializable } {
		if (typeof postData !== 'object' || postData === null || Array.isArray(postData)) {
			throw(new Error('Expected a JSON object request'));
		}

		const altered: { [key: string]: JSONSerializable } = { ...postData };
		altered['request'] = alterRequest(assertConversionInputCanonicalJSON(postData['request']), field);
		return(altered);
	}


	await using server = new (class extends KeetaNetFXAnchorHTTPServer {
		protected async initRoutes(config: KeetaAnchorFXServerConfig): Promise<Routes> {
			const routes = await super.initRoutes(config);
			const getQuote = routes['POST /api/getQuote'];
			const getEstimate = routes['POST /api/getEstimate'];
			const createExchange = routes['POST /api/createExchange'];
			if (typeof getQuote !== 'function' || typeof getEstimate !== 'function' || typeof createExchange !== 'function') {
				throw(new TypeError('FX server routes are missing'));
			}

			routes['POST /api/getQuote'] = async function(urlParams, postData, headers, url, context) {
				return(await getQuote(urlParams, mismatch === null ? postData : alterConversion(postData, mismatch), headers, url, context));
			};

			routes['POST /api/getEstimate'] = async function(urlParams, postData, headers, url, context) {
				const response = await getEstimate(urlParams, mismatch === null ? postData : alterConversion(postData, mismatch), headers, url, context);
				if (estimateBoundOffset === null) {
					return(response);
				}

				const estimateResponse: unknown = JSON.parse(response.output.toString());
				if (!isKeetaFXAnchorEstimateResponse(estimateResponse) || !estimateResponse.ok) {
					throw(new Error('Unexpected estimate response'));
				}

				const convertedAmountBound = toJSONSerializable(BigInt(estimateResponse.estimate.convertedAmount) + estimateBoundOffset);
				return({ ...response, output: JSON.stringify({ ...estimateResponse, estimate: { ...estimateResponse.estimate, convertedAmountBound }}) });
			};

			routes['POST /api/createExchange'] = async function(urlParams, postData, headers, url, context) {
				const sentBlock = sentBlockOf(postData);
				if (sentBlock !== undefined) {
					sentBlocks.push(new KeetaNet.lib.Block(sentBlock));
				}

				return(await createExchange(urlParams, postData, headers, url, context));
			};

			return(routes);
		}
	})({
		logger: logger,
		accounts: new KeetaNet.lib.Account.Set([ liquidityProvider ]),
		signer: liquidityProvider,
		quoteSigner: quoteSigner,
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		},
		client: { client: client.client, network: client.config.network, networkAlias: client.config.networkAlias },
		storage: {
			queue: new KeetaAnchorQueueStorageDriverMemory({ logger: logger, id: 'queue' }),
			autoRun: false
		},
		fx: {
			from: [{
				currencyCodes: [testCurrencyUSD.publicKeyString.get()],
				to: [testCurrencyEUR.publicKeyString.get()]
			}],
			acceptedCostAssets: [baseToken.publicKeyString.get()],
			getConversionRateAndFee: async function(request) {
				const convertedAmount = BigInt(request.amount) * 92n / 100n;
				return({
					account: liquidityProvider,
					convertedAmount: convertedAmount,
					convertedAmountBound: convertedAmount,
					cost: cost
				});
			}
		}
	});

	await server.start();

	await client.setInfo({
		description: 'FX Anchor Test - Conversion Binding',
		name: 'TEST',
		metadata: KeetaAnchorResolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {
				USD: testCurrencyUSD.publicKeyString.get(),
				EUR: testCurrencyEUR.publicKeyString.get()
			},
			services: {
				fx: { Test: await server.serviceMetadata() }
			}
		})
	});

	await body({
		fxClient: new KeetaNetAnchor.FX.Client(client, { root: account, logger: logger }),
		request: { from: 'USD', to: 'EUR', amount: 1000n, affinity: 'from' },
		setMismatch: function(next) {
			mismatch = next;
		},
		setCost: function(next) {
			cost = next;
		},
		setEstimateBoundOffset: function(next) {
			estimateBoundOffset = next;
		},
		sentSends: function() {
			return(sentBlocks.flatMap(function(block) {
				return(block.operations.flatMap(function(operation) {
					if (operation.type !== KeetaNet.lib.Block.OperationType.SEND) {
						return([]);
					}

					return([{ token: operation.token.publicKeyString.get(), amount: operation.amount }]);
				}));
			}));
		},
		testCurrencyUSD,
		testCurrencyGBP,
		baseToken
	});
}

async function getOnlyProvider(fxClient: KeetaFXAnchorClient, request: ConversionInput) {
	const providers = await fxClient.getBaseProvidersForConversion(request);
	const provider = providers?.[0];
	if (provider === undefined) {
		throw(new Error('No FX provider found'));
	}

	return(provider);
}

test('FX Client refuses a quote or estimate for a different conversion than requested', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setMismatch, sentSends }) {
		const provider = await getOnlyProvider(fxClient, request);
		const mismatches: ConversionMismatch[] = ['from', 'to', 'amount', 'affinity', 'preferredCostAsset'];
		for (const mismatch of mismatches) {
			setMismatch(mismatch);
			const expectedError = `answered for a different conversion than requested (${mismatch})`;
			await expect(provider.getQuote()).rejects.toThrow(expectedError);
			await expect(provider.getEstimate()).rejects.toThrow(expectedError);
		}

		setMismatch('amount');
		expect(await fxClient.getQuotesOrEstimates(request)).toBeNull();
		expect(sentSends()).toEqual([]);
	});
}, 60_000);

test('FX Client createExchange refuses a quote or estimate for a different conversion', async function() {
	await withConversionBindingServer(async function({ fxClient, request, sentSends }) {
		const provider = await getOnlyProvider(fxClient, request);
		const quote = await provider.getQuote();
		const estimate = await provider.getEstimate();
		const expectedError = 'answered for a different conversion than requested (amount)';

		await expect(provider.createExchange({ quote: { ...quote, request: { ...quote.request, amount: 1_000_000n }}})).rejects.toThrow(expectedError);
		await expect(provider.createExchange({ estimate: { ...estimate, request: { ...estimate.request, amount: 1_000_000n }}})).rejects.toThrow(expectedError);
		expect(sentSends()).toEqual([]);
	});
}, 60_000);

test('FX Client builds the exchange block from the requested conversion', async function() {
	await withConversionBindingServer(async function({ fxClient, request, sentSends, testCurrencyUSD, baseToken }) {
		const expectedSend = { token: testCurrencyUSD.publicKeyString.get(), amount: 1000n };

		const quoteProvider = await getOnlyProvider(fxClient, { ...request, preferredCostAsset: baseToken.publicKeyString.get() });
		const quote = await quoteProvider.getQuote();
		expect(quote.request.preferredCostAsset).toBe(baseToken.publicKeyString.get());
		await quoteProvider.createExchange({ quote }, undefined, { limits: { minReceive: quote.convertedAmount }});
		expect(sentSends()).toEqual([expectedSend]);

		const estimateProvider = await getOnlyProvider(fxClient, request);
		const estimate = await estimateProvider.getEstimate();
		await estimateProvider.createExchange({ estimate }, undefined, { limits: { minReceive: estimate.convertedAmountBound ?? estimate.convertedAmount }});
		expect(sentSends()).toEqual([expectedSend, expectedSend]);
	});
}, 60_000);

test('FX Client refuses a fee in a token outside the conversion', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setCost, testCurrencyGBP, baseToken }) {
		const provider = await getOnlyProvider(fxClient, request);
		setCost({ amount: 250_000n, token: testCurrencyGBP });

		const quoteError: unknown = await provider.getQuote().catch(function(error: unknown) { return(error); });
		const estimateError: unknown = await provider.getEstimate().catch(function(error: unknown) { return(error); });
		expect(FXErrors.ResponseMismatch.isInstance(quoteError)).toBe(true);
		expect(FXErrors.ResponseMismatch.isInstance(estimateError)).toBe(true);

		setCost({ amount: 5n, token: baseToken });
		await expect(provider.getQuote()).resolves.toBeDefined();
	});
}, 60_000);

test('FX Client refuses an estimate bound on the wrong side of its converted amount', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setEstimateBoundOffset }) {
		const fromProvider = await getOnlyProvider(fxClient, request);
		const toProvider = await getOnlyProvider(fxClient, { ...request, affinity: 'to' });

		setEstimateBoundOffset(1n);
		const fromError: unknown = await fromProvider.getEstimate().catch(function(error: unknown) { return(error); });
		expect(FXErrors.ResponseMismatch.isInstance(fromError)).toBe(true);
		await expect(toProvider.getEstimate()).resolves.toBeDefined();

		setEstimateBoundOffset(-1n);
		const toError: unknown = await toProvider.getEstimate().catch(function(error: unknown) { return(error); });
		expect(FXErrors.ResponseMismatch.isInstance(toError)).toBe(true);
		await expect(fromProvider.getEstimate()).resolves.toBeDefined();
	});
}, 60_000);

test('FX Client createExchange enforces the caller limits before it signs', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setCost, sentSends, testCurrencyUSD, baseToken }) {
		setCost({ amount: 5n, token: baseToken });
		const provider = await getOnlyProvider(fxClient, request);
		const quote = await provider.getQuote();
		const estimate = await provider.getEstimate();
		const withinLimits = { maxSend: 1000n, minReceive: 920n, maxCost: { token: baseToken, amount: 5n }};

		const overLimits = [
			{ ...withinLimits, maxSend: 999n },
			{ ...withinLimits, minReceive: 921n },
			{ ...withinLimits, maxCost: { token: baseToken, amount: 4n }},
			{ ...withinLimits, maxCost: { token: testCurrencyUSD, amount: 5n }}
		];
		for (const limits of overLimits) {
			for (const input of [{ quote }, { estimate }]) {
				const error: unknown = await provider.createExchange(input, undefined, { limits }).catch(function(caught: unknown) { return(caught); });
				expect(FXErrors.ExchangeLimitExceeded.isInstance(error)).toBe(true);
			}
		}
		expect(sentSends()).toEqual([]);

		await provider.createExchange({ quote }, undefined, { limits: withinLimits });
		const sends = sentSends();
		expect(sends).toHaveLength(2);
		expect(sends).toEqual(expect.arrayContaining([
			{ token: baseToken.publicKeyString.get(), amount: 5n },
			{ token: testCurrencyUSD.publicKeyString.get(), amount: 1000n }
		]));
	});
}, 60_000);

test('FX Client refuses impossible amounts from the anchor', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setCost, sentSends, testCurrencyUSD }) {
		const provider = await getOnlyProvider(fxClient, request);
		async function expectMismatch(result: Promise<unknown>) {
			const error: unknown = await result.catch(function(caught: unknown) { return(caught); });
			expect(FXErrors.ResponseMismatch.isInstance(error)).toBe(true);
		}

		setCost({ amount: 0n, token: testCurrencyUSD });
		const quote = await provider.getQuote();
		const estimate = await provider.getEstimate();
		await expectMismatch(provider.createExchange({ quote: { ...quote, convertedAmount: 0n }}));
		await expectMismatch(provider.createExchange({ quote: { ...quote, cost: { ...quote.cost, amount: -5n }}}));
		await expectMismatch(provider.createExchange({ estimate: { ...estimate, convertedAmount: -1n, convertedAmountBound: -1n }}));
		await expectMismatch(provider.createExchange({ estimate: { ...estimate, expectedCost: { ...estimate.expectedCost, min: 2n, max: 1n }}}));
		expect(sentSends()).toEqual([]);
	});
}, 60_000);

test('FX Client applies its default limits when it signs, without dropping quotes', async function() {
	await withConversionBindingServer(async function({ fxClient, request, setCost, setEstimateBoundOffset, sentSends, testCurrencyUSD, baseToken }) {
		async function expectLimitExceeded(exchange: Promise<unknown>) {
			const error: unknown = await exchange.catch(function(caught: unknown) { return(caught); });
			expect(FXErrors.ExchangeLimitExceeded.isInstance(error)).toBe(true);
		}

		const provider = await getOnlyProvider(fxClient, request);
		const toProvider = await getOnlyProvider(fxClient, { ...request, affinity: 'to' });

		/* A fee over 1% of the amount sent is still listed, but is refused even with a maxCost copied from the quote */
		setCost({ amount: 11n, token: testCurrencyUSD });
		expect(await fxClient.getQuotesOrEstimates(request)).not.toBeNull();
		const highFeeQuote = await provider.getQuote();
		const minReceive = highFeeQuote.convertedAmount;
		await expectLimitExceeded(provider.createExchange({ quote: highFeeQuote }, undefined, { limits: { minReceive }}));
		await expectLimitExceeded(provider.createExchange({ quote: highFeeQuote }, undefined, { limits: { minReceive, maxCost: { token: testCurrencyUSD, amount: 11n }}}));

		/* A fee outside the from and to tokens needs maxCost, however small */
		setCost({ amount: 5n, token: baseToken });
		await expectLimitExceeded(provider.createExchange({ quote: await provider.getQuote() }, undefined, { limits: { minReceive }}));
		await expectLimitExceeded(provider.createExchange({ quote: await provider.getQuote() }, undefined, { limits: { minReceive, maxCost: { token: testCurrencyUSD, amount: 5n }}}));

		/* Affinity "to" needs maxSend and affinity "from" needs minReceive, because the provider sets that amount */
		setCost({ amount: 0n, token: baseToken });
		await expectLimitExceeded(toProvider.createExchange({ quote: await toProvider.getQuote() }));
		await expectLimitExceeded(provider.createExchange({ quote: await provider.getQuote() }));

		/* An estimate bound more than 5% from its converted amount is still listed, but is refused even with limits copied from it */
		const fromEstimate = await provider.getEstimate();
		const fromConverted = fromEstimate.convertedAmount;
		setEstimateBoundOffset(-((fromConverted * 5n / 100n) + 1n));
		expect(await fxClient.getQuotesOrEstimates(request)).not.toBeNull();
		const wideFromEstimate = await provider.getEstimate();
		await expectLimitExceeded(provider.createExchange({ estimate: wideFromEstimate }, undefined, { limits: { minReceive: wideFromEstimate.convertedAmountBound ?? 0n }}));

		setEstimateBoundOffset(null);
		const toEstimate = await toProvider.getEstimate();
		const toConverted = toEstimate.convertedAmount;
		setEstimateBoundOffset((toConverted * 5n / 100n) + 1n);
		const wideToEstimate = await toProvider.getEstimate();
		await expectLimitExceeded(toProvider.createExchange({ estimate: wideToEstimate }, undefined, { limits: { maxSend: wideToEstimate.convertedAmountBound ?? 0n }}));

		expect(sentSends()).toEqual([]);

		/* A fee of exactly 1% is within the default cap */
		setEstimateBoundOffset(null);
		setCost({ amount: 10n, token: testCurrencyUSD });
		const onePercentQuote = await provider.getQuote();
		await provider.createExchange({ quote: onePercentQuote }, undefined, { limits: { minReceive: onePercentQuote.convertedAmount }});
		expect(sentSends()).toEqual([{ token: testCurrencyUSD.publicKeyString.get(), amount: 1010n }]);
	});
}, 60_000);
