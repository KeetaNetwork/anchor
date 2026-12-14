import { expect, test } from 'vitest';
import { KeetaNet } from '../../client/index.js';
import { KeetaNetUsernameAnchorHTTPServer } from './server.js';
import type { KeetaAnchorUsernameServerConfig } from './server.js';
import type { KeetaUsernameAnchorUsernameChange, KeetaUsernameAnchorUsernameWithAccount } from './common.js';
import { USERNAME_MAX_LENGTH, USERNAME_CURSOR_MAX_LENGTH, USERNAME_MAX_PAGE_SIZE, Errors, getUsernameClaimSignable, getUsernameReleaseSignable, getUsernameTransferSignable } from './common.js';
import { signRequest } from '../../lib/http-server/request-signing.js';

const DEBUG = false;
const logger = DEBUG ? console : undefined;

test('username server resolves account and nulls', async () => {
	const knownAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		logger: logger,
		usernames: {
			async resolveUsername({ username }) {
				if (username === 'alice') {
					return({ account: knownAccount });
				}

				return(null);
			},
			async resolveAccount({ account }) {
				if (account.comparePublicKey(knownAccount)) {
					return({ username: 'alice' });
				}

				return(null);
			}
		}
	});

	await server.start();

	const baseURL = new URL(server.url);

	const response = await fetch(new URL('/api/resolve/alice', baseURL));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true, account: knownAccount.publicKeyString.get(), username: 'alice' });

	const accountResolutionResponse = await fetch(new URL(`/api/resolve/${encodeURIComponent(knownAccount.publicKeyString.get())}`, baseURL));

	expect(accountResolutionResponse.status).toBe(200);
	expect(await accountResolutionResponse.json()).toEqual({ ok: true, account: knownAccount.publicKeyString.get(), username: 'alice' });

	const unknownResponse = await fetch(new URL('/api/resolve/bob', baseURL));

	expect(unknownResponse.status).toBe(404);

	const unknownAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const unknownAccountResponse = await fetch(new URL(`/api/resolve/${encodeURIComponent(unknownAccount.publicKeyString.get())}`, baseURL));

	expect(unknownAccountResponse.status).toBe(404);
}, 10_000);

test('username server enforces usernamePattern when provided', async () => {
	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernamePattern: '^[a-z]+$',
		usernames: {
			async resolveUsername({ username }) {
				if (username === 'valid') {
					return({
						account: KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0)
					});
				}

				return(null);
			},
			async resolveAccount() {
				return(null);
			}
		}
	});

	await server.start();

	const baseURL = new URL(server.url);

	const invalidResponse = await fetch(new URL('/api/resolve/INVALID123', baseURL));

	expect(invalidResponse.status).toBe(400);
	expect(await invalidResponse.json()).toMatchObject({
		ok: false,
		name: 'KeetaAnchorUserValidationError',
		data: {
			fields: [
				{ path: 'username' }
			]
		}
	});

	const validResponse = await fetch(new URL('/api/resolve/valid', baseURL));

	expect(validResponse.status).toBe(200);
	expect(await validResponse.json()).toMatchObject({ ok: true });

	const metadata = await server.serviceMetadata();
	expect(metadata.usernamePattern).toBe('^[a-z]+$');
}, 10_000);

test('username server enforces default validation rules', async () => {
	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernames: {
			async resolveAccount() { return(null); },
			async resolveUsername() { return(null); }
		}
	});

	await server.start();

	const baseURL = new URL(server.url);

	const invalidCharResponse = await fetch(new URL('/api/resolve/\u6f22', baseURL));

	expect(invalidCharResponse.status).toBe(400);
	expect(await invalidCharResponse.json()).toMatchObject({
		ok: false,
		name: 'KeetaAnchorUserValidationError',
		data: {
			fields: [
				{ path: 'username' }
			]
		}
	});

	const longUsername = 'a'.repeat(USERNAME_MAX_LENGTH + 1);
	const invalidLengthResponse = await fetch(new URL(`/api/resolve/${longUsername}`, baseURL));

	expect(invalidLengthResponse.status).toBe(400);
	expect(await invalidLengthResponse.json()).toMatchObject({
		ok: false,
		name: 'KeetaAnchorUserValidationError',
		data: {
			fields: [
				{ path: 'username' }
			]
		}
	});
}, 10_000);

