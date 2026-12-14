import { expect, test } from 'vitest';
import { KeetaNetFXAnchorHTTPServer } from './server.js';
import type { GetConversionRateAndFeeContext } from './server.js';
import type { ConversionInputCanonicalJSON, KeetaNetTokenPublicKeyString } from './common.js';
import { KeetaNet } from '../../client/index.js';
import { AnchorExternalBuilder } from '../../lib/anchor-external.js';
import crypto from '../../lib/utils/crypto.js';
import { createNodeAndClient } from '../../lib/utils/tests/node.js';
import { KeetaAnchorQueueStorageDriverMemory } from '../../lib/queue/index.js';
import { ConvertStringToRequestID } from '../../lib/queue/internal.js';
import { asleep } from '../../lib/utils/asleep.js';
import { Buffer } from '../../lib/utils/buffer.js';
import * as Signing from '../../lib/utils/signing.js';

const DEBUG = false;
const TestLogger = DEBUG ? console : undefined;

type KeetaNetUserClient = InstanceType<typeof KeetaNet.UserClient>;

/**
 * Creates a test environment with a node, server account, two tokens
 * with ACCESS permissions, and optionally funded user accounts.
 *
 * The harness owns the node lifecycle via AsyncDisposableStack.
 */
async function createFXTestHarness(userAccountCount = 1) {
	const serverAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const userAccounts = Array.from({ length: userAccountCount }, function() {
		return(KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0));
	});

	const nodeAndClient = await createNodeAndClient(serverAccount);
	const serverClient = nodeAndClient.userClient;

	const { account: token1 } = await serverClient.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const { account: token2 } = await serverClient.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

	if (!token1.isToken() || !token2.isToken()) {
		throw(new Error('Tokens are not tokens'));
	}

	await serverClient.setInfo({
		name: '',
		description: '',
		metadata: '',
		defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], [])
	}, { account: token1 });
	await serverClient.setInfo({
		name: '',
		description: '',
		metadata: '',
		defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], [])
	}, { account: token2 });

	await serverClient.modTokenSupplyAndBalance(100000n, token2);

	const userClients: KeetaNetUserClient[] = [];
	for (const userAccount of userAccounts) {
		await serverClient.modTokenSupplyAndBalance(1000n, token1);
		await serverClient.send(userAccount, 1000n, token1);

		userClients.push(new KeetaNet.UserClient({
			client: serverClient.client,
			signer: userAccount,
			usePublishAid: false,
			network: serverClient.network,
			networkAlias: 'test'
		}));
	}

	type ServerConfig = ConstructorParameters<typeof KeetaNetFXAnchorHTTPServer>[0];

	function createServer(fx: ServerConfig['fx'], overrides?: Partial<Omit<ServerConfig, 'fx'>>) {
		return(new KeetaNetFXAnchorHTTPServer({
			logger: TestLogger,
			accounts: new KeetaNet.lib.Account.Set([serverAccount]),
			signer: serverAccount,
			client: serverClient,
			quoteSigner: serverAccount,
			...overrides,
			fx: Object.assign({
				from: [{
					currencyCodes: [token1.publicKeyString.get()],
					to: [token2.publicKeyString.get()]
				}]
			}, fx)
		}));
	}

	return({
		serverAccount,
		serverClient,
		token1,
		token2,
		userClients,
		createServer,
		[Symbol.asyncDispose]: async function() {
			await nodeAndClient[Symbol.asyncDispose]();
		}
	});
}

/*
 * Helper functions for autoRun tests
 */
function extractExchangeID(exchange: unknown): string {
	if (typeof exchange !== 'object' || exchange === null || !('exchangeID' in exchange) || typeof exchange.exchangeID !== 'string') {
		throw(new Error('Invalid exchange response'));
	}
	return(exchange.exchangeID);
}

