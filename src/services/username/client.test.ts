import { expect, test, vi } from 'vitest';
import { KeetaNet } from '../../client/index.js';
import type { KeetaUsernameAnchorUsernameWithAccountAndProvider } from './client.js';
import KeetaUsernameAnchorClient from './client.js';
import { KeetaNetUsernameAnchorHTTPServer } from './server.js';
import type { KeetaUsernameAnchorUsernameWithAccount, KeetaUsernameAnchorSearchRequestParameters, KeetaUsernameAnchorUsernameChange, KeetaUsernameAnchorPageRequestParameters } from './common.js';
import { formatGloballyIdentifiableUsername, Errors, USERNAME_MAX_LENGTH, USERNAME_CURSOR_MAX_LENGTH } from './common.js';
import { createNodeAndClient } from '../../lib/utils/tests/node.js';
import { buildCert, buildChain } from '../../lib/utils/tests/certificates.js';
import { KeetaAnchorUserValidationError } from '../../lib/error.js';
import { KeetaAnchorCertificateRequiredError } from '../../lib/error.js';
import Resolver from '../../lib/resolver.js';

const DEBUG = false;
const logger = DEBUG ? console : undefined;
type AccountInstance = InstanceType<typeof KeetaNet.lib.Account>;

function asNonNull<T>(value: T): NonNullable<T> {
	if (value === null || value === undefined) {
		throw(new Error('Value is null or undefined'));
	}

	return(value);
}

function compareResolveResult(result: { account: string | AccountInstance; username: string; }, expected: KeetaUsernameAnchorUsernameWithAccount) {
	return(result.username === expected.username && KeetaNet.lib.Account.toAccount(result.account).comparePublicKey(expected.account));
}

function sortSerializeUsernameResultArray(arr: KeetaUsernameAnchorUsernameWithAccountAndProvider[]) {
	const retval = [...arr]
		.sort(function(a, b) {
			return(a.username.localeCompare(b.username));
		})
		.map(function(item) {
			return({
				...item,
				account: KeetaNet.lib.Account.toPublicKeyString(item.account)
			})
		});

	return(retval);
}