test('username server accepts a transfer authorization and a release once, and only at the provider they were made for', async () => {
	const transferFromAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const transferToAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	let claimCalls = 0;
	let transferClaimUsername: string | null = null;
	let transferClaimAccountMatched = false;
	let transferClaimFromUserMatched = false;
	let releaseCalls = 0;
	let releaseMatchedAccount = false;

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernames: {
			async resolveUsername() {
				return(null);
			},
			async resolveAccount() {
				return(null);
			},
			async claim(context) {
				claimCalls += 1;
				transferClaimUsername = context.username;
				transferClaimAccountMatched = context.account.comparePublicKey(transferToAccount);
				transferClaimFromUserMatched = !!context.fromUser && context.fromUser.comparePublicKey(transferFromAccount);
				return({ ok: true });
			},
			async releaseUsername({ account }) {
				releaseCalls += 1;
				releaseMatchedAccount = account.comparePublicKey(transferToAccount);
				return({ ok: true });
			}
		}
	});

	await server.start();

	const baseURL = new URL(server.url);
	const username = 'transfer';

	const claimURL = new URL('/api/claim', baseURL);
	const transferSignable = getUsernameTransferSignable({
		username,
		from: transferFromAccount,
		to: transferToAccount
	});
	const transferSigned = await signRequest(transferFromAccount.assertAccount(), { method: 'POST', url: claimURL }, transferSignable);

	const claimPayload = {
		username,
		account: transferToAccount,
		transfer: {
			from: transferFromAccount,
			signed: transferSigned
		}
	};

	async function postClaim(transferSignedField: typeof transferSigned, tamper = false) {
		const body = {
			username,
			account: transferToAccount.publicKeyString.get(),
			transfer: {
				from: transferFromAccount.publicKeyString.get(),
				signed: transferSignedField
			}
		};
		const signed = await signRequest(transferToAccount.assertAccount(), { method: 'POST', url: claimURL, body }, getUsernameClaimSignable({ ...claimPayload, transfer: { ...claimPayload.transfer, signed: transferSignedField }}));

		return(await fetch(claimURL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify({ ...body, signed: tamper ? { ...signed, signature: 'invalid-signature' } : signed })
		}));
	}

	/*
	 * A transfer authorization made for another provider is refused here
	 */
	const otherProviderTransfer = await signRequest(transferFromAccount.assertAccount(), { method: 'POST', url: new URL('https://usernames.example.com/api/claim') }, transferSignable);
	const otherProviderResponse = await postClaim(otherProviderTransfer);
	expect(otherProviderResponse.status).toBeGreaterThanOrEqual(400);
	expect(claimCalls).toBe(0);

	const claimResponse = await postClaim(transferSigned);

	expect(claimResponse.status).toBe(200);
	expect(await claimResponse.json()).toEqual({ ok: true });
	expect(claimCalls).toBe(1);
	expect(transferClaimUsername).toBe(username);
	expect(transferClaimAccountMatched).toBe(true);
	expect(transferClaimFromUserMatched).toBe(true);

	/*
	 * The transfer authorization is spent, even inside a freshly signed claim
	 */
	const reusedTransferResponse = await postClaim(transferSigned);
	expect(reusedTransferResponse.status).toBeGreaterThanOrEqual(400);
	expect(claimCalls).toBe(1);

	const invalidClaimResponse = await postClaim(await signRequest(transferFromAccount.assertAccount(), { method: 'POST', url: claimURL }, transferSignable), true);
	expect(invalidClaimResponse.status).toBeGreaterThanOrEqual(400);
	expect(invalidClaimResponse.status).toBeLessThan(600);
	expect(claimCalls).toBe(1);

	const releaseURL = new URL('/api/release', baseURL);
	const releaseBody = { account: transferToAccount.publicKeyString.get() };
	const releaseSigned = await signRequest(transferToAccount.assertAccount(), { method: 'POST', url: releaseURL, body: releaseBody }, getUsernameReleaseSignable({ account: transferToAccount }));

	const releaseResponse = await fetch(releaseURL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({ ...releaseBody, signed: releaseSigned })
	});

	expect(releaseResponse.status).toBe(200);
	expect(await releaseResponse.json()).toEqual({ ok: true });
	expect(releaseCalls).toBe(1);
	expect(releaseMatchedAccount).toBe(true);

	/*
	 * Replaying the captured release is refused
	 */
	const replayedReleaseResponse = await fetch(releaseURL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({ ...releaseBody, signed: releaseSigned })
	});
	expect(replayedReleaseResponse.status).toBeGreaterThanOrEqual(400);
	expect(releaseCalls).toBe(1);

	const invalidReleaseResponse = await fetch(new URL('/api/release', baseURL), {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json'
		},
		body: JSON.stringify({
			account: transferToAccount.publicKeyString.get(),
			signed: {
				...releaseSigned,
				signature: 'invalid-signature'
			}
		})
	});

	expect(invalidReleaseResponse.status).toBeGreaterThanOrEqual(400);
	expect(invalidReleaseResponse.status).toBeLessThan(600);
	expect(releaseCalls).toBe(1);
}, 10_000);