async function getExchangeStatus(serverURL: string, exchangeID: string) {
	const response = await fetch(`${serverURL}/api/getExchangeStatus/${exchangeID}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});

	expect(response.status).toBe(200);
	const data: unknown = await response.json();
	expect(data).toHaveProperty('ok', true);
	expect(data).toHaveProperty('status');

	return(data);
}

async function waitForExchangeCompletion(serverURL: string, exchangeID: string, timeoutMs = 30000) {
	const startTime = Date.now();
	while (Date.now() - startTime < timeoutMs) {
		const status = await getExchangeStatus(serverURL, exchangeID);

		if (typeof status === 'object' && status !== null && 'status' in status) {
			if (status.status === 'completed') {
				return(status);
			} else if (status.status === 'failed') {
				throw(new Error(`Exchange ${exchangeID} failed`));
			}
		}

		await asleep(100);
	}

	throw(new Error(`Exchange ${exchangeID} did not complete within ${timeoutMs}ms`));
}

async function getQuoteFromServer(serverURL: string, fromToken: string, toToken: string, amount: string, extraFields?: { [key: string]: unknown }) {
	const request: { [key: string]: unknown } = {
		from: fromToken,
		to: toToken,
		amount: amount,
		affinity: 'from',
		...extraFields
	};

	const response = await fetch(`${serverURL}/api/getQuote`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({ request })
	});

	expect(response.status).toBe(200);
	const data: unknown = await response.json();
	expect(data).toHaveProperty('ok', true);
	expect(data).toHaveProperty('quote');

	if (typeof data !== 'object' || data === null || !('quote' in data)) {
		throw(new Error('Invalid quote response'));
	}

	return(data.quote);
}

async function createExchangeOnServer(
	serverURL: string,
	quote: unknown,
	client: InstanceType<typeof KeetaNet.UserClient>,
	sendToken: InstanceType<typeof KeetaNet.lib.Account<typeof KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN>>,
	amount: bigint,
	feeToken?: InstanceType<typeof KeetaNet.lib.Account<typeof KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN>>,
	feeAmount?: bigint
) {
	if (
		typeof quote !== 'object'
		|| quote === null
		|| !('account' in quote)
		|| typeof quote.account !== 'string'
		|| !('convertedAmount' in quote)
		|| typeof quote.convertedAmount !== 'string'
		|| !('request' in quote)
		|| typeof quote.request !== 'object'
		|| quote.request === null
		|| !('to' in quote.request)
		|| typeof quote.request.to !== 'string'
		|| !('amount' in quote.request)
		|| typeof quote.request.amount !== 'string'
		|| !('affinity' in quote.request)
		|| typeof quote.request.affinity !== 'string'
	) {
		throw(new Error('Invalid quote'));
	}

	const liquidityProvider = KeetaNet.lib.Account.fromPublicKeyString(quote.account);
	const receiveToken = KeetaNet.lib.Account.fromPublicKeyString(quote.request.to).assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	const receiveAmount = quote.request.affinity === 'to' ? BigInt(quote.request.amount) : BigInt(quote.convertedAmount);
	const builder = client.initBuilder();
	builder.receive(liquidityProvider, receiveAmount, receiveToken, quote.request.affinity === 'to');
	builder.send(liquidityProvider, amount, sendToken);
	if (feeToken !== undefined && feeAmount !== undefined && feeAmount > 0n) {
		builder.send(liquidityProvider, feeAmount, feeToken);
	}

	const computed = await builder.computeBlocks();
	const block = computed.blocks[0];
	if (!block) {
		throw(new Error('No block computed'));
	}

	const response = await fetch(`${serverURL}/api/createExchange`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({
			request: {
				quote: quote,
				block: Buffer.from(block.toBytes()).toString('base64')
			}
		})
	});

	expect(response.status).toBe(200);
	const data: unknown = await response.json();
	expect(data).toHaveProperty('ok', true);

	return(data);
}

test('FX Server Tests', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const storage = account.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.STORAGE, undefined, 0);
	const token1 = account.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 1);
	const token2 = account.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 2);
	const { userClient: client } = await createNodeAndClient(account);

	for (const fxAccount of [account, storage]) {
		await using server = new KeetaNetFXAnchorHTTPServer({
			logger: TestLogger,
			account: fxAccount,
			signer: account,
			client: client,
			quoteSigner: account,
			fx: {
				from: [{
					currencyCodes: [token1.publicKeyString.get()],
					to: [token2.publicKeyString.get()]
				}],
				getConversionRateAndFee: async function() {
					return({
						account: fxAccount,
						convertedAmount: 1000n,
						cost: {
							amount: 0n,
							token: KeetaNet.lib.Account.fromTokenPublicKey(KeetaNet.lib.Account.generateRandomSeed())
						}
					});
				}
			}
		});

		await server.start();
		const url = server.url;

		const serviceMetadata = await server.serviceMetadata();
		expect(serviceMetadata).toEqual({
			from: [{
				currencyCodes: [token1.publicKeyString.get()],
				to: [token2.publicKeyString.get()]
			}],
			operations: {
				getEstimate: new URL('/api/getEstimate', url).toString(),
				getMarketPrices: new URL('/api/getMarketPrices', url).toString(),
				getQuote: new URL('/api/getQuote', url).toString(),
				createExchange: new URL('/api/createExchange', url).toString(),
				getExchangeStatus: new URL('/api/getExchangeStatus', url).toString() + '/{id}'
			}
		});

		const testData = [
			null,
			undefined,
			{},
			{ request: null },
			{ request: undefined },
			{ request: {}},
			{ request: { quote: null }},
			{ request: { quote: {}}},
			{ request: { quote: {}, block: null }},
			{ request: { quote: {}, block: undefined }},
			{ request: { quote: {}, block: 123 }},
			{ request: { quote: {}, block: '' }}
		]

		const postRoutes = [
			{ test: '/api/getEstimate', error: 400 },
			{ test: '/api/getQuote', error: 400 },
			{ test: '/api/createExchange', error: 400 },
			{ test: '/api/missing', error: 404 },
			{ test: '/api/getEstimate', error: 400, skipJSON: true },
			{ test: '/api/getEstimate', error: 400, contentType: 'text/plain' }
		]

		for (const route of postRoutes) {
			for (const data of testData) {
				const serverURL = `${url}${route.test}`;
				const results = await fetch(serverURL, {
					method: 'POST',
					headers: {
						'Content-Type': route.contentType ?? 'application/json',
						'Accept': 'application/json'
					},
					body: route.skipJSON ? '123' : JSON.stringify({
						request: data
					})
				});
				expect(results.status).toBe(route.error);
			}
		}


		{
			/*
			 * A request that fails the type check names the offending field
			 */
			const result = await fetch(`${url}/api/getEstimate`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json'
				},
				body: JSON.stringify({
					request: {
						from: 'keeta_a',
						to: token2.publicKeyString.get(),
						amount: '1',
						affinity: 'from'
					}
				})
			});
			expect(result.status).toBe(400);
			const body: unknown = await result.json();
			expect(body).toMatchObject({
				ok: false,
				name: 'KeetaAnchorUserValidationError',
				data: {
					fields: [{ path: 'from', receivedValue: 'keeta_a' }]
				}
			});
		}

		const getParams = [
			{ test: '', error: 404 },
			{ test: '/[object Object]', error: 400 },
			{ test: '123', error: 404 },
			{ test: '/123', error: 400 }
		]
		for (const param of getParams) {
			const serverURL = `${url}/api/getExchangeStatus${param.test}`;
			const result = await fetch(serverURL, {
				method: 'GET',
				headers: {
					'Accept': 'application/json'
				}
			});
			expect(result.status).toBe(param.error);
		}

		{
			/*
			* Verify that CORS headers are set correctly
			*/
			const corsTestURL = `${url}/api/getEstimate`;

			const checks = [
				{
					request: {
						from: 'keeta_amx',
						to: 'keeta_anx',
						amount: '1.00',
						affinity: 'to'
					},
					responseStatus: 200
				}, {
					request: {},
					responseStatus: 400
				}
			];
			for (const check of checks) {
				const result_POST = await fetch(corsTestURL, {
					method: 'POST',
					headers: {
						'Origin': 'http://example.com',
						'Content-Type': 'application/json',
						'Accept': 'application/json'
					},
					body: JSON.stringify({
						request: check.request
					})
				});

				expect(result_POST.status).toBe(check.responseStatus);
				expect(result_POST.headers.get('Access-Control-Allow-Origin')).toBe('*');
			}

			const result_OPTIONS = await fetch(corsTestURL, {
				method: 'OPTIONS',
				headers: {
					'Origin': 'http://example.com',
					'Access-Control-Request-Method': 'POST',
					'Access-Control-Request-Headers': 'Content-Type'
				}
			});

			expect(result_OPTIONS.status).toBe(204);
			expect(result_OPTIONS.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(result_OPTIONS.headers.get('Access-Control-Allow-Methods')?.split(',').map(function(part) {
				return(part.trim());
			}).sort().join(',')).toBe('OPTIONS,POST');
			expect(result_OPTIONS.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
			expect(Number(result_OPTIONS.headers.get('Access-Control-Max-Age'))).toBeGreaterThan(30);
		}
	}
});

test('FX Server Quote Validation Tests', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const token1 = account.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 1);
	const token2 = account.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 2);
	const { userClient: client } = await createNodeAndClient(account);

	let validateQuoteCalled = false;
	let shouldAcceptQuote = true;

	await using server = new KeetaNetFXAnchorHTTPServer({
		logger: TestLogger,
		account: account,
		client: client,
		quoteSigner: account,
		fx: {
			from: [{
				currencyCodes: [token1.publicKeyString.get()],
				to: [token2.publicKeyString.get()]
			}],
			getConversionRateAndFee: async function() {
				return({
					account: account,
					convertedAmount: 1000n,
					cost: {
						amount: 0n,
						token: token1
					}
				});
			},
			validateQuote: async function(quote) {
				validateQuoteCalled = true;
				/* Verify that the quote has the expected structure */
				expect(quote).toHaveProperty('request');
				expect(quote).toHaveProperty('account');
				expect(quote).toHaveProperty('convertedAmount');
				expect(quote).toHaveProperty('cost');
				expect(quote).toHaveProperty('signed');
				return(shouldAcceptQuote);
			}
		}
	});

	await server.start();
	const url = server.url;

	/* First, get a quote */
	const quoteResponse = await fetch(`${url}/api/getQuote`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({
			request: {
				from: token1.publicKeyString.get(),
				to: token2.publicKeyString.get(),
				amount: '100',
				affinity: 'from'
			}
		})
	});

	expect(quoteResponse.status).toBe(200);
	const quoteData: unknown = await quoteResponse.json();
	expect(quoteData).toHaveProperty('ok', true);
	expect(quoteData).toHaveProperty('quote');

	if (typeof quoteData !== 'object' || quoteData === null || !('quote' in quoteData)) {
		throw(new Error('Invalid quote response'));
	}

	const quote = quoteData.quote;

	/* Test that the quote is rejected when validateQuote returns false */
	validateQuoteCalled = false;
	shouldAcceptQuote = false;

	const fakeBlock = await (async () => {
		const builder = client.initBuilder();

		if (typeof quote !== 'object' || quote === null || !('account' in quote) || typeof quote.account !== 'string') {
			throw(new Error('invalid quote'));
		}

		builder.receive(KeetaNet.lib.Account.fromPublicKeyString(quote.account), 1n, token2);
		builder.send(KeetaNet.lib.Account.fromPublicKeyString(quote.account), 100n, token1);
		const computed = await builder.computeBlocks();
		const block = computed.blocks[0];
		if (!block) {
			throw(new Error('invariant, should have computed a block'));
		}

		return(block);
	})();

	{
		shouldAcceptQuote = true;

		const exchangeResponseRejected = await fetch(`${url}/api/createExchange`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify({
				request: {
					request: {
						from: token1.publicKeyString.get(),
						to: token2.publicKeyString.get(),
						amount: '100',
						affinity: 'from'
					},
					block: Buffer.from(fakeBlock.toBytes()).toString('base64')
				}
			})
		});

		expect(exchangeResponseRejected.status).toBe(400);
		const errorData: unknown = await exchangeResponseRejected.json();
		expect(errorData).toHaveProperty('ok', false);
		expect(errorData).toHaveProperty('error');
		/* Verify we got the correct error type */
		if (typeof errorData === 'object' && errorData !== null && 'name' in errorData) {
			expect(errorData.name).toBe('KeetaFXAnchorQuoteRequiredError');
		} else {
			expect(false).toEqual(true);
		}
	}

	{
		shouldAcceptQuote = false;
		validateQuoteCalled = false;

		const exchangeResponseRejected = await fetch(`${url}/api/createExchange`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify({
				request: {
					quote: quote,
					block: Buffer.from(fakeBlock.toBytes()).toString('base64')
				}
			})
		});

		/* The validation callback should have been called */
		expect(validateQuoteCalled).toBe(true);
		/* And since it returned false, the server should reject the request */
		expect(exchangeResponseRejected.status).toBe(400);
		const errorData: unknown = await exchangeResponseRejected.json();
		expect(errorData).toHaveProperty('ok', false);
		expect(errorData).toHaveProperty('error');
		/* Verify we got the correct error type */
		if (typeof errorData === 'object' && errorData !== null && 'name' in errorData) {
			expect(errorData.name).toBe('KeetaFXAnchorQuoteValidationFailedError');
		} else {
			expect(false).toEqual(true);
		}

	}
});

test('FX Server Constructor Variation Tests', async function() {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const quoteSigner = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const client = {
		client: new KeetaNet.Client([]),
		network: 0n,
		networkAlias: 'test' as const
	};

	const invalidChecks: Partial<ConstructorParameters<typeof KeetaNetFXAnchorHTTPServer>[0]>[] = [{
		/** Invalid - Must supply signer when accounts is supplied */
		accounts: new KeetaNet.lib.Account.Set([account])
	}, {
		/** Invalid - Must supply only one of account or accounts */
		account: account,
		accounts: new KeetaNet.lib.Account.Set([account])
	}, {
		/** Invalid -- neither account nor accounts+signer is supplied */
	}]

	const validChecks: Partial<ConstructorParameters<typeof KeetaNetFXAnchorHTTPServer>[0]>[] = [{
		accounts: new KeetaNet.lib.Account.Set([account]),
		signer: account
	}, {
		account: account
	}]

	const performCheck = async function(config: Partial<ConstructorParameters<typeof KeetaNetFXAnchorHTTPServer>[0]>) {
		await using server = new KeetaNetFXAnchorHTTPServer({
			...config,
			logger: TestLogger,
			client: client,
			quoteSigner: quoteSigner,
			fx: {
				getConversionRateAndFee: async function() {
					return({
						account: account,
						convertedAmount: 1000n,
						cost: {
							token: KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0, KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN),
							amount: 0n
						}
					});
				}
			}
		});
		return(server);
	};

	for (const invalidCheck of invalidChecks) {
		await expect(async function() {
			return(await performCheck(invalidCheck));
		}).rejects.toThrow();
	}

	for (const validCheck of validChecks) {
		await expect(performCheck(validCheck)).resolves.toBeInstanceOf(KeetaNetFXAnchorHTTPServer);
	}
});

test('FX Server autoRun Concurrent Request Tests', async function() {
	await using harness = await createFXTestHarness(5);
	const { serverAccount, token1, token2, userClients: clients } = harness;

	let processingCount = 0;
	const contextPurposes: GetConversionRateAndFeeContext['purpose'][] = [];
	const delayMs = 50;

	await using server = harness.createServer({
		getConversionRateAndFee: async function(_request: ConversionInputCanonicalJSON, context: GetConversionRateAndFeeContext) {
			contextPurposes.push(context.purpose);

			processingCount++;

			await asleep(delayMs);

			return({
				account: serverAccount,
				convertedAmount: 1000n,
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	});

	await server.start();
	const url = server.url;

	const getQuote = () => getQuoteFromServer(url, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');
	const createExchange = (quote: unknown, clientIndex: number) => {
		const client = clients[clientIndex];
		if (!client) {
			throw(new Error(`Invalid client index: ${clientIndex}`));
		}
		return(createExchangeOnServer(url, quote, client, token1, 100n));
	};

	/*
	 * Test: Multiple concurrent createExchange requests to the same autoRun-enabled server
	 * This tests the mutex (autoRunRunning flag) to ensure only one autoRun loop
	 * executes at a time, preventing race conditions in queue processing
	 */
	const numConcurrentRequests = 5;
	const quotes = await Promise.all(
		Array(numConcurrentRequests).fill(0).map(() => getQuote())
	);

	const exchanges = await Promise.all(
		quotes.map((quote, index) => createExchange(quote, index))
	);

	expect(exchanges.length).toBe(numConcurrentRequests);

	/*
	 * All exchanges should succeed despite concurrent requests
	 */
	for (const exchange of exchanges) {
		expect(exchange).toHaveProperty('ok', true);
	}

	/*
	 * Verify all items were processed (processingCount includes both
	 * quote generation and exchange processing)
	 */
	expect(processingCount).toBeGreaterThanOrEqual(numConcurrentRequests);

	/*
	 * Validate that all exchanges complete successfully
	 */
	const completionResults = await Promise.all(
		exchanges.map(exchange => waitForExchangeCompletion(url, extractExchangeID(exchange), 10000))
	);

	for (const result of completionResults) {
		expect(result).toHaveProperty('status', 'completed');
	}

	const conversionRequest = {
		from: token1.publicKeyString.get(),
		to: token2.publicKeyString.get(),
		amount: '75',
		affinity: 'from' as const
	};

	const requestClient = clients[0];
	if (!requestClient) {
		throw(new Error('Invalid request client index'));
	}
	const requestBuilder = requestClient.initBuilder();
	requestBuilder.receive(serverAccount, 1n, token2);
	requestBuilder.send(serverAccount, 75n, token1);
	const requestBlocks = await requestBuilder.computeBlocks();
	const requestBlock = requestBlocks.blocks.at(-1);
	if (!requestBlock) {
		throw(new Error('Expected exchange block'));
	}

	const directExchangeResponse = await fetch(`${url}/api/createExchange`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({
			request: {
				request: conversionRequest,
				block: Buffer.from(requestBlock.toBytes()).toString('base64')
			}
		})
	});

	expect(directExchangeResponse.status).toBe(200);
	const directExchangeData: unknown = await directExchangeResponse.json();
	const directExchangeID = extractExchangeID(directExchangeData);

	await waitForExchangeCompletion(url, directExchangeID, 10000);

	const estimateCount = contextPurposes.filter(purpose => purpose === 'estimate').length;
	const quoteCount = contextPurposes.filter(purpose => purpose === 'quote').length;
	const exchangeCount = contextPurposes.filter(purpose => purpose === 'exchange').length;

	expect(estimateCount).toBeGreaterThanOrEqual(1);
	expect(quoteCount).toBeGreaterThanOrEqual(numConcurrentRequests);
	expect(exchangeCount).toBeGreaterThanOrEqual(1);
}, 30000);

test('FX Server autoRun Multiple Servers Same Queue Tests', async function() {
	await using harness = await createFXTestHarness(4);
	const { serverAccount, token1, token2, userClients: clients } = harness;

	/*
	 * Create a shared storage backend that both servers will use
	 */
	const sharedStorage = new KeetaAnchorQueueStorageDriverMemory();

	const createSharedServer = async function() {
		const server = harness.createServer({
			getConversionRateAndFee: async function() {
				await asleep(30);

				return({
					account: serverAccount,
					convertedAmount: 1000n,
					cost: {
						amount: 0n,
						token: token1
					}
				});
			}
		}, {
			storage: {
				queue: sharedStorage,
				autoRun: true
			}
		});

		await server.start();
		return(server);
	};

	await using server1 = await createSharedServer();
	await using server2 = await createSharedServer();

	const url1 = server1.url;
	const url2 = server2.url;

	const getQuote = (serverURL: string) => getQuoteFromServer(serverURL, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');
	const createExchange = (serverURL: string, quote: unknown, clientIndex: number) => {
		const client = clients[clientIndex];
		if (!client) {
			throw(new Error(`Invalid client index: ${clientIndex}`));
		}
		return(createExchangeOnServer(serverURL, quote, client, token1, 100n));
	};

	/*
	 * Test: Multiple servers using the same queue with concurrent requests
	 * This verifies that the queue's internal locking prevents race conditions
	 * when multiple server instances with autoRun enabled share the same queue.
	 * The runner lock ensures requests are serialized even when submitted concurrently.
	 */
	const quote1 = await getQuote(url1);
	const quote2 = await getQuote(url2);
	const quote3 = await getQuote(url1);
	const quote4 = await getQuote(url2);

	const [exchange1, exchange2, exchange3, exchange4] = await Promise.all([
		createExchange(url1, quote1, 0),
		createExchange(url2, quote2, 1),
		createExchange(url1, quote3, 2),
		createExchange(url2, quote4, 3)
	]);

	/*
	 * All exchanges should succeed - this confirms that multiple servers
	 * can share the same queue and handle concurrent requests without
	 * race conditions or deadlocks
	 */
	expect(exchange1).toHaveProperty('ok', true);
	expect(exchange2).toHaveProperty('ok', true);
	expect(exchange3).toHaveProperty('ok', true);
	expect(exchange4).toHaveProperty('ok', true);

	/*
	 * Validate that the items finish processing by checking their status
	 */
	const exchangeID1 = extractExchangeID(exchange1);
	const exchangeID2 = extractExchangeID(exchange2);
	const exchangeID3 = extractExchangeID(exchange3);
	const exchangeID4 = extractExchangeID(exchange4);

	/*
	 * Wait for all exchanges to complete - they should all process
	 * successfully despite using the same shared queue with autoRun
	 */
	const [status1, status2, status3, status4] = await Promise.all([
		waitForExchangeCompletion(url1, exchangeID1),
		waitForExchangeCompletion(url2, exchangeID2),
		waitForExchangeCompletion(url1, exchangeID3),
		waitForExchangeCompletion(url2, exchangeID4)
	]);

	expect(status1).toHaveProperty('status', 'completed');
	expect(status2).toHaveProperty('status', 'completed');
	expect(status3).toHaveProperty('status', 'completed');
	expect(status4).toHaveProperty('status', 'completed');
}, 60000);

test('FX Server resolves a completed exchange by the correlation id carried in its block external', async function() {
	await using harness = await createFXTestHarness(1);
	const { serverAccount, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	await using server = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: { amount: 0n, token: token1 }
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	});

	await server.start();
	const url = server.url;

	const token1String = token1.publicKeyString.get();
	const token2String = token2.publicKeyString.get();

	const quote = await getQuoteFromServer(url, token1String, token2String, '100');
	if (typeof quote !== 'object' || quote === null || !('account' in quote) || typeof quote.account !== 'string') {
		throw(new Error('Invalid quote'));
	}

	/* Tag the swap's principal send with an anchor external carrying a correlation id */
	const correlationId = crypto.randomUUID();
	const external = await new AnchorExternalBuilder().setAnchor(serverAccount, { transactionId: correlationId }).build();

	const builder = userClient.initBuilder();
	builder.receive(KeetaNet.lib.Account.fromPublicKeyString(quote.account), 500n, token2);
	builder.send(KeetaNet.lib.Account.fromPublicKeyString(quote.account), 100n, token1, external);

	const computed = await builder.computeBlocks();
	const block = computed.blocks[0];
	if (!block) {
		throw(new Error('No block computed'));
	}

	const createResponse = await fetch(`${url}/api/createExchange`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				quote: quote,
				block: Buffer.from(block.toBytes()).toString('base64')
			}
		})
	});
	expect(createResponse.status).toBe(200);

	const createData: unknown = await createResponse.json();
	const exchangeID = extractExchangeID(createData);

	await waitForExchangeCompletion(url, exchangeID);

	/*
	 * The correlation id resolves to the same exchange through getExchangeStatus
	 */
	const byCorrelationResponse = await fetch(`${url}/api/getExchangeStatus/${correlationId}`, {
		method: 'GET',
		headers: { 'Accept': 'application/json' }
	});
	expect(byCorrelationResponse.status).toBe(200);

	const byCorrelation: unknown = await byCorrelationResponse.json();
	expect(byCorrelation).toHaveProperty('ok', true);
	expect(byCorrelation).toHaveProperty('status', 'completed');
	expect(byCorrelation).toHaveProperty('exchangeID', exchangeID);
	expect(byCorrelation).toHaveProperty('conversion');

	if (typeof byCorrelation !== 'object' || byCorrelation === null || !('conversion' in byCorrelation) || typeof byCorrelation.conversion !== 'object' || byCorrelation.conversion === null) {
		throw(new Error('Expected a conversion summary'));
	}

	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const conversion = byCorrelation.conversion as {
		from: { token: string; amount: string };
		to: { token: string; amount: string };
		liquidityProvider: string;
	};
	expect(conversion.from).toEqual({ token: token1String, amount: '100' });
	expect(conversion.to).toEqual({ token: token2String, amount: '500' });
	expect(conversion.liquidityProvider).toBe(serverAccount.publicKeyString.get());
}, 30000);

test('FX Server acceptedCostAssets and preferredCostAsset Tests', async function() {
	await using harness = await createFXTestHarness(1);

	const { serverAccount, serverClient, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	/*
	 * Give user token2 balance so they can pay fees in an alternative token
	 */
	await serverClient.modTokenSupplyAndBalance(1000n, token2);
	await serverClient.send(userClient.account, 500n, token2);

	const token1String = token1.publicKeyString.get();
	const token2String = token2.publicKeyString.get();
	/*
	 * Accepted cost assets are the tokens that the server will accept as fees
	 */
	const acceptedCostAssets: KeetaNetTokenPublicKeyString[] = [token1String, token2String];
	const capturedRequests: ConversionInputCanonicalJSON[] = [];

	await using server = harness.createServer({
		acceptedCostAssets: acceptedCostAssets,
		getConversionRateAndFee: async function(request: ConversionInputCanonicalJSON) {
			capturedRequests.push(request);

			let costToken = token1;
			if (request.preferredCostAsset !== undefined) {
				costToken = KeetaNet.lib.Account.fromPublicKeyString(request.preferredCostAsset);
			}

			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: {
					amount: 10n,
					token: costToken
				}
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	});

	await server.start();
	const url = server.url;

	/*
	 * Verify acceptedCostAssets appears in service metadata
	 */
	const metadata = await server.serviceMetadata();
	expect(metadata.acceptedCostAssets).toEqual(acceptedCostAssets);

	/*
	 * Positive tests: verify fee denomination in different tokens
	 */
	const checks: {
		preferredCostAsset?: string;
		expectedCostToken: typeof token1;
		swapAmount: bigint;
		feeToken?: typeof token1;
		feeAmount?: bigint;
	}[] = [
		{
			preferredCostAsset: token2String,
			expectedCostToken: token2,
			swapAmount: 100n,
			feeToken: token2,
			feeAmount: 10n
		},
		{
			expectedCostToken: token1,
			swapAmount: 110n
		}
	];

	for (const check of checks) {
		capturedRequests.length = 0;

		const requestBody: { [key: string]: unknown } = {
			from: token1String,
			to: token2String,
			amount: '100',
			affinity: 'from'
		};

		if (check.preferredCostAsset !== undefined) {
			requestBody.preferredCostAsset = check.preferredCostAsset;
		}

		const estimateResponse = await fetch(`${url}/api/getEstimate`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify({ request: requestBody })
		});
		expect(estimateResponse.status).toBe(200);

		const estimateData: unknown = await estimateResponse.json();
		expect(estimateData).toHaveProperty('ok', true);
		expect(estimateData).toHaveProperty('estimate');

		expect(capturedRequests.length).toBe(1);
		expect(capturedRequests[0]?.preferredCostAsset).toBe(check.preferredCostAsset);

		if (typeof estimateData !== 'object' || estimateData === null || !('estimate' in estimateData) || typeof estimateData.estimate !== 'object' || estimateData.estimate === null) {
			throw(new Error('Invalid estimate response'));
		}

		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const estimate = estimateData.estimate as { expectedCost: { token: string; min: string; max: string; }; };
		expect(estimate.expectedCost.token).toBe(check.expectedCostToken.publicKeyString.get());
		expect(BigInt(estimate.expectedCost.min)).toBe(10n);
		expect(BigInt(estimate.expectedCost.max)).toBe(10n);

		const quoteExtraFields: { [key: string]: unknown } = {};
		if (check.preferredCostAsset !== undefined) {
			quoteExtraFields.preferredCostAsset = check.preferredCostAsset;
		}

		const quote = await getQuoteFromServer(url, token1String, token2String, '100', quoteExtraFields);
		if (typeof quote !== 'object' || quote === null || !('cost' in quote) || typeof quote.cost !== 'object' || quote.cost === null) {
			throw(new Error('Invalid quote'));
		}

		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const quoteCost = quote.cost as { token: string; amount: string; };
		expect(quoteCost.token).toBe(check.expectedCostToken.publicKeyString.get());
		expect(BigInt(quoteCost.amount)).toBe(10n);

		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		const quoteRequest = (quote as unknown as { request: { preferredCostAsset?: string; }; }).request;
		expect(quoteRequest.preferredCostAsset).toBe(check.preferredCostAsset);

		const exchange = await createExchangeOnServer(url, quote, userClient, token1, check.swapAmount, check.feeToken, check.feeAmount);
		expect(exchange).toHaveProperty('ok', true);

		const exchangeID = extractExchangeID(exchange);
		const status = await waitForExchangeCompletion(url, exchangeID, 10000);
		expect(status).toHaveProperty('status', 'completed');
	}

	/*
	 * Negative tests: malformed preferredCostAsset values should be rejected
	 */
	const malformedInputs = [
		'not-a-token',
		'0x1234',
		'',
		12345
	];

	for (const badInput of malformedInputs) {
		const response = await fetch(`${url}/api/getEstimate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
			body: JSON.stringify({
				request: {
					from: token1String,
					to: token2String,
					amount: '100',
					affinity: 'from',
					preferredCostAsset: badInput
				}
			})
		});

		expect(response.ok).toBe(false);

		const body: unknown = await response.json();
		expect(body).toHaveProperty('ok', false);
		expect(body).toHaveProperty('error');
	}

	/*
	 * Valid token format not in acceptedCostAssets
	 */
	const nonExistentToken = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0)
		.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 0)
		.publicKeyString.get();

	const unacceptedResponse = await fetch(`${url}/api/getEstimate`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				from: token1String,
				to: token2String,
				amount: '100',
				affinity: 'from',
				preferredCostAsset: nonExistentToken
			}
		})
	});

	/*
	 * The server should reject the request because the preferred cost asset
	 * is not in the accepted cost assets list
	 */
	expect(unacceptedResponse.status).toBe(400);

	const unacceptedBody: unknown = await unacceptedResponse.json();
	expect(unacceptedBody).toHaveProperty('ok', false);
	expect(unacceptedBody).toHaveProperty('error');

	/*
	 * Server without acceptedCostAssets should reject any preferredCostAsset
	 */
	await using serverNoAccepted = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: {
					amount: 10n,
					token: token1
				}
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: true
		}
	});

	await serverNoAccepted.start();

	const noAcceptedResponse = await fetch(`${serverNoAccepted.url}/api/getEstimate`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				from: token1String,
				to: token2String,
				amount: '100',
				affinity: 'from',
				preferredCostAsset: token1String
			}
		})
	});

	/*
	 * The server should reject the request because it does not support
	 * preferred cost asset selection
	 */
	expect(noAcceptedResponse.status).toBe(400);

	const noAcceptedBody: unknown = await noAcceptedResponse.json();
	expect(noAcceptedBody).toHaveProperty('ok', false);
	expect(noAcceptedBody).toHaveProperty('error');
}, 30000);

