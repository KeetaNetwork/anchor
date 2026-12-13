import * as KeetaNet from '@keetanetwork/keetanet-client';
import type * as KeetaAnchorHTTPServer from '../../lib/http-server/index.js';
import type { KeetaAnchorMetadataServerConfig } from '../../lib/anchor-metadata-server.js';
import type {
	KeetaUsernameAnchorUsernameResolutionContext,
	KeetaUsernameAnchorAccountResolutionContext,
	KeetaUsernameAnchorClaimRequest,
	KeetaUsernameAnchorClaimRequestPayload,
	KeetaUsernameAnchorSearchRequestParameters,
	KeetaUsernameAnchorUsernameWithAccount,
	KeetaUsernameAnchorSearchResponseJSON,
	KeetaUsernameAnchorClaimContext,
	KeetaUsernameAnchorUsernameChange,
	KeetaUsernameAnchorUsernameChangeJSON,
	KeetaUsernameAnchorListResponseJSON,
	KeetaUsernameAnchorChangesResponseJSON,
	KeetaUsernameAnchorPageRequestParameters
} from './common.js';
import {
	getUsernameClaimSignable,
	validateUsernameDefault,
	Errors,
	isKeetaNetPublicKeyString,
	getUsernameTransferSignable,
	getUsernameReleaseSignable,
	isUsernameCursorValid,
	USERNAME_MAX_PAGE_SIZE,
	USERNAME_CURSOR_MAX_LENGTH
} from './common.js';
import {
	assertKeetaUsernameAnchorClaimRequestJSON,
	assertKeetaUsernameAnchorReleaseRequestJSON
} from './common.server.generated.js';
import type { ServiceMetadata, ServiceMetadataAuthenticationType } from '../../lib/resolver.ts';
import type { Routes } from '../../lib/http-server/index.ts';
import { KeetaAnchorMetadataServer } from '../../lib/anchor-metadata-server.js';
import { KeetaAnchorUserError, KeetaAnchorUserValidationError } from '../../lib/error.js';
import { verifyBodyAuth } from '../../lib/http-server/common.js';
import { verifySignedRequest } from '../../lib/http-server/request-signing.js';

function normalizeUsernamePattern(pattern: string | RegExp): RegExp {
	if (typeof pattern === 'string') {
		try {
			return(new RegExp(pattern));
		} catch (error) {
			throw(new Error(`Invalid usernamePattern regex: ${error instanceof Error ? error.message : String(error)}`));
		}
	}

	if (pattern.flags !== '') {
		throw(new Error('usernamePattern RegExp must not specify flags')); // Flags cannot be reliably shared via metadata string
	}

	return(new RegExp(pattern.source));
}

/**
 * A cursor from a `list` or `changes` handler must be one the server
 * accepts back in a later request
 */
function assertHandlerCursorValid(cursor: string | undefined, name: string): asserts cursor is string {
	if (!isUsernameCursorValid(cursor)) {
		throw(new Error(`internal: Handler returned an invalid ${name}`));
	}
}

type ClaimHandlerResponse = { ok: true; } | { ok: false; taken?: false; } | { ok: false; taken: true; };
type SearchHandlerResponse = { results: KeetaUsernameAnchorUsernameWithAccount[] };
type PageHandlerRequest = KeetaUsernameAnchorPageRequestParameters & { limit: number; };
type ListHandlerResponse = { results: KeetaUsernameAnchorUsernameWithAccount[]; nextCursor?: string; changesCursor?: string; };
type ChangesHandlerResponse = { changes: KeetaUsernameAnchorUsernameChange[]; nextCursor: string; };