test('username server metadata exposes unencoded resolve URI template', async () => {
	await using server = new KeetaNetUsernameAnchorHTTPServer({
		url: 'https://usernames.example.com',
		usernames: {
			async resolveUsername() {
				return(null);
			},
			async resolveAccount() {
				return(null);
			}
		}
	});

	await server.start();

	const metadata = await server.serviceMetadata();
	expect(metadata.operations.resolve).toContain('{toResolve}');
}, 10_000);

const resolveNothing: Pick<KeetaAnchorUsernameServerConfig['usernames'], 'resolveUsername' | 'resolveAccount'> = {
	async resolveUsername() { return(null); },
	async resolveAccount() { return(null); }
};

test('username server offers list and changes only when both handlers are set', async () => {
	await using server = new KeetaNetUsernameAnchorHTTPServer({ usernames: { ...resolveNothing }});
	await server.start();

	expect((await fetch(new URL('/api/list', server.url))).status).toBe(404);
	expect((await fetch(new URL('/api/changes', server.url))).status).toBe(404);

	const metadata = await server.serviceMetadata();
	expect(metadata.operations.list).toBeUndefined();
	expect(metadata.operations.changes).toBeUndefined();

	// @ts-expect-error Testing runtime rejection of a lone list handler
	expect(() => new KeetaNetUsernameAnchorHTTPServer({ usernames: { ...resolveNothing, async list() { return({ results: [] }); } }})).toThrow();
	// @ts-expect-error Testing runtime rejection of a lone changes handler
	expect(() => new KeetaNetUsernameAnchorHTTPServer({ usernames: { ...resolveNothing, async changes() { return({ changes: [], nextCursor: 'c' }); } }})).toThrow();
}, 10_000);

test('username server list and changes pass cursor and limit through and return pages', async () => {
	const alice = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const inputs: { cursor?: string; limit: number; }[] = [];

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernames: {
			...resolveNothing,
			async list(input) {
				inputs.push(input);

				/* The handler returns `changesCursor` on every page. The server sends it on the first page only. */
				return({ results: [{ username: 'alice', account: alice }], nextCursor: 'alice', changesCursor: 'changes-start' });
			},
			async changes(input) {
				inputs.push(input);

				return({
					changes: [
						{ id: '1', timestamp: '2026-01-01T00:00:00.000Z', username: 'alice', type: 'claim', account: alice },
						{ id: '2', timestamp: '2026-01-01T00:00:01.000Z', username: 'alice', type: 'release' }
					],
					nextCursor: 'changes-next'
				});
			}
		}
	});

	await server.start();

	const metadata = await server.serviceMetadata();
	expect(metadata.operations.list).toEqual({ url: new URL('/api/list', server.url).toString() });
	expect(metadata.operations.changes).toEqual({ url: new URL('/api/changes', server.url).toString() });

	async function get(path: string) {
		const response = await fetch(new URL(path, server.url));
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');

		const body: unknown = await response.json();
		return({ body, input: inputs.at(-1) });
	}

	const results = [{ username: 'alice', account: alice.publicKeyString.get() }];
	expect(await get('/api/list')).toEqual({
		body: { ok: true, results, nextCursor: 'alice', changesCursor: 'changes-start' },
		input: { limit: USERNAME_MAX_PAGE_SIZE }
	});
	expect(await get('/api/list?cursor=aaron&limit=2')).toEqual({
		body: { ok: true, results, nextCursor: 'alice' },
		input: { cursor: 'aaron', limit: 2 }
	});
	expect(await get('/api/changes?cursor=changes-start&limit=007')).toEqual({
		body: {
			ok: true,
			changes: [
				{ id: '1', timestamp: '2026-01-01T00:00:00.000Z', username: 'alice', type: 'claim', account: alice.publicKeyString.get() },
				{ id: '2', timestamp: '2026-01-01T00:00:01.000Z', username: 'alice', type: 'release' }
			],
			nextCursor: 'changes-next'
		},
		input: { cursor: 'changes-start', limit: 7 }
	});

	/* A larger limit is lowered to the maximum. A cursor of the maximum length is accepted. */
	const longestCursor = 'a'.repeat(USERNAME_CURSOR_MAX_LENGTH);
	for (const route of ['list', 'changes']) {
		expect((await get(`/api/${route}?cursor=${longestCursor}&limit=1000000`)).input).toEqual({ cursor: longestCursor, limit: USERNAME_MAX_PAGE_SIZE });
	}
}, 10_000);