test('username client resolves accounts through resolver', async () => {
	const providerAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(providerAccount);
	const client = nodeAndClient.userClient;

	const providerID = 'username-provider-1';
	const secondaryProviderID = 'username-provider-2';
	const mappedAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const secondaryMappedAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const aliceUsername = 'alice';
	const davidUsername = 'david';
	const transferUsernameKey = 'dave';
	const transferUsername = formatGloballyIdentifiableUsername(transferUsernameKey, providerID);
	const claimantAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const charlieAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const transferFromAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const transferRecipientAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const assignedAccounts = new Map<string, AccountInstance>();
	let transferClaimUsername: string | null = null;
	let transferClaimAccountMatched = false;
	let transferClaimFromUserMatched = false;
	let releaseInvocations = 0;
	let releaseMatchedAccount = false;
	const secondaryAssignedAccounts = new Map<string, AccountInstance>();
	secondaryAssignedAccounts.set('eve', secondaryMappedAccount);

	function sharedSearchHandler(request: KeetaUsernameAnchorSearchRequestParameters, accountsMap: Map<string, AccountInstance>) {
		const results: KeetaUsernameAnchorUsernameWithAccount[] = [];
		for (const [username, account] of accountsMap.entries()) {
			if (username.toLowerCase().includes(request.search.toLowerCase())) {
				results.push({ username, account });
			}
		}

		return({ results });
	}

	await using primaryServer = new KeetaNetUsernameAnchorHTTPServer({
		logger: logger,
		usernamePattern: '^[a-z]+$',
		usernames: {
			async resolveUsername({ username }) {
				const account = assignedAccounts.get(username);
				if (account) {
					return({ account });
				}

				return(null);
			},
			async resolveAccount({ account }) {
				for (const [username, assignedAccount] of assignedAccounts.entries()) {
					if (assignedAccount.comparePublicKey(account)) {
						return({ username });
					}
				}

				return(null);
			},
			async claim({ username, account, fromUser }) {
				const existing = assignedAccounts.get(username);
				if (existing) {
					if (!fromUser || !existing.comparePublicKey(fromUser)) {
						return({ ok: false, taken: true });
					}
				}

				assignedAccounts.set(username, account);
				if (username === transferUsernameKey) {
					transferClaimUsername = username;
					transferClaimAccountMatched = account.comparePublicKey(transferRecipientAccount);
					transferClaimFromUserMatched = !!fromUser && fromUser.comparePublicKey(transferFromAccount);
				}
				return({ ok: true });
			},
			async releaseUsername({ account }) {
				releaseInvocations += 1;
				releaseMatchedAccount = account.comparePublicKey(charlieAccount);
				let removed = false;
				for (const [username, assignedAccount] of assignedAccounts.entries()) {
					if (assignedAccount.comparePublicKey(account)) {
						assignedAccounts.delete(username);
						removed = true;
					}
				}

				if (!removed) {
					return({ ok: false });
				}

				return({ ok: true });
			},
			async search(request) {
				return(sharedSearchHandler(request, assignedAccounts));
			}
		}
	});

	await using secondaryServer = new KeetaNetUsernameAnchorHTTPServer({
		logger: logger,
		usernames: {
			async resolveUsername({ username }) {
				const account = secondaryAssignedAccounts.get(username);
				if (account) {
					return({ account });
				}

				return(null);
			},
			async resolveAccount({ account }) {
				for (const [username, assignedAccount] of secondaryAssignedAccounts.entries()) {
					if (assignedAccount.comparePublicKey(account)) {
						return({ username });
					}
				}

				return(null);
			},
			async search(request) {
				return(sharedSearchHandler(request, secondaryAssignedAccounts));
			}
		}
	});

	await primaryServer.start();
	await secondaryServer.start();

	await client.setInfo({
		description: 'Username Provider',
		name: 'USER',
		metadata: Resolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {},
			services: {
				username: {
					[providerID]: await primaryServer.serviceMetadata(),
					[secondaryProviderID]: await secondaryServer.serviceMetadata()
				}
			}
		})
	});

	const usernameClient = new KeetaUsernameAnchorClient(client, {
		root: providerAccount,
		signer: claimantAccount,
		account: claimantAccount,
		logger: logger
	});

	const provider = asNonNull(await usernameClient.getProvider(providerID));
	const secondaryProvider = asNonNull(await usernameClient.getProvider(secondaryProviderID));

	/* Neither server offers list and changes */
	await expect(secondaryProvider.listUsernames()).rejects.toThrow(/does not support list operation/);
	await expect(secondaryProvider.getUsernameChanges()).rejects.toThrow(/does not support changes operation/);

	for (const username of [aliceUsername, davidUsername, transferUsername]) {
		expect(await usernameClient.search({ search: username })).toEqual({ results: [] });

		for (const usingProvider of [provider, secondaryProvider]) {
			expect(await usingProvider.resolve(aliceUsername)).toBeNull();
			expect(await usingProvider.resolve(aliceUsername)).toBeNull();
		}
	}

	await provider.claimUsername(aliceUsername, { account: mappedAccount });
	await provider.claimUsername(transferUsernameKey, { account: transferFromAccount });

	const resolvedAccount = asNonNull(await usernameClient.resolve(formatGloballyIdentifiableUsername(aliceUsername, providerID)));
	expect(compareResolveResult(resolvedAccount, { account: mappedAccount, username: 'alice' })).toBe(true);

	const providerAccountResolution = asNonNull(await provider.resolve(mappedAccount));
	expect(compareResolveResult(providerAccountResolution, { account: mappedAccount, username: 'alice' })).toBe(true);

	const secondaryAccountResolution = asNonNull(await secondaryProvider.resolve(secondaryMappedAccount));
	expect(compareResolveResult(secondaryAccountResolution, { account: secondaryMappedAccount, username: 'eve' })).toBe(true);

	expect(provider.isUsernameValid('alice')).toBe(true);
	expect(secondaryProvider.isUsernameValid('alice')).toBe(true);

	for (const [username, shouldFailBoth] of [
		['Alice', false],
		['\u6f22', true],
		['a'.repeat(USERNAME_MAX_LENGTH + 1), true]
	] as const) {
		for (const [usingProvider, isStrictProvider] of [[provider, true], [secondaryProvider, false]] as const) {
			const globallyIdentifiableUsername = formatGloballyIdentifiableUsername(username, String(usingProvider.providerID));
			const incorrectGloballyIdentifiableUsername = formatGloballyIdentifiableUsername(username, 'invalid');

			const isValid = usingProvider.isUsernameValid(username);

			let shouldPass;
			if (isStrictProvider) {
				shouldPass = false;
			} else {
				shouldPass = !shouldFailBoth;
			}
			expect(isValid).toBe(shouldPass);

			await expect(async () => {
				await usingProvider.claimUsername(incorrectGloballyIdentifiableUsername);
			}).rejects.toThrow();

			if (isValid) {
				expect(await usingProvider.resolve(username)).toEqual(null);
				expect(await usingProvider.search({ search: username })).toEqual({ results: [] });
			} else {
				await expect(async () => {
					await usingProvider.resolve(globallyIdentifiableUsername);
				}).rejects.toBeInstanceOf(KeetaAnchorUserValidationError);

				await expect(async () => {
					await usingProvider.search({ search: username });
				}).rejects.toBeInstanceOf(KeetaAnchorUserValidationError);

				await expect(async () => {
					await usingProvider.claimUsername(globallyIdentifiableUsername);
				}).rejects.toBeInstanceOf(KeetaAnchorUserValidationError);
			}
		}
	}

	const globalSearchAlice = asNonNull(await usernameClient.resolveMulti('alice'));
	const globalSearchAliceResult = asNonNull(globalSearchAlice[provider.providerID]);
	expect(globalSearchAliceResult.account.publicKeyString.get()).toBe(mappedAccount.publicKeyString.get());
	expect(globalSearchAliceResult.username).toBe('alice');

	const globalSearchAliceIdentifier = await usernameClient.resolveMulti(aliceUsername);
	expect(globalSearchAliceIdentifier).not.toBeNull();
	if (!globalSearchAliceIdentifier) {
		throw(new Error('expected global search to find alice by identifier'));
	}
	const globalSearchAliceIdentifierResult = asNonNull(globalSearchAliceIdentifier[provider.providerID]);
	expect(compareResolveResult(globalSearchAliceIdentifierResult, { account: mappedAccount, username: aliceUsername })).toBe(true);

	const accountSearchExisting = asNonNull(await usernameClient.resolveMulti(secondaryMappedAccount));
	const accountSearchExistingResult = asNonNull(accountSearchExisting[secondaryProvider.providerID]);
	expect(compareResolveResult(accountSearchExistingResult, { account: secondaryMappedAccount, username: 'eve' })).toBe(true);

	const randomAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	expect(await usernameClient.resolveMulti('unknown-user')).toBeNull();
	expect(await usernameClient.resolveMulti(randomAccount)).toBeNull();
	expect(await usernameClient.resolveMulti(claimantAccount)).toBeNull();
	expect(await usernameClient.resolveMulti('alice', { providerIDs: ['invalid-provider'] })).toBeNull();

	expect(await usernameClient.resolve(formatGloballyIdentifiableUsername(davidUsername, providerID))).toBeNull();
	expect(await usernameClient.resolveMulti(davidUsername)).toBeNull();

	expect(await usernameClient.claimUsername(formatGloballyIdentifiableUsername(davidUsername, providerID))).toBe(true);

	const transferSignedField = await usernameClient.signUsernameTransfer({
		providerID,
		username: transferUsernameKey,
		to: transferRecipientAccount
	}, transferFromAccount);

	expect(await usernameClient.claimUsername(transferUsername, {
		account: transferRecipientAccount,
		transfer: {
			from: transferFromAccount,
			signed: transferSignedField
		}
	})).toBe(true);

	expect(transferClaimUsername).toBe(transferUsernameKey);
	expect(transferClaimAccountMatched).toBe(true);
	expect(transferClaimFromUserMatched).toBe(true);

	const transferResolution = asNonNull(await usernameClient.resolve(transferUsername));
	expect(compareResolveResult(transferResolution, { account: transferRecipientAccount, username: transferUsernameKey })).toBe(true);

	const transferSearch = asNonNull(await usernameClient.resolveMulti(transferRecipientAccount));
	const transferSearchResult = asNonNull(transferSearch[provider.providerID]);
	expect(compareResolveResult(transferSearchResult, { account: transferRecipientAccount, username: transferUsernameKey })).toBe(true);

	const charlieUsername = formatGloballyIdentifiableUsername('charlie', providerID);
	expect(await usernameClient.claimUsername(charlieUsername, { account: charlieAccount })).toBe(true);

	const charlieResolution = asNonNull(await usernameClient.resolve(charlieUsername));
	expect(compareResolveResult(charlieResolution, { account: charlieAccount, username: 'charlie' })).toBe(true);

	const searchAfterCharlieClaim = asNonNull(await usernameClient.resolveMulti(charlieUsername));
	const searchAfterCharlieClaimResult = asNonNull(searchAfterCharlieClaim[provider.providerID]);
	expect(compareResolveResult(searchAfterCharlieClaimResult, { account: charlieAccount, username: 'charlie' })).toBe(true);

	expect(await provider.releaseUsername({ account: charlieAccount })).toBe(true);
	expect(releaseInvocations).toBe(1);
	expect(releaseMatchedAccount).toBe(true);

	expect(await usernameClient.resolve(charlieUsername)).toBeNull();
	expect(await usernameClient.resolveMulti(charlieUsername)).toBeNull();
	expect(await usernameClient.resolveMulti(charlieAccount)).toBeNull();
	expect(assignedAccounts.has('charlie')).toBe(false);

	const resolvedAfterClaim = asNonNull(await usernameClient.resolve(formatGloballyIdentifiableUsername(davidUsername, providerID)));
	expect(compareResolveResult(resolvedAfterClaim, { account: claimantAccount, username: davidUsername })).toBe(true);

	const searchAfterClaim = asNonNull(await usernameClient.resolveMulti(davidUsername));
	const searchAfterClaimResult = asNonNull(searchAfterClaim[provider.providerID]);
	expect(compareResolveResult(searchAfterClaimResult, { account: claimantAccount, username: davidUsername })).toBe(true);

	const accountSearchAfterClaim = asNonNull(await usernameClient.resolveMulti(claimantAccount));
	const accountSearchAfterClaimResult = asNonNull(accountSearchAfterClaim[provider.providerID]);
	expect(compareResolveResult(accountSearchAfterClaimResult, { account: claimantAccount, username: davidUsername })).toBe(true);

	await expect(async () => {
		await usernameClient.resolve(formatGloballyIdentifiableUsername('carol', 'unknown-provider'));
	}).rejects.toThrow(/not found/);

	const error = await usernameClient.claimUsername(formatGloballyIdentifiableUsername(aliceUsername, providerID)).catch((err: unknown) => err);
	if (!(error instanceof Errors.UsernameAlreadyTaken)) {
		expect(error).toBeInstanceOf(Errors.UsernameAlreadyTaken);
		throw(new Error('invalid error type'));
	}
	expect(error.username).toBe('alice');

	{
		// Search tests

		const tests: { search: string; resultsByProvider: [ string[], string[] ] }[] = [
			{ search: 'ryan', resultsByProvider: [ [], [] ] },
			{ search: 'al', resultsByProvider: [ [ aliceUsername ], [] ] },
			{ search: 'e', resultsByProvider: [ [ 'dave', aliceUsername ], ['eve'] ] },
			{ search: 'da', resultsByProvider: [ [ 'dave', 'david' ], [] ] }
		];

		for (const { search, resultsByProvider } of tests) {
			const provider0Results: KeetaUsernameAnchorUsernameWithAccountAndProvider[] = resultsByProvider[0].map(function(username) {
				return({
					username,
					providerID: provider.providerID,
					account: asNonNull(assignedAccounts.get(username)),
					globallyIdentifiableUsername: formatGloballyIdentifiableUsername(username, String(provider.providerID))
				});
			})

			const provider1Results: KeetaUsernameAnchorUsernameWithAccountAndProvider[] = resultsByProvider[1].map(function(username) {
				return({
					username,
					providerID: secondaryProvider.providerID,
					account: asNonNull(secondaryAssignedAccounts.get(username)),
					globallyIdentifiableUsername: formatGloballyIdentifiableUsername(username, String(secondaryProvider.providerID))
				});
			});

			// Joined search
			const joinedGlobalSearch = asNonNull(await usernameClient.search({ search }, 'joined'));

			// Ensure joined is the default return type
			expect(await usernameClient.search({ search })).toEqual(joinedGlobalSearch);

			expect(sortSerializeUsernameResultArray(joinedGlobalSearch.results)).toEqual(sortSerializeUsernameResultArray([ ...provider0Results, ...provider1Results ]));

			// separate search
			const searchWithSeparateField = asNonNull(await usernameClient.search({ search }, 'separate'));
			for (const [ usingProvider, expectedResults ] of [[ provider, provider0Results ], [ secondaryProvider, provider1Results ]] as const) {
				const rootClientResult = asNonNull(await usernameClient.search({ search }, 'joined', { providerIDs: [ String(usingProvider.providerID) ] }));
				const rootClientSerialized = sortSerializeUsernameResultArray(rootClientResult.results);

				expect(rootClientSerialized).toEqual(sortSerializeUsernameResultArray(expectedResults));

				expect(sortSerializeUsernameResultArray(asNonNull(await usingProvider.search({ search })).results)).toEqual(rootClientSerialized);

				const providerResult = sortSerializeUsernameResultArray(asNonNull(searchWithSeparateField[usingProvider.providerID]).results);
				expect(providerResult).toEqual(rootClientSerialized);

			}
		}
	}
}, 20_000);