export interface KeetaAnchorUsernameServerConfig extends KeetaAnchorMetadataServerConfig {
	homepage?: string | (() => Promise<string> | string);
	usernames: {
		resolveUsername: (input: KeetaUsernameAnchorUsernameResolutionContext) => Promise<{ account: InstanceType<typeof KeetaNet.lib.Account>; } | null>;
		resolveAccount: (input: KeetaUsernameAnchorAccountResolutionContext) => Promise<{ username: string; } | null>;

		releaseUsername?: (input: { account: InstanceType<typeof KeetaNet.lib.Account>; }) => Promise<{ ok: boolean; }>;
		claim?: ((input: KeetaUsernameAnchorClaimContext) => Promise<ClaimHandlerResponse>);

		search?: ((input: KeetaUsernameAnchorSearchRequestParameters) => Promise<SearchHandlerResponse>);
	} & ({
		/**
		 * List the usernames which exist now, at most `limit` per page.
		 * This handler and `changes` are set together or left out
		 * together. For both, `cursor` is untrusted input. Both throw
		 * `Errors.CursorExpired` for a cursor the provider no longer
		 * keeps.
		 *
		 * The first page (no `cursor`) returns `changesCursor`. It is a
		 * position in the change log, taken before the page is read.
		 * `nextCursor` continues after the last key of the page, such as
		 * its last username, and not at an offset. This also holds when
		 * that name is gone by then. No page shows state older than the
		 * first page's `changesCursor`. The cursors of one read stay
		 * valid for a fixed time chosen by the provider.
		 */
		list: ((input: PageHandlerRequest) => Promise<ListHandlerResponse>);

		/**
		 * List the changes to usernames after `cursor`, at most `limit`
		 * per page, in the order the provider applied them. Without a
		 * `cursor`, the list starts at the oldest change still kept.
		 * Nothing is skipped or repeated, also when changes share a
		 * timestamp. With nothing new, the handler returns an empty page
		 * and a `nextCursor` to poll from.
		 *
		 * There is one entry per name whose holder changed. A `claim`
		 * names the new holder. A `release` means nobody holds the name.
		 * A transfer is one `claim` entry. `id` is unique per provider.
		 * `timestamp` is in ISO 8601 format.
		 */
		changes: ((input: PageHandlerRequest) => Promise<ChangesHandlerResponse>);
	} | {
		list?: undefined;
		changes?: undefined;
	});
	routes?: Routes;
	usernamePattern?: string | RegExp;
}

export class KeetaNetUsernameAnchorHTTPServer extends KeetaAnchorMetadataServer<NonNullable<ServiceMetadata['services']['username']>[string], KeetaAnchorUsernameServerConfig> {
	readonly homepage: NonNullable<KeetaAnchorUsernameServerConfig['homepage']>;
	readonly usernames: KeetaAnchorUsernameServerConfig['usernames'];
	readonly routes: NonNullable<KeetaAnchorUsernameServerConfig['routes']>;
	readonly #usernamePattern?: RegExp;

	constructor(config: KeetaAnchorUsernameServerConfig) {
		super(config);

		this.homepage = config.homepage ?? '';
		this.usernames = config.usernames;
		this.routes = config.routes ?? {};
		if (config.usernamePattern !== undefined) {
			this.#usernamePattern = normalizeUsernamePattern(config.usernamePattern);
		}

		if ((config.usernames.list === undefined) !== (config.usernames.changes === undefined)) {
			throw(new Error('usernames.list and usernames.changes must be set together'));
		}
	}