test('username server rejects invalid cursor and limit parameters', async () => {
	let handlerCalls = 0;

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernames: {
			...resolveNothing,
			async list() {
				handlerCalls += 1;
				return({ results: [], changesCursor: 'c' });
			},
			async changes() {
				handlerCalls += 1;
				return({ changes: [], nextCursor: 'c' });
			}
		}
	});

	await server.start();

	const longCursor = 'b'.repeat(USERNAME_CURSOR_MAX_LENGTH + 1);
	const invalidQueries = ['limit=0', 'limit=-1', 'limit=1.5', 'limit=1e3', 'limit=', 'limit=ten', 'cursor=', `cursor=${longCursor}`];

	for (const route of ['list', 'changes']) {
		for (const query of invalidQueries) {
			const response = await fetch(new URL(`/api/${route}?${query}`, server.url));
			const body = await response.text();

			expect(response.status).toBe(400);
			expect(JSON.parse(body)).toMatchObject({
				ok: false,
				name: 'KeetaAnchorUserValidationError',
				data: { fields: [{ path: query.split('=')[0] }] }
			});

			/* A cursor is opaque and can be long. It is not echoed back. */
			expect(body).not.toContain(longCursor);
		}
	}

	expect(handlerCalls).toBe(0);
}, 10_000);

test('username server refuses invalid list and changes handler output', async () => {
	const account = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const twoResults: KeetaUsernameAnchorUsernameWithAccount[] = [{ username: 'alice', account }, { username: 'bob', account }];
	const aliceRelease: KeetaUsernameAnchorUsernameChange = { id: '1', timestamp: '2026-01-01T00:00:00.000Z', username: 'alice', type: 'release' };
	const twoChanges: KeetaUsernameAnchorUsernameChange[] = [aliceRelease, { ...aliceRelease, id: '2', username: 'bob' }];
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const unknownType = { ...aliceRelease, type: 'transfer' } as unknown as KeetaUsernameAnchorUsernameChange;

	let listOutput: Awaited<ReturnType<NonNullable<KeetaAnchorUsernameServerConfig['usernames']['list']>>> = { results: [] };
	let changesOutput: Awaited<ReturnType<NonNullable<KeetaAnchorUsernameServerConfig['usernames']['changes']>>> = { changes: [], nextCursor: 'c' };

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		usernames: {
			...resolveNothing,
			async list() {
				return(listOutput);
			},
			async changes() {
				return(changesOutput);
			}
		}
	});

	await server.start();

	const baseURL = new URL(server.url);

	const listCases: { query: string; output: typeof listOutput; }[] = [
		{ query: 'limit=1', output: { results: twoResults, changesCursor: 'c' }},
		{ query: '', output: { results: [] }},
		{ query: '', output: { results: [], changesCursor: 'c', nextCursor: '' }},
		{ query: '', output: { results: [], changesCursor: 'a'.repeat(USERNAME_CURSOR_MAX_LENGTH + 1) }},
		{ query: 'cursor=x', output: { results: [], nextCursor: 'x' }}
	];

	for (const { query, output } of listCases) {
		listOutput = output;
		const response = await fetch(new URL(`/api/list?${query}`, baseURL));
		expect(response.status).toBe(500);
	}

	const changesCases: { query: string; output: typeof changesOutput; }[] = [
		{ query: 'limit=1', output: { changes: twoChanges, nextCursor: 'c' }},
		{ query: '', output: { changes: [], nextCursor: '' }},
		{ query: '', output: { changes: [unknownType], nextCursor: 'c' }},
		{ query: 'cursor=c', output: { changes: [aliceRelease], nextCursor: 'c' }}
	];

	for (const { query, output } of changesCases) {
		changesOutput = output;
		const response = await fetch(new URL(`/api/changes?${query}`, baseURL));
		expect(response.status).toBe(500);
	}

	/* The same handlers are accepted once their output is valid */
	listOutput = { results: twoResults, changesCursor: 'c' };
	changesOutput = { changes: twoChanges, nextCursor: 'c' };
	expect((await fetch(new URL('/api/list?limit=2', baseURL))).status).toBe(200);
	expect((await fetch(new URL('/api/changes?limit=2', baseURL))).status).toBe(200);

	/* An empty page may return the requested cursor. It means nothing is new yet. */
	changesOutput = { changes: [], nextCursor: 'c' };
	expect((await fetch(new URL('/api/changes?cursor=c', baseURL))).status).toBe(200);
}, 10_000);

test('username server answers an expired cursor with 410', async () => {
	async function expired(): Promise<never> {
		throw(new Errors.CursorExpired());
	}

	await using server = new KeetaNetUsernameAnchorHTTPServer({ usernames: { ...resolveNothing, list: expired, changes: expired }});
	await server.start();

	for (const route of ['list', 'changes']) {
		const response = await fetch(new URL(`/api/${route}?cursor=gone`, server.url));
		expect(response.status).toBe(410);
		expect(await response.json()).toMatchObject({ ok: false, name: 'KeetaUsernameAnchorCursorExpiredError' });
	}
}, 10_000);