test('username client lists usernames and follows changes page by page', async () => {
	const providerAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(providerAccount);
	const client = nodeAndClient.userClient;

	const providerID = 'username-provider-paged';
	const aliceAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const bobAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const changeLog: KeetaUsernameAnchorUsernameChange[] = [
		{ id: '1', timestamp: '2026-01-01T00:00:00.000Z', username: 'alice', type: 'claim', account: aliceAccount },
		{ id: '2', timestamp: '2026-01-01T00:00:01.000Z', username: 'alice', type: 'release' }
	];
	const listInputs: KeetaUsernameAnchorPageRequestParameters[] = [];

	await using server = new KeetaNetUsernameAnchorHTTPServer({
		logger: logger,
		usernamePattern: '^[a-z]+$',
		usernames: {
			async resolveUsername() { return(null); },
			async resolveAccount() { return(null); },
			async list(input) {
				listInputs.push(input);
				if (input.cursor === undefined) {
					return({ results: [{ username: 'alice', account: aliceAccount }, { username: 'bob', account: bobAccount }], nextCursor: 'bob', changesCursor: '0' });
				}

				return({ results: [{ username: 'carol', account: bobAccount }] });
			},
			async changes({ cursor }) {
				if (cursor === 'expired') {
					throw(new Errors.CursorExpired());
				}

				return({ changes: cursor === '0' ? changeLog : [], nextCursor: '2' });
			}
		}
	});

	await server.start();

	await client.setInfo({
		description: 'Username Provider',
		name: 'USER',
		metadata: Resolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {},
			services: { username: { [providerID]: await server.serviceMetadata() }}
		})
	});

	const usernameClient = new KeetaUsernameAnchorClient(client, { root: providerAccount, logger: logger });
	const provider = asNonNull(await usernameClient.getProvider(providerID));

	const firstPage = await provider.listUsernames({ limit: 2 });
	expect(firstPage.results.map(function(entry) {
		return([entry.username, entry.account.publicKeyString.get(), entry.providerID, entry.globallyIdentifiableUsername]);
	})).toEqual([
		['alice', aliceAccount.publicKeyString.get(), provider.providerID, formatGloballyIdentifiableUsername('alice', providerID)],
		['bob', bobAccount.publicKeyString.get(), provider.providerID, formatGloballyIdentifiableUsername('bob', providerID)]
	]);
	expect(firstPage.nextCursor).toBe('bob');
	expect(firstPage.changesCursor).toBe('0');

	const lastPage = await provider.listUsernames({ cursor: asNonNull(firstPage.nextCursor), limit: 2 });
	expect(lastPage.results.map(function(entry) {
		return(entry.username);
	})).toEqual(['carol']);
	expect(lastPage).not.toHaveProperty('nextCursor');
	expect(lastPage).not.toHaveProperty('changesCursor');
	expect(listInputs).toEqual([{ limit: 2 }, { cursor: 'bob', limit: 2 }]);

	/*
	 * Continue from changesCursor of the list, then poll with nothing new
	 */
	const changesPage = await provider.getUsernameChanges({ cursor: asNonNull(firstPage.changesCursor) });
	const [claim, release] = changesPage.changes;
	if (changesPage.changes.length !== 2 || claim?.type !== 'claim' || release?.type !== 'release') {
		throw(new Error('expected a claim and a release'));
	}
	expect(claim.account.comparePublicKey(aliceAccount)).toBe(true);
	expect(claim.globallyIdentifiableUsername).toBe(formatGloballyIdentifiableUsername('alice', providerID));
	expect(release).not.toHaveProperty('account');
	expect(changesPage.nextCursor).toBe('2');

	expect(await provider.getUsernameChanges({ cursor: changesPage.nextCursor })).toEqual({ changes: [], nextCursor: '2' });
	await expect(provider.getUsernameChanges({ cursor: 'expired' })).rejects.toBeInstanceOf(Errors.CursorExpired);

	/*
	 * Invalid parameters are refused before a request is sent
	 */
	const invalidParameters: KeetaUsernameAnchorPageRequestParameters[] = [
		{ limit: 0 },
		{ cursor: '' },
		{ cursor: 'a'.repeat(USERNAME_CURSOR_MAX_LENGTH + 1) },
		// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
		{ cursor: 5 } as unknown as KeetaUsernameAnchorPageRequestParameters
	];
	const fetchSpy = vi.spyOn(globalThis, 'fetch');
	/* Only requests to the provider count, the node may be fetched from as well */
	function providerRequests() {
		return(fetchSpy.mock.calls.filter(function([input]) {
			return((input instanceof Request ? input.url : input.toString()).startsWith(server.url));
		}));
	}
	try {
		for (const parameters of invalidParameters) {
			await expect(provider.listUsernames(parameters)).rejects.toBeInstanceOf(KeetaAnchorUserValidationError);
			await expect(provider.getUsernameChanges(parameters)).rejects.toBeInstanceOf(KeetaAnchorUserValidationError);
		}
		expect(providerRequests()).toHaveLength(0);

		await provider.listUsernames();
		expect(providerRequests()).toHaveLength(1);
	} finally {
		fetchSpy.mockRestore();
	}
}, 20_000);