test('getMarketPrices config controls cache, reference amount, and disable', async function() {
	await using harness = await createFXTestHarness();
	const { token1, token2, serverAccount, createServer } = harness;

	const token1String = token1.publicKeyString.get();
	const token2String = token2.publicKeyString.get();

	await using cachedServer = createServer({
		getMarketPrices: {
			cacheControl: { maxAge: { seconds: 30 }},
			referenceAmount: 500n
		},
		getConversionRateAndFee: async function(request) {
			return({
				account: serverAccount,
				convertedAmount: BigInt(request.amount) * 2n,
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await cachedServer.start();
	const cachedResponse = await fetch(`${cachedServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(token1String)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});

	expect(cachedResponse.status).toBe(200);
	expect(cachedResponse.headers.get('Cache-Control')).toBe('public, max-age=30');

	const invalidBaseResponse = await fetch(`${cachedServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(token1String)}&base=not_a_token`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});
	expect(invalidBaseResponse.status).toBe(400);
	expect(await cachedResponse.json()).toEqual({
		ok: true,
		base: token2String,
		quoteAssets: {
			[token1String]: {
				valueRatio: {
					quote: '500',
					base: '1000'
				}
			}
		}
	});

	/*
	 * Like an 18 decimal place token priced in a 2 decimal place one at
	 * 0.44: 1000 base units convert to 0, which used to drop the pair.
	 */
	const requestedAmounts: bigint[] = [];
	await using scaledServer = createServer({
		getMarketPrices: {},
		getConversionRateAndFee: async function(request) {
			const amount = BigInt(request.amount);
			requestedAmounts.push(amount);
			if (amount > 10n ** 30n) {
				throw(new Error('amount above provider limit'));
			}

			return({
				account: serverAccount,
				convertedAmount: amount * 44n / (10n ** 18n),
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await scaledServer.start();
	const response = await fetch(`${scaledServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(token1String)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		ok: true,
		base: token2String,
		quoteAssets: {
			[token1String]: {
				valueRatio: {
					quote: (10n ** 24n).toString(),
					base: '44000000'
				}
			}
		}
	});
	expect(requestedAmounts).toEqual([10n ** 3n, 10n ** 6n, 10n ** 9n, 10n ** 12n, 10n ** 15n, 10n ** 18n, 10n ** 21n, 10n ** 24n]);

	/*
	 * When the provider rejects a larger amount, the last good ratio is
	 * used, even below the precision target.
	 */
	requestedAmounts.length = 0;
	await using limitedServer = createServer({
		getMarketPrices: {},
		getConversionRateAndFee: async function(request) {
			const amount = BigInt(request.amount);
			requestedAmounts.push(amount);
			if (amount > 10n ** 18n) {
				throw(new Error('amount above provider limit'));
			}

			return({
				account: serverAccount,
				convertedAmount: amount * 44n / (10n ** 18n),
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await limitedServer.start();
	const limitedResponse = await fetch(`${limitedServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(token1String)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});

	expect(await limitedResponse.json()).toEqual({
		ok: true,
		base: token2String,
		quoteAssets: {
			[token1String]: {
				valueRatio: {
					quote: (10n ** 18n).toString(),
					base: '44'
				}
			}
		}
	});
	expect(requestedAmounts.at(-1)).toBe(10n ** 21n);

	await using disabledServer = createServer({
		getMarketPrices: false,
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 100n,
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await disabledServer.start();
	const metadata = await disabledServer.serviceMetadata();
	expect(metadata.operations.getMarketPrices).toBeUndefined();

	const disabledResponse = await fetch(`${disabledServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(token1String)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});
	expect(disabledResponse.status).toBe(404);
}, 30000);

test('getMarketPrices omits or throws failed quote assets based on onQuoteError', async function() {
	await using harness = await createFXTestHarness();
	const { token1, token2, serverAccount, serverClient, createServer } = harness;

	const { account: token3 } = await serverClient.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!token3.isToken()) {
		throw(new Error('token3 is not a token'));
	}

	const token1String = token1.publicKeyString.get();
	const token2String = token2.publicKeyString.get();
	const token3String = token3.publicKeyString.get();

	await using omitServer = createServer({
		getMarketPrices: {
			onQuoteError: 'omit'
		},
		getConversionRateAndFee: async function(request) {
			if (request.from === token3String) {
				throw(new Error('no liquidity for token3'));
			}

			return({
				account: serverAccount,
				convertedAmount: BigInt(request.amount) * 2n,
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await omitServer.start();
	const omitResponse = await fetch(`${omitServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(`${token1String},${token3String}`)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});

	expect(omitResponse.status).toBe(200);
	expect(omitResponse.headers.get('Cache-Control')).toBe('public, max-age=0');
	expect(await omitResponse.json()).toEqual({
		ok: true,
		base: token2String,
		quoteAssets: {
			[token1String]: {
				valueRatio: {
					quote: '1000000',
					base: '2000000'
				}
			}
		}
	});

	await using throwServer = createServer({
		getMarketPrices: {
			onQuoteError: 'throw'
		},
		getConversionRateAndFee: async function(request) {
			if (request.from === token3String) {
				throw(new Error('no liquidity for token3'));
			}

			return({
				account: serverAccount,
				convertedAmount: BigInt(request.amount) * 2n,
				cost: {
					amount: 0n,
					token: token1
				}
			});
		}
	});

	await throwServer.start();
	const throwResponse = await fetch(`${throwServer.url}/api/getMarketPrices?quoteAssets=${encodeURIComponent(`${token1String},${token3String}`)}&base=${encodeURIComponent(token2String)}`, {
		method: 'GET',
		headers: {
			'Accept': 'application/json'
		}
	});
	expect(throwResponse.status).toBe(500);
}, 30000);

test('FX Server queues only exchange blocks that extend the account head, and accepts each quote once', async function() {
	await using harness = await createFXTestHarness(1);
	const { serverAccount, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	await using server = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: { amount: 0n, token: token1 }
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: true
		}
	});

	await server.start();
	const url = server.url;

	async function postExchange(quote: unknown, block: InstanceType<typeof KeetaNet.lib.Block>) {
		return(await fetch(`${url}/api/createExchange`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
			body: JSON.stringify({
				request: {
					quote: quote,
					block: Buffer.from(block.toBytes()).toString('base64')
				}
			})
		}));
	}

	async function computeSwapBlock() {
		if (userClient === undefined) {
			throw(new Error('Missing user client'));
		}
		const builder = userClient.initBuilder();
		builder.receive(serverAccount, 500n, token2);
		builder.send(serverAccount, 100n, token1);
		const computed = await builder.computeBlocks();
		const block = computed.blocks[0];
		if (!block) {
			throw(new Error('No block computed'));
		}
		return(block);
	}

	const userSigner = userClient.signer;
	if (userSigner === null) {
		throw(new Error('Missing user signer'));
	}

	async function expectRefused(response: Response, errorName: string) {
		expect(response.status).toBe(400);
		const errorData: unknown = await response.json();
		expect(errorData).toHaveProperty('ok', false);
		expect(errorData).toHaveProperty('name', errorName);
		return(errorData);
	}

	const firstQuote = await getQuoteFromServer(url, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');
	const secondQuote = await getQuoteFromServer(url, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');

	/*
	 * Two blocks built on the same head: only one of them can ever run
	 */
	const staleBlock = await computeSwapBlock();
	const firstResponse = await postExchange(firstQuote, await computeSwapBlock());
	expect(firstResponse.status).toBe(200);
	await waitForExchangeCompletion(url, extractExchangeID(await firstResponse.json()));

	/*
	 * A block whose previous is no longer the account head can never
	 * run, so it is refused before it is queued
	 */
	const staleError = await expectRefused(await postExchange(secondQuote, staleBlock), 'KeetaAnchorUserError');
	expect(staleError).toHaveProperty('error', 'Exchange block does not extend the account head');

	/*
	 * A block chained on a block the network has never seen is refused
	 * the same way
	 */
	const orphanBlock = await new KeetaNet.lib.Block.Builder({
		network: userClient.network,
		previous: staleBlock.hash.toString(),
		signer: userSigner,
		operations: [
			{
				type: KeetaNet.lib.Block.OperationType.RECEIVE,
				from: serverAccount,
				token: token2,
				amount: 500n
			},
			{
				type: KeetaNet.lib.Block.OperationType.SEND,
				to: serverAccount,
				token: token1,
				amount: 100n
			}
		]
	}).seal();
	const orphanError = await expectRefused(await postExchange(secondQuote, orphanBlock), 'KeetaAnchorUserError');
	expect(orphanError).toHaveProperty('error', 'Exchange block does not extend the account head');

	/*
	 * The refused blocks did not spend the second quote
	 */
	const secondResponse = await postExchange(secondQuote, await computeSwapBlock());
	expect(secondResponse.status).toBe(200);
	await waitForExchangeCompletion(url, extractExchangeID(await secondResponse.json()));

	/*
	 * A quote cannot pay for a second exchange
	 */
	await expectRefused(await postExchange(firstQuote, await computeSwapBlock()), 'KeetaFXAnchorQuoteValidationFailedError');
}, 30000);

test('FX Server requires RECEIVE on user blocks, binds exact RECEIVE on signed anchor blocks, and refuses standalone anchor settlement', async function() {
	await using harness = await createFXTestHarness(1);
	const { serverAccount, serverClient, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	await using server = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: { amount: 10n, token: token1 }
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: true
		}
	});

	await server.start();
	const url = server.url;

	const quote = await getQuoteFromServer(url, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');

	/* 1. Reject a user block that omits RECEIVE */
	const sendOnlyBuilder = userClient.initBuilder();
	sendOnlyBuilder.send(serverAccount, 110n, token1);
	const sendOnlyBlock = (await sendOnlyBuilder.computeBlocks()).blocks[0];
	if (!sendOnlyBlock) {
		throw(new Error('Expected send-only block'));
	}

	const rejectedResponse = await fetch(`${url}/api/createExchange`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				quote,
				block: Buffer.from(sendOnlyBlock.toBytes()).toString('base64')
			}
		})
	});
	expect(rejectedResponse.status).toBe(400);
	const rejectedData: unknown = await rejectedResponse.json();
	expect(rejectedData).toHaveProperty('ok', false);
	expect(rejectedData).toHaveProperty('name', 'KeetaAnchorUserError');

	/*
	 * 2. Valid exchange with an exact user RECEIVE settles on the real node
	 *    and the settled anchor block carries both SEND and exact RECEIVE.
	 */
	const userBalanceBefore = await userClient.balance(token2);
	const exactUserBuilder = userClient.initBuilder();
	exactUserBuilder.send(serverAccount, 110n, token1);
	exactUserBuilder.receive(serverAccount, 500n, token2, true);
	const exactUserBlock = (await exactUserBuilder.computeBlocks()).blocks[0];
	if (!exactUserBlock) {
		throw(new Error('Expected exact user swap block'));
	}

	const exactResponse = await fetch(`${url}/api/createExchange`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				quote,
				block: Buffer.from(exactUserBlock.toBytes()).toString('base64')
			}
		})
	});
	expect(exactResponse.status).toBe(200);
	const exactExchange: unknown = await exactResponse.json();
	await waitForExchangeCompletion(url, extractExchangeID(exactExchange), 10000);

	const history = await serverClient.history({ depth: 1 });
	const settledAnchorBlock = history[0]?.voteStaple.blocks.find(function(b) {
		return(b.account.comparePublicKey(serverAccount));
	});
	expect(settledAnchorBlock).toBeDefined();

	const settledSends = settledAnchorBlock?.operations.filter(function(op) {
		return(op.type === KeetaNet.lib.Block.OperationType.SEND);
	}) ?? [];
	const settledReceives = settledAnchorBlock?.operations.filter(function(op) {
		return(op.type === KeetaNet.lib.Block.OperationType.RECEIVE);
	}) ?? [];
	expect(settledSends.length).toBe(1);
	expect(settledReceives.length).toBe(1);
	expect(settledSends[0]?.token.comparePublicKey(token2)).toBe(true);
	expect(settledSends[0]?.amount).toBe(500n);
	expect(settledReceives[0]?.from.comparePublicKey(userClient.account)).toBe(true);
	expect(settledReceives[0]?.token.comparePublicKey(token1)).toBe(true);
	expect(settledReceives[0]?.amount).toBe(110n);
	expect(settledReceives[0]?.exact).toBe(true);
	expect(await userClient.balance(token2)).toBe(userBalanceBefore + 500n);

	/*
	 * 3. Verify that an anchor block carrying SEND + exact RECEIVE cannot be
	 *    published on its own without the counterparty block.
	 */
	const userBalanceAfterSwap = await userClient.balance(token2);
	const anchorBalanceAfterSwap = await serverClient.balance(token2);

	const standaloneBuilder = serverClient.initBuilder();
	standaloneBuilder.send(userClient.account, 500n, token2);
	standaloneBuilder.receive(userClient.account, 110n, token1, true);
	const standaloneBlock = (await standaloneBuilder.computeBlocks()).blocks[0];
	if (!standaloneBlock) {
		throw(new Error('Expected standalone anchor block'));
	}

	await expect(userClient.client.transmit([standaloneBlock])).rejects.toMatchObject({ code: 'LEDGER_RECEIVE_NOT_MET' });
	expect(await userClient.balance(token2)).toBe(userBalanceAfterSwap);
	expect(await serverClient.balance(token2)).toBe(anchorBalanceAfterSwap);
}, 30000);

test('FX Server binds exact RECEIVE per token for separate-token fees and overpay refunds', async function() {
	await using harness = await createFXTestHarness(1);
	const { serverAccount, serverClient, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	/* Create a separate fee token and fund the user */
	const { account: feeToken } = await serverClient.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
	if (!feeToken.isToken()) {
		throw(new Error('Fee token is not a token'));
	}
	await serverClient.setInfo({
		name: '',
		description: '',
		metadata: '',
		defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'], [])
	}, { account: feeToken });
	await serverClient.modTokenSupplyAndBalance(1000n, feeToken);
	await serverClient.send(userClient.account, 1000n, feeToken);

	/* 1. Separate-token fee: anchor block carries two exact RECEIVEs (principal + fee token) */
	await using feeServer = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: { amount: 25n, token: feeToken }
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: true
		}
	});
	await feeServer.start();

	const feeQuote = await getQuoteFromServer(feeServer.url, token1.publicKeyString.get(), token2.publicKeyString.get(), '100');
	const feeExchange = await createExchangeOnServer(feeServer.url, feeQuote, userClient, token1, 100n, feeToken, 25n);
	await waitForExchangeCompletion(feeServer.url, extractExchangeID(feeExchange), 10000);

	const feeHistory = await serverClient.history({ depth: 1 });
	const feeAnchorBlock = feeHistory[0]?.voteStaple.blocks.find(function(b) {
		return(b.account.comparePublicKey(serverAccount));
	});
	const feeAnchorReceives = feeAnchorBlock?.operations.filter(function(op) {
		return(op.type === KeetaNet.lib.Block.OperationType.RECEIVE);
	}) ?? [];
	expect(feeAnchorReceives.length).toBe(2);
	expect(feeAnchorReceives.some(function(op) {
		return(op.from.comparePublicKey(userClient.account) && op.token.comparePublicKey(token1) && op.amount === 100n && op.exact);
	})).toBe(true);
	expect(feeAnchorReceives.some(function(op) {
		return(op.from.comparePublicKey(userClient.account) && op.token.comparePublicKey(feeToken) && op.amount === 25n && op.exact);
	})).toBe(true);

	/* 2. Overpay refund (affinity=to, non-quote): anchor RECEIVE matches gross pre-refund amount */
	await using refundServer = harness.createServer({
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 100n,
				cost: { amount: 10n, token: token1 }
			});
		}
	}, {
		quoteConfiguration: {
			requiresQuote: false,
			validateQuoteBeforeExchange: false,
			issueQuotes: false
		}
	});
	await refundServer.start();

	const userToken1Before = await userClient.balance(token1);
	const userToken2Before = await userClient.balance(token2);

	const overpayBuilder = userClient.initBuilder();
	overpayBuilder.send(serverAccount, 130n, token1);
	overpayBuilder.receive(serverAccount, 500n, token2, false);
	const overpayBlock = (await overpayBuilder.computeBlocks()).blocks[0];
	if (!overpayBlock) {
		throw(new Error('Expected overpay block'));
	}

	const overpayResponse = await fetch(`${refundServer.url}/api/createExchange`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify({
			request: {
				request: {
					from: token1.publicKeyString.get(),
					to: token2.publicKeyString.get(),
					amount: '500',
					affinity: 'to'
				},
				account: serverAccount.publicKeyString.get(),
				block: Buffer.from(overpayBlock.toBytes()).toString('base64')
			}
		})
	});
	expect(overpayResponse.status).toBe(200);
	const overpayExchange: unknown = await overpayResponse.json();
	await waitForExchangeCompletion(refundServer.url, extractExchangeID(overpayExchange), 10000);

	const refundHistory = await serverClient.history({ depth: 1 });
	const refundAnchorBlock = refundHistory[0]?.voteStaple.blocks.find(function(b) {
		return(b.account.comparePublicKey(serverAccount));
	});
	const refundAnchorSends = refundAnchorBlock?.operations.filter(function(op) {
		return(op.type === KeetaNet.lib.Block.OperationType.SEND);
	}) ?? [];
	const refundAnchorReceives = refundAnchorBlock?.operations.filter(function(op) {
		return(op.type === KeetaNet.lib.Block.OperationType.RECEIVE);
	}) ?? [];

	expect(refundAnchorSends.some(function(op) {
		return(op.token.comparePublicKey(token1) && op.amount === 20n);
	})).toBe(true);
	expect(refundAnchorSends.some(function(op) {
		return(op.token.comparePublicKey(token2) && op.amount === 500n);
	})).toBe(true);
	expect(refundAnchorReceives.length).toBe(1);
	expect(refundAnchorReceives[0]?.from.comparePublicKey(userClient.account)).toBe(true);
	expect(refundAnchorReceives[0]?.token.comparePublicKey(token1)).toBe(true);
	expect(refundAnchorReceives[0]?.amount).toBe(130n);
	expect(refundAnchorReceives[0]?.exact).toBe(true);

	expect(await userClient.balance(token1)).toBe(userToken1Before - 110n);
	expect(await userClient.balance(token2)).toBe(userToken2Before + 500n);
}, 30000);

test('FX Server refuses quotes older than fx.maxQuoteAgeMs and never publishes a queued exchange whose quote expired', async function() {
	await using harness = await createFXTestHarness(1);
	const { serverAccount, serverClient, token1, token2, userClients } = harness;
	const userClient = userClients[0];
	if (userClient === undefined) {
		throw(new Error('Missing user client'));
	}

	const fx = {
		getConversionRateAndFee: async function() {
			return({
				account: serverAccount,
				convertedAmount: 500n,
				cost: { amount: 0n, token: token1 }
			});
		}
	};

	/*
	 * The limit can only shorten the life of a quote signature
	 */
	for (const maxQuoteAgeMs of [0, -1, 1.5, Signing.DEFAULT_MAX_SKEW_MS + 1]) {
		expect(function() {
			harness.createServer({ ...fx, maxQuoteAgeMs });
		}).toThrow('fx.maxQuoteAgeMs must be a whole number of milliseconds');
	}
	expect(harness.createServer(fx).maxQuoteAgeMs).toBe(Signing.DEFAULT_MAX_SKEW_MS);

	await using server = harness.createServer({ ...fx, maxQuoteAgeMs: 60_000 }, {
		storage: {
			queue: new KeetaAnchorQueueStorageDriverMemory({ id: 'fx-quote-expiry-test' }),
			autoRun: false
		}
	});
	await server.start();
	const url = server.url;

	/*
	 * A quote this server issued at `issuedAt`, signed by the server's own
	 * quote signer over the same fields as /api/getQuote
	 */
	async function quoteIssuedAt(issuedAt: Date) {
		const unsigned = {
			request: { from: token1.publicKeyString.get(), to: token2.publicKeyString.get(), amount: '100', affinity: 'from' as const },
			account: serverAccount.publicKeyString.get(),
			convertedAmount: '500',
			cost: { token: token1.publicKeyString.get(), amount: '0' }
		};
		const signed = await Signing.SignData(serverAccount, [
			unsigned.request.from,
			unsigned.request.to,
			unsigned.request.amount,
			unsigned.request.affinity,
			unsigned.account,
			unsigned.convertedAmount,
			unsigned.cost.token,
			unsigned.cost.amount
		], undefined, issuedAt);

		return({ ...unsigned, signed });
	}

	async function computeSwapBlock() {
		if (userClient === undefined) {
			throw(new Error('Missing user client'));
		}
		const builder = userClient.initBuilder();
		builder.receive(serverAccount, 500n, token2);
		builder.send(serverAccount, 100n, token1);
		const computed = await builder.computeBlocks();
		const block = computed.blocks[0];
		if (!block) {
			throw(new Error('No block computed'));
		}
		return(block);
	}

	async function postExchange(quote: unknown, block: InstanceType<typeof KeetaNet.lib.Block>) {
		return(await fetch(`${url}/api/createExchange`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
			body: JSON.stringify({
				request: {
					quote: quote,
					block: Buffer.from(block.toBytes()).toString('base64')
				}
			})
		}));
	}

	/*
	 * Run the queue until the exchange leaves the pending states
	 */
	async function settle(exchangeID: Parameters<typeof server.pipeline.get>[0]) {
		for (let attempt = 0; attempt < 20; attempt++) {
			await server.pipeline.run({ timeoutMs: 5000 });
			const entry = await server.pipeline.get(exchangeID);
			if (entry === null) {
				throw(new Error(`Exchange ${String(exchangeID)} not found`));
			}
			if (entry.status !== 'pending' && entry.status !== 'processing') {
				return(entry);
			}
		}

		throw(new Error(`Exchange ${String(exchangeID)} did not settle`));
	}

	const expected = {
		receive: { token: token1, amount: 100n },
		send: { token: token2, amount: 500n }
	};

	/*
	 * A quote older than the limit is refused, even though its signature
	 * is still valid; one inside the limit is accepted and settles
	 */
	const staleResponse = await postExchange(await quoteIssuedAt(new Date(Date.now() - 90_000)), await computeSwapBlock());
	expect(staleResponse.status).toBe(400);
	const staleError: unknown = await staleResponse.json();
	expect(staleError).toHaveProperty('name', 'KeetaFXAnchorQuoteValidationFailedError');
	expect(staleError).toHaveProperty('error', 'Quote has expired');

	const freshQuote = await quoteIssuedAt(new Date(Date.now() - 30_000));
	const freshResponse = await postExchange(freshQuote, await computeSwapBlock());
	expect(freshResponse.status).toBe(200);
	const freshID = ConvertStringToRequestID(extractExchangeID(await freshResponse.json()));

	/*
	 * The queued exchange carries the quote's expiry: signing time plus the limit
	 */
	const queuedFresh = await server.pipeline.get(freshID);
	expect(queuedFresh?.request.quoteExpiresAt?.valueOf()).toBe(new Date(freshQuote.signed.timestamp).valueOf() + 60_000);

	const freshEntry = await settle(freshID);
	expect(freshEntry.status).toBe('completed');
	expect(await userClient.balance(token2)).toBe(500n);

	/*
	 * A queued exchange whose quote expired while it waited fails without
	 * publishing anything
	 */
	const lpToken2Before = await serverClient.balance(token2);
	const expiredBlock = await computeSwapBlock();
	const expiredID = await server.pipeline.add({
		account: serverAccount,
		block: expiredBlock,
		request: { from: token1.publicKeyString.get(), to: token2.publicKeyString.get(), amount: '100', affinity: 'from' },
		expected: expected,
		quoteExpiresAt: new Date(Date.now() - 1)
	});
	const expiredEntry = await settle(expiredID);
	expect(expiredEntry.status).toBe('failed_permanently');
	expect(expiredEntry.lastError).toMatch(/^Quote expired at /);
	expect(await userClient.block(expiredBlock.hash)).toBeNull();
	expect(await userClient.balance(token2)).toBe(500n);
	expect(await serverClient.balance(token2)).toBe(lpToken2Before);

	/*
	 * A swap that reached the network is reported as completed, even when
	 * its quote has expired by the time the queue looks at it again
	 */
	const publishedBlock = await computeSwapBlock();
	const publishedID = await server.pipeline.add({
		account: serverAccount,
		block: publishedBlock,
		request: { from: token1.publicKeyString.get(), to: token2.publicKeyString.get(), amount: '100', affinity: 'from' },
		expected: expected
	});
	expect((await settle(publishedID)).status).toBe('completed');

	const republishedID = await server.pipeline.add({
		account: serverAccount,
		block: publishedBlock,
		request: { from: token1.publicKeyString.get(), to: token2.publicKeyString.get(), amount: '100', affinity: 'from' },
		expected: expected,
		quoteExpiresAt: new Date(Date.now() - 1)
	});
	expect((await settle(republishedID)).status).toBe('completed');
	expect(await userClient.balance(token2)).toBe(1000n);
}, 60000);