	#assertProviderIssuedNameValid(username: string, fieldPath = 'username'): void {
		validateUsernameDefault(username, {
			pattern: this.#usernamePattern,
			fieldPath: fieldPath
		});
	}

	/**
	 * Read `cursor` and `limit` of a `list` or `changes` request. A larger
	 * `limit` is lowered to the maximum page size.
	 */
	#parsePageRequest(url: URL): PageHandlerRequest {
		const request: PageHandlerRequest = { limit: USERNAME_MAX_PAGE_SIZE };

		const limitParameter = url.searchParams.get('limit');
		if (limitParameter !== null) {
			const limit = Number(limitParameter);
			if (!/^[0-9]+$/.test(limitParameter) || limit < 1) {
				throw(new KeetaAnchorUserValidationError({
					fields: [
						{
							path: 'limit',
							message: 'limit parameter must be a positive decimal integer',
							receivedValue: limitParameter
						}
					]
				}));
			}

			request.limit = Math.min(limit, USERNAME_MAX_PAGE_SIZE);
		}

		const cursorParameter = url.searchParams.get('cursor');
		if (cursorParameter !== null) {
			if (!isUsernameCursorValid(cursorParameter)) {
				throw(new KeetaAnchorUserValidationError({
					fields: [
						{
							path: 'cursor',
							message: `cursor parameter must be between 1-${USERNAME_CURSOR_MAX_LENGTH} characters`
						}
					]
				}));
			}

			request.cursor = cursorParameter;
		}

		return(request);
	}

	protected async initRoutes(config: KeetaAnchorUsernameServerConfig): Promise<KeetaAnchorHTTPServer.Routes> {
		const routes: KeetaAnchorHTTPServer.Routes = {
			...(await super.initRoutes(config)),
			...this.routes
		};

		if ('homepage' in config) {
			routes['GET /'] = async function() {
				let homepageData: string;
				if (typeof config.homepage === 'string') {
					homepageData = config.homepage;
				} else {
					if (!config.homepage) {
						throw(new Error('internal error: No homepage function provided'));
					}

					homepageData = await config.homepage();
				}

				return({
					output: homepageData,
					contentType: 'text/html; charset=utf-8'
				});
			};
		}

		routes['GET /api/resolve/:toResolve'] = async (params) => {
			let toResolve = params.get('toResolve');
			if (!toResolve) {
				throw(new KeetaAnchorUserError('Missing toResolve parameter'));
			}

			let resolution;
			let account = null;
			let username = null;
			if (isKeetaNetPublicKeyString(toResolve)) {
				account = KeetaNet.lib.Account.fromPublicKeyString(toResolve);
				resolution = await this.usernames.resolveAccount({ account });
			} else {
				try {
					toResolve = decodeURIComponent(toResolve);
				} catch {
					throw(new KeetaAnchorUserValidationError({
						fields: [
							{
								path: 'toResolve',
								message: 'toResolve parameter is not a valid URI component',
								receivedValue: toResolve
							}
						]
					}));
				}

				this.#assertProviderIssuedNameValid(toResolve);
				username = toResolve;
				resolution = await this.usernames.resolveUsername({ username });
			}

			if (!resolution) {
				throw(new Errors.UserNotFound({ username: username ?? undefined, account: account ?? undefined }));
			}

			if ('account' in resolution) {
				if (account !== null && !(account.comparePublicKey(resolution.account))) {
					throw(new Error('internal: Resolved account does not match requested account'));
				}

				account = resolution.account;
			}

			if ('username' in resolution) {
				if (username !== null && username !== resolution.username) {
					throw(new Error('internal: Resolved username does not match requested username'));
				}

				username = resolution.username;
			}

			if (!account || !username) {
				throw(new Error('internal: We should know both the account and username here'));
			}

			return({
				output: JSON.stringify({
					ok: true,
					account: KeetaNet.lib.Account.toPublicKeyString(account),
					username: username
				}),
				contentType: 'application/json'
			});
		};

		const claimHandler = this.usernames.claim;
		if (claimHandler) {
			routes['POST /api/claim'] = async (_params, body, _ignore_headers, url) => {
				const raw = assertKeetaUsernameAnchorClaimRequestJSON(body);

				this.#assertProviderIssuedNameValid(raw.username);

				let transfer: KeetaUsernameAnchorClaimRequest['transfer'];
				if (raw.transfer) {
					const fromAccount = KeetaNet.lib.Account.toAccount(raw.transfer.from);
					const toAccount = KeetaNet.lib.Account.toAccount(raw.account);
					const transferSignable = getUsernameTransferSignable({
						username: raw.username,
						from: fromAccount,
						to: toAccount
					});

					/* The transfer is authorized for this provider's claim operation only */
					const verifiedTransfer = await verifySignedRequest(fromAccount, this.requestAuthContext('POST', url), transferSignable, raw.transfer.signed);
					if (!verifiedTransfer) {
						throw(new KeetaAnchorUserError('Invalid username claim transfer signature'));
					}

					transfer = { from: fromAccount, signed: raw.transfer.signed };
				}

				const account = await verifyBodyAuth(this.requestAuthContext('POST', url, body), raw, function(req) {
					const claimAccount = KeetaNet.lib.Account.toAccount(req.account);
					const claimPayload: KeetaUsernameAnchorClaimRequestPayload = {
						username: req.username,
						account: claimAccount
					};
					if (transfer) {
						claimPayload.transfer = transfer;
					}

					return(getUsernameClaimSignable(claimPayload));
				}, this.resolvedCertificateChainRequirement);

				const claimResponse = await claimHandler({
					username: raw.username,
					account,
					fromUser: transfer?.from ?? null
				});

				if (!claimResponse.ok) {
					if (claimResponse.taken) {
						throw(new Errors.UsernameAlreadyTaken({ username: raw.username }));
					} else {
						throw(new KeetaAnchorUserError('Username claim rejected'));
					}
				}

				return({
					output: JSON.stringify({ ok: true }),
					contentType: 'application/json'
				});
			};
		}

		const releaseHandler = this.usernames.releaseUsername;
		if (releaseHandler) {
			routes['POST /api/release'] = async (_params, body, _ignore_headers, url) => {
				const raw = assertKeetaUsernameAnchorReleaseRequestJSON(body);
				const account = await verifyBodyAuth(this.requestAuthContext('POST', url, body), raw, function(req) {
					return(getUsernameReleaseSignable({ account: KeetaNet.lib.Account.toAccount(req.account) }));
				}, this.resolvedCertificateChainRequirement);

				const releaseResponse = await releaseHandler({ account });

				if (!releaseResponse.ok) {
					throw(new KeetaAnchorUserError('Release claim rejected'));
				}

				return({
					output: JSON.stringify({ ok: true }),
					contentType: 'application/json'
				});
			};
		}

		const searchHandler = this.usernames.search;
		if (searchHandler) {
			routes['GET /api/search'] = async (_ignore_params, _ignore_body, _ignore_headers, url) => {
				const request: KeetaUsernameAnchorSearchRequestParameters = (() => {
					const searchParameter = url.searchParams.get('search');

					if (!searchParameter) {
						throw(new KeetaAnchorUserValidationError({
							fields: [
								{
									path: 'search',
									message: 'Missing search parameter',
									receivedValue: searchParameter
								}
							]
						}));
					}

					this.#assertProviderIssuedNameValid(searchParameter, 'search');

					return({ search: searchParameter });
				})();

				const searchResponse = await searchHandler(request);

				const formatted: KeetaUsernameAnchorSearchResponseJSON = {
					ok: true,
					results: searchResponse.results.map(function(result) {
						return({
							username: result.username,
							account: result.account.publicKeyString.get()
						});
					})
				}

				return({
					output: JSON.stringify(formatted),
					contentType: 'application/json'
				});
			};
		}

		const listHandler = this.usernames.list;
		if (listHandler) {
			routes['GET /api/list'] = async (_ignore_params, _ignore_body, _ignore_headers, url) => {
				const request = this.#parsePageRequest(url);
				const listResponse = await listHandler({ ...request });

				if (listResponse.results.length > request.limit) {
					throw(new Error('internal: List handler returned more results than the limit'));
				}

				if (listResponse.nextCursor !== undefined && listResponse.nextCursor === request.cursor) {
					throw(new Error('internal: List handler returned the requested cursor as nextCursor'));
				}

				const formatted: KeetaUsernameAnchorListResponseJSON = {
					ok: true,
					results: listResponse.results.map(function(result) {
						return({
							username: result.username,
							account: result.account.publicKeyString.get()
						});
					})
				};

				if (listResponse.nextCursor !== undefined) {
					assertHandlerCursorValid(listResponse.nextCursor, 'nextCursor');
					formatted.nextCursor = listResponse.nextCursor;
				}

				/* Only the first page carries `changesCursor` */
				if (request.cursor === undefined) {
					assertHandlerCursorValid(listResponse.changesCursor, 'changesCursor');
					formatted.changesCursor = listResponse.changesCursor;
				}

				return({
					output: JSON.stringify(formatted),
					contentType: 'application/json',
					headers: { 'Cache-Control': 'no-store' }
				});
			};
		}

		const changesHandler = this.usernames.changes;
		if (changesHandler) {
			routes['GET /api/changes'] = async (_ignore_params, _ignore_body, _ignore_headers, url) => {
				const request = this.#parsePageRequest(url);
				const changesResponse = await changesHandler({ ...request });

				if (changesResponse.changes.length > request.limit) {
					throw(new Error('internal: Changes handler returned more changes than the limit'));
				}

				assertHandlerCursorValid(changesResponse.nextCursor, 'nextCursor');

				/* An empty page may return the requested cursor again */
				if (changesResponse.changes.length > 0 && changesResponse.nextCursor === request.cursor) {
					throw(new Error('internal: Changes handler returned the requested cursor as nextCursor'));
				}

				const formatted: KeetaUsernameAnchorChangesResponseJSON = {
					ok: true,
					changes: changesResponse.changes.map(function(change): KeetaUsernameAnchorUsernameChangeJSON {
						const common = { id: change.id, timestamp: change.timestamp, username: change.username };
						if (change.type === 'claim') {
							return({ ...common, type: 'claim', account: change.account.publicKeyString.get() });
						} else if (change.type === 'release') {
							return({ ...common, type: 'release' });
						}

						throw(new Error('internal: Changes handler returned an invalid change type'));
					}),
					nextCursor: changesResponse.nextCursor
				};

				return({
					output: JSON.stringify(formatted),
					contentType: 'application/json',
					headers: { 'Cache-Control': 'no-store' }
				});
			};
		}


		return(routes);
	}

	protected async buildServiceMetadata(): Promise<NonNullable<ServiceMetadata['services']['username']>[string]> {
		const acceptedIssuerDNs = this.acceptedIssuerDNs();
		const operations: NonNullable<ServiceMetadata['services']['username']>[string]['operations'] = {
			resolve: (new URL('/api/resolve', this.url)).toString() + '/{toResolve}'
		};

		const authentication: ServiceMetadataAuthenticationType = {
			method: 'keeta-account',
			type: 'required'
		}

		if (this.usernames.claim) {
			operations.claim = {
				url: (new URL('/api/claim', this.url)).toString(),
				options: { authentication }
			};
		}

		if (this.usernames.releaseUsername) {
			operations.release = {
				url: (new URL('/api/release', this.url)).toString(),
				options: { authentication }
			};
		}

		if (this.usernames.search) {
			operations.search = { url: (new URL('/api/search', this.url)).toString() };
		}

		if (this.usernames.list) {
			operations.list = { url: (new URL('/api/list', this.url)).toString() };
		}

		if (this.usernames.changes) {
			operations.changes = { url: (new URL('/api/changes', this.url)).toString() };
		}

		return({
			operations,
			...(this.#usernamePattern ? { usernamePattern: this.#usernamePattern.source } : {}),
			...(acceptedIssuerDNs !== undefined && { acceptedIssuerDNs })
		});
	}
}