test('username client refuses invalid list and changes responses', async () => {
	const providerAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	await using nodeAndClient = await createNodeAndClient(providerAccount);
	const client = nodeAndClient.userClient;

	/* No server: the fetch spy below answers the list and changes URLs */
	const providerID = 'username-provider-checked';
	const baseURL = 'https://usernames.example.com/api';
	const operations = { resolve: `${baseURL}/resolve/{toResolve}`, list: `${baseURL}/list`, changes: `${baseURL}/changes` };
	await client.setInfo({
		description: 'Username Provider',
		name: 'USER',
		metadata: Resolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {},
			services: { username: { [providerID]: { operations, usernamePattern: '^[a-z]+$' }}}
		})
	});

	const usernameClient = new KeetaUsernameAnchorClient(client, { root: providerAccount, logger: logger });
	const provider = asNonNull(await usernameClient.getProvider(providerID));

	const holder = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0).publicKeyString.get();
	/* A character in the middle of the key changed, so its checksum fails */
	const middle = Math.floor(holder.length / 2);
	const brokenHolder = holder.slice(0, middle) + (holder[middle] === 'a' ? 'b' : 'a') + holder.slice(middle + 1);
	const alice = { username: 'alice', account: holder };
	const claim = { id: '1', timestamp: '2026-01-01T00:00:00.000Z', username: 'alice', type: 'claim', account: holder };

	/* The provider's URLs answer with the body under test, other requests pass through */
	let responseBody: unknown = {};
	const realFetch = globalThis.fetch;
	const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async function(input, init) {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		if (url.origin === 'https://usernames.example.com') {
			return(new Response(JSON.stringify(responseBody), { headers: { 'Content-Type': 'application/json' }}));
		}

		return(await realFetch(input, init));
	});

	try {
		const invalidResponses: { operation: 'list' | 'changes'; body: unknown; parameters?: KeetaUsernameAnchorPageRequestParameters; reason?: RegExp | typeof KeetaAnchorUserValidationError; }[] = [
			{ operation: 'list', body: { ok: true }, reason: /Invalid response from username provider list endpoint/ },
			{ operation: 'list', body: { ok: true, results: [{ ...alice, username: 'Alice' }], changesCursor: 'c' }, reason: KeetaAnchorUserValidationError },
			{ operation: 'list', body: { ok: true, results: [{ ...alice, account: brokenHolder }], changesCursor: 'c' }},
			{ operation: 'list', body: { ok: true, results: [], nextCursor: '', changesCursor: 'c' }, reason: /Invalid nextCursor/ },
			{ operation: 'list', body: { ok: true, results: [], changesCursor: 'a'.repeat(USERNAME_CURSOR_MAX_LENGTH + 1) }, reason: /Invalid changesCursor/ },
			{ operation: 'list', body: { ok: true, results: [] }, reason: /Invalid changesCursor/ },
			{ operation: 'list', body: { ok: true, results: [alice, alice], changesCursor: 'c' }, parameters: { limit: 1 }, reason: /more results than the limit/ },
			{ operation: 'list', body: { ok: true, results: [], nextCursor: 'x' }, parameters: { cursor: 'x' }, reason: /requested cursor/ },
			{ operation: 'changes', body: { ok: true, changes: [] }, reason: /Invalid response from username provider changes endpoint/ },
			{ operation: 'changes', body: { ok: true, changes: [{ ...claim, username: 'Alice' }], nextCursor: 'c' }, reason: KeetaAnchorUserValidationError },
			{ operation: 'changes', body: { ok: true, changes: [{ ...claim, account: brokenHolder }], nextCursor: 'c' }},
			{ operation: 'changes', body: { ok: true, changes: [{ ...claim, type: 'transfer' }], nextCursor: 'c' }, reason: /Invalid response from username provider changes endpoint/ },
			{ operation: 'changes', body: { ok: true, changes: [claim, claim], nextCursor: 'c' }, parameters: { limit: 1 }, reason: /more changes than the limit/ },
			{ operation: 'changes', body: { ok: true, changes: [claim], nextCursor: 'x' }, parameters: { cursor: 'x' }, reason: /requested cursor/ }
		];

		for (const { operation, body, parameters, reason } of invalidResponses) {
			responseBody = body;
			const request = operation === 'list' ? provider.listUsernames(parameters) : provider.getUsernameChanges(parameters);
			await expect(request).rejects.toThrow(reason);
		}

		/* A later page's changesCursor is ignored; an empty changes page may repeat the cursor */
		responseBody = { ok: true, results: [alice], changesCursor: 'c' };
		expect(await provider.listUsernames({ cursor: 'aaron' })).not.toHaveProperty('changesCursor');

		responseBody = { ok: true, changes: [], nextCursor: 'x' };
		expect(await provider.getUsernameChanges({ cursor: 'x' })).toEqual({ changes: [], nextCursor: 'x' });
	} finally {
		fetchSpy.mockRestore();
	}
}, 20_000);

interface GatedUsernameFixture extends AsyncDisposable {
	client: InstanceType<typeof KeetaNet.UserClient>;
	providerID: string;
	reserved: { username: string; account: AccountInstance };
	makeProvider: (account: AccountInstance) => Promise<NonNullable<Awaited<ReturnType<KeetaUsernameAnchorClient['getProvider']>>>>;
}

/**
 * Stand up a username anchor server gated by a single-root cert chain.
 */
async function setupGatedUsernameServer(seed: string | ArrayBuffer): Promise<GatedUsernameFixture> {
	const providerAccount = KeetaNet.lib.Account.fromSeed(seed, 0);
	const nodeAndClient = await createNodeAndClient(providerAccount);

	nodeAndClient.fees.disable();

	const client = nodeAndClient.userClient;

	const rootIssuer = KeetaNet.lib.Account.fromSeed(seed, 200);
	const rootCA = await buildCert({
		issuer: rootIssuer, subject: rootIssuer, serial: 1, validForMs: 1000 * 60 * 60 * 24 * 365
	});

	const assignedAccounts = new Map<string, AccountInstance>();
	const reservedUsername = 'reserved';
	const reservedAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);

	assignedAccounts.set(reservedUsername, reservedAccount);

	const server = new KeetaNetUsernameAnchorHTTPServer({
		logger,
		usernamePattern: '^[a-z]+$',
		usernames: {
			async resolveUsername({ username }) {
				const account = assignedAccounts.get(username);
				if (account) {
					return({ account });
				}

				return(null);
			},
			async resolveAccount({ account }) {
				for (const [u, a] of assignedAccounts.entries()) {
					if (a.comparePublicKey(account)) {
						return({ username: u });
					}
				}

				return(null);
			},
			async claim({ username, account }) {
				assignedAccounts.set(username, account);
				return({ ok: true });
			},
			async releaseUsername({ account }) {
				for (const [u, a] of assignedAccounts.entries()) {
					if (a.comparePublicKey(account)) {
						assignedAccounts.delete(u);
						return({ ok: true });
					}
				}
				return({ ok: false });
			},
			async search({ search }) {
				const results: KeetaUsernameAnchorUsernameWithAccount[] = [];
				for (const [u, a] of assignedAccounts.entries()) {
					if (u.includes(search)) { results.push({ username: u, account: a }); }
				}

				return({ results });
			}
		},
		requireCertificateChain: { trustedIssuers: [rootCA], client: client.client }
	});
	await server.start();

	const providerID = 'cert-gated-username';
	await client.setInfo({
		description: '', name: '',
		metadata: Resolver.Metadata.formatMetadata({
			version: 1,
			currencyMap: {},
			services: { username: { [providerID]: await server.serviceMetadata() }}
		})
	});

	async function makeProvider(account: AccountInstance) {
		const callerClient = new KeetaUsernameAnchorClient(client, {
			root: providerAccount, signer: account, account, logger
		});
		return(asNonNull(await callerClient.getProvider(providerID)));
	}

	return({
		client,
		providerID,
		reserved: { username: reservedUsername, account: reservedAccount },
		makeProvider,
		async [Symbol.asyncDispose]() {
			await server[Symbol.asyncDispose]();
			await nodeAndClient[Symbol.asyncDispose]();
		}
	});
}

test('username cert-gate: resolve/search remain open under gate', async () => {
	await using gate = await setupGatedUsernameServer(KeetaNet.lib.Account.generateRandomSeed());

	const noCertAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const provider = await gate.makeProvider(noCertAccount);

	const resolved = asNonNull(await provider.resolve(gate.reserved.username));
	expect(compareResolveResult(resolved, gate.reserved)).toBe(true);

	const searchResult = asNonNull(await provider.search({ search: gate.reserved.username }));
	expect(searchResult.results.length).toBe(1);
}, 20_000);

test('username cert-gate: claim without published cert is rejected (401 missing)', async () => {
	await using gate = await setupGatedUsernameServer(KeetaNet.lib.Account.generateRandomSeed());

	const noCertAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const provider = await gate.makeProvider(noCertAccount);
	await expect(provider.claimUsername(formatGloballyIdentifiableUsername('alice', gate.providerID)))
		.rejects.toSatisfy(function(error: unknown) {
			return(KeetaAnchorCertificateRequiredError.isInstance(error) && error.kind === 'missing' && error.statusCode === 401);
		});
}, 20_000);

test('username cert-gate: claim with cert outside trust set is rejected (403 untrusted)', async () => {
	await using gate = await setupGatedUsernameServer(KeetaNet.lib.Account.generateRandomSeed());

	const otherAccount = KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0);
	const { leaf: untrustedLeaf } = await buildChain({
		rootIssuer: otherAccount,
		leafSubject: otherAccount
	});

	const otherUserClient = new KeetaNet.UserClient({
		client: gate.client.client,
		signer: otherAccount,
		usePublishAid: false,
		network: gate.client.network,
		networkAlias: 'test'
	});
	await otherUserClient.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, untrustedLeaf, null);

	const provider = await gate.makeProvider(otherAccount);
	await expect(provider.claimUsername(formatGloballyIdentifiableUsername('bob', gate.providerID)))
		.rejects.toSatisfy(function(error: unknown) {
			return(KeetaAnchorCertificateRequiredError.isInstance(error) && error.kind === 'untrusted' && error.statusCode === 403);
		});
}, 20_000);
