import type * as http from 'http';

import {
	KeetaAnchorError,
	KeetaAnchorUserError
} from '../error.js';
import type { JSONSerializable } from '../utils/json.js';
import type { Logger, LogLevel } from '../log/index.js';
import type {
	CertificateChainConfig,
	ResolvedCertificateChainRequirement
} from '../utils/certificate-network.js';
import { Log } from '../log/index.js';
import { createAssert } from 'typia';
import { assertNever } from '../utils/never.js';
import { resolveCertificateChainConfig } from '../utils/certificate-network.js';
import { Buffer } from '../utils/buffer.js';
import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import type { KeetaAnchorReplayGuard } from './replay-guard.js';
import { MemoryReplayGuard } from './replay-guard.js';
import type { RequestAuthContext } from './request-signing.js';
import { normalizeRequestPath, publicRequestURL } from './request-signing.js';

type RequestTiming = InstanceType<typeof KeetaNetLib.RequestTiming>;

export const AssertHTTPErrorData: (input: unknown) => { error: string; statusCode?: number; contentType?: string; } = createAssert<{ error: string; statusCode?: number; contentType?: string; }>();

/**
 * The maximum size of a request body when the route sets no
 * `maxBodySize` (1 MiB)
 */
const MAX_REQUEST_SIZE = 1024 ** 2;

/**
 * Read a request body, refusing it once it passes `limit` bytes.
 * Returns null when the body is too large.
 */
async function readBody(request: http.IncomingMessage, limit: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
		const buffer = Buffer.from(chunk);
		size += buffer.length;
		if (size > limit) {
			return(null);
		}

		chunks.push(buffer);
	}

	const body = Buffer.concat(chunks, size);
	return(body);
}

async function readStreamBody(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer | null> {
	if (stream === null) {
		return(Buffer.alloc(0));
	}

	const chunks: Buffer[] = [];
	let size = 0;
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}

		size += value.byteLength;
		if (size > limit) {
			try {
				await reader.cancel();
			} catch {
				/* ignore errors */
			}

			return(null);
		}

		chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
	}

	return(Buffer.concat(chunks, size));
}

function requestProtocol(forwardedProtoHeader: string | string[] | undefined, fallback: string): string {
	let forwardedProto: string | undefined;
	if (Array.isArray(forwardedProtoHeader)) {
		forwardedProto = forwardedProtoHeader[0];
	} else {
		forwardedProto = forwardedProtoHeader;
	}
	forwardedProto = forwardedProto?.split(',')[0]?.trim();

	if (forwardedProto !== undefined && /^[a-z][a-z0-9+.-]*$/i.test(forwardedProto)) {
		return(forwardedProto);
	}

	return(fallback);
}

/* The origin from the protocol and the Host header, or null if they cannot make a URL */
function requestOrigin(protocol: string, hostHeader: string | undefined): string | null {
	let base: URL;
	try {
		base = new URL(`${protocol}://${hostHeader ?? 'localhost'}`);
	} catch {
		return(null);
	}

	return(`${base.protocol}//${base.host}`);
}

function headersToIncomingHTTPHeaders(headers: Headers): http.IncomingHttpHeaders {
	const retval: http.IncomingHttpHeaders = {};
	headers.forEach(function(value, name) {
		if (name !== 'set-cookie') {
			retval[name] = value;
		}
	});

	const setCookie = headers.getSetCookie();
	if (setCookie.length > 0) {
		retval['set-cookie'] = setCookie;
	}

	return(retval);
}

/* Statuses whose response must not have a body (Fetch standard "null body status") */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type TransportRequest = {
	method: string;
	path: string;
	/* The protocol and host the client used, such as "https://anchor.example" */
	origin: string;
	headers: http.IncomingHttpHeaders;
	readBody: (limit: number) => Promise<Buffer | null>;
	discardBody: () => void;
};

type TransportResponse = {
	statusCode: number;
	headers: { [headerName: string]: string; };
	body: string | Buffer;
};

type RouteHandlerContext = {
	timing: RequestTiming;
};

/*
 * Positional parameters are getting too numerous, so starting
 * with `timing` new parameters go into `RouteHandlerContext`
 *
 * TODO: Migrate the existing positional parameters into
 * `RouteHandlerContext` as well
 */
type RouteHandlerMethod<BodyDataType = JSONSerializable | undefined> = (
	urlParams: Map<string, string>,
	postData: BodyDataType,
	requestHeaders: http.IncomingHttpHeaders,
	requestUrl: URL,
	context: RouteHandlerContext
) => Promise<{
	output: string | Buffer;
	statusCode?: number;
	contentType?: string;
	headers?: { [headerName: string]: string; };
}>;

type RouteHandlerWithConfig = {
	bodyType: 'raw';
	maxBodySize?: number;
	handler: RouteHandlerMethod<Buffer>;
} | {
	bodyType: 'parsed';
	maxBodySize?: number;
	handler: RouteHandlerMethod;
} | {
	bodyType: 'none';
	handler: RouteHandlerMethod<undefined>;
};
type RouteHandler = RouteHandlerMethod | RouteHandlerWithConfig;
export type Routes = { [route: string]: RouteHandler };
export type RoutesWithConfigs = { [route: string]: RouteHandlerWithConfig };

export interface KeetaAnchorHTTPServerConfig {
	/**
	 * Identifier for the server instance -- if one is not given
	 * a random one will be generated.
	 */
	id?: string;

	/**
	 * The port for the HTTP server to listen on (default is an ephemeral port).
	 */
	port?: number;

	/**
	 * Enable debug logging
	 */
	logger?: Logger | undefined;
	/**
	 * The URL for the server. By default, this will be generated based on
	 * the port and will use "localhost" as the hostname, but it can be
	 * overridden by setting this to a string, URL, or function that
	 * generates the URL
	 */
	url?: undefined | string | URL | ((object: KeetaNetAnchorHTTPServer) => string) | {
		hostname?: string;
		port?: number;
		protocol?: string;
	};

	/**
	 * Optional on-chain cert-chain gate. When set, authenticated callers
	 * MUST have a published cert chaining to one of `trustedIssuers`.
	 */
	requireCertificateChain?: CertificateChainConfig | undefined;

	/**
	 * Where signed request nonces are recorded so each signature is
	 * accepted once. Defaults to a {@link MemoryReplayGuard}, which is
	 * per process: servers running several instances behind one URL
	 * must share one guard, such as a `RedisReplayGuard` or
	 * `PostgresReplayGuard`.
	 */
	replayGuard?: KeetaAnchorReplayGuard | undefined;

	/**
	 * Accept request signatures from clients that predate request
	 * binding. Such a signature covers only the operation's data, so it
	 * can be replayed at another anchor. Defaults to `true`; set it to
	 * `false` once every client signs requests.
	 */
	acceptLegacyRequestSignatures?: boolean | undefined;
};

export abstract class KeetaNetAnchorHTTPServer<ConfigType extends KeetaAnchorHTTPServerConfig = KeetaAnchorHTTPServerConfig> implements Required<KeetaAnchorHTTPServerConfig> {
	readonly port: NonNullable<KeetaAnchorHTTPServerConfig['port']>;
	readonly logger: NonNullable<KeetaAnchorHTTPServerConfig['logger']>;
	readonly id: NonNullable<KeetaAnchorHTTPServerConfig['id']>;
	/**
	 * Resolved cert-chain requirement, or `undefined` when disabled.
	 * @see {@link requireCertificateChain}.
	 */
	protected readonly resolvedCertificateChainRequirement: ResolvedCertificateChainRequirement | undefined;
	readonly replayGuard: KeetaAnchorReplayGuard;
	readonly acceptLegacyRequestSignatures: boolean;
	#serverPromise?: Promise<void>;
	#server?: http.Server;
	#routes: Promise<RoutesWithConfigs> | undefined;
	#servingFetch = false;
	#urlParts: undefined | { hostname?: string; port?: number; protocol?: string; };
	#url: undefined | string | URL | ((object: this) => string);
	readonly #config: ConfigType;

	constructor(config: ConfigType) {
		this.#config = { ...config };
		this.port = config.port ?? 0;
		this.id = config.id ?? crypto.randomUUID();
		this.logger = config.logger ?? Log.Legacy('ANCHOR');
		this.resolvedCertificateChainRequirement = resolveCertificateChainConfig(config.requireCertificateChain);
		this.replayGuard = config.replayGuard ?? new MemoryReplayGuard();
		/*
		 * XXX:TODO: Default to `false` in the first release after every
		 *           supported client sends dual signatures, and drop the
		 *           legacy path once no anchor runs a release before them
		 */
		this.acceptLegacyRequestSignatures = config.acceptLegacyRequestSignatures ?? true;

		if (config.url !== undefined) {
			if (config.url instanceof URL || typeof config.url === 'string') {
				this.#url = config.url;
				this.#urlParts = undefined;
			} else if (typeof config.url === 'function') {
				/**
				 * The parameter for the call back is typed as
				 * `this`, which means any subclass is typed
				 * but the interface can't identify that --
				 * instead it types it as the base class
				 * (KeetaNetAnchorHTTPServer), which means it
				 * can't be assigned to the type of `#url`
				 * without overriding the type check. However,
				 * we know that `this` will be at least
				 * compatible with the base class.
				 */
				// @ts-ignore
				this.#url = config.url;
				this.#urlParts = undefined;
			} else {
				this.#url = undefined;
				this.#urlParts = config.url;
			}
		}
	}

	protected abstract initRoutes(config: ConfigType): Promise<Routes>;

	/**
	 * Public view of the cert-chain config, or `undefined` when disabled.
	 */
	get requireCertificateChain(): CertificateChainConfig | undefined {
		return(this.resolvedCertificateChainRequirement);
	}

	/**
	 * Trusted-issuer DNs metadata. Is `undefined` when the gate is not configured.
	 */
	protected acceptedIssuerDNs(): { name: string; value: string }[][] | undefined {
		const requirement = this.resolvedCertificateChainRequirement;
		if (requirement === undefined) {
			return(undefined);
		}

		return(requirement.acceptedIssuerDNs);
	}

	private static routeMatch(requestURL: URL, routeURL: URL): ({ match: true; params: Map<string, string>; wildcard?: { prefixLength: number }} | { match: false }) {
		const requestURLPaths = requestURL.pathname.split('/');
		const routeURLPaths = routeURL.pathname.split('/');

		// Check if route ends with wildcard /**
		const isWildcard = routeURLPaths.length > 0 && routeURLPaths[routeURLPaths.length - 1] === '**';
		if (isWildcard) {
			// For wildcard routes, request must have more segments than route prefix (minus the **)
			// This ensures at least one segment is captured by the wildcard
			const prefixLength = routeURLPaths.length - 1;
			if (requestURLPaths.length <= prefixLength) {
				return({ match: false });
			}

			// Check that prefix segments match
			const params = new Map<string, string>();
			for (let partIndex = 0; partIndex < prefixLength; partIndex++) {
				const requestPath = requestURLPaths[partIndex];

				const routePath = routeURLPaths[partIndex];
				if (routePath === undefined || requestPath === undefined) {
					return({ match: false });
				}

				if (routePath.startsWith(':')) {
					params.set(routePath.slice(1), requestPath);
				} else if (requestPath !== routePath) {
					return({ match: false });
				}
			}

			// Capture the remainder as the wildcard param
			// Filter empty segments to handle trailing slashes correctly
			const remainder = requestURLPaths.slice(prefixLength)
				.filter(function(s) {
					return(s !== '');
				})
				.join('/');

			if (remainder === '') {
				// Reject if wildcard would capture nothing
				return({ match: false });
			}

			params.set('**', remainder);

			return({ match: true, params: params, wildcard: { prefixLength }});
		}

		// Non-wildcard: require exact segment count
		if (requestURLPaths.length !== routeURLPaths.length) {
			return({ match: false });
		}

		const params = new Map<string, string>();
		for (let partIndex = 0; partIndex < requestURLPaths.length; partIndex++) {
			const requestPath = requestURLPaths[partIndex];
			const routePath = routeURLPaths[partIndex];

			if (routePath === undefined || requestPath === undefined) {
				return({ match: false });
			}

			if (routePath.startsWith(':')) {
				params.set(routePath.slice(1), requestPath);
			} else if (requestPath !== routePath) {
				return({ match: false });
			}
		}

		return({ match: true, params: params });
	}

	private static routeFind(method: string, requestURL: URL, routes: Routes): { route: Routes[keyof Routes]; params: Map<string, string> } | null {
		let wildcardMatch: { route: Routes[keyof Routes]; params: Map<string, string> } | null = null;
		let wildcardPrefixLength = -1;

		for (const routeKey in routes) {
			const route = routes[routeKey];
			if (route === undefined) {
				continue;
			}

			const [routeMethod, ...routePathParts] = routeKey.split(' ');
			const routePath = `/${routePathParts.join(' ')}`.replace(/^\/+/, '/');

			if (method !== routeMethod) {
				continue;
			}

			const routeURL = new URL(routePath, 'http://localhost');
			const matchResult = this.routeMatch(requestURL, routeURL);
			if (matchResult.match) {
				// Exact matches take priority over wildcard matches
				if (matchResult.wildcard === undefined) {
					return({
						route: route,
						params: matchResult.params
					});
				}

				// Keep the most specific wildcard (longest prefix wins)
				if (matchResult.wildcard.prefixLength > wildcardPrefixLength) {
					wildcardPrefixLength = matchResult.wildcard.prefixLength;
					wildcardMatch = {
						route: route,
						params: matchResult.params
					};
				}
			}
		}

		// Return most specific wildcard match if no exact match found
		return(wildcardMatch);
	}

	private static addCORS(routes: Routes): RoutesWithConfigs {
		const newRoutes: RoutesWithConfigs = {};

		const validMethods = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']);

		const methodsByPath: { [key: string]: Set<string>; } = {};
		for (const routeKey in routes) {
			const methodAndPath = routeKey.split(' ');
			const method = methodAndPath[0];
			const path = methodAndPath.slice(1).join(' ');

			if (method === undefined || path === undefined) {
				continue;
			}

			if (!validMethods.has(method)) {
				continue;
			}

			if (!(path in methodsByPath)) {
				methodsByPath[path] = new Set<string>();
			}

			if (methodsByPath[path] === undefined) {
				throw(new Error(`internal error: methodsByPath missing path for ${path}`));
			}

			methodsByPath[path].add(method);
		}

		const seenPaths = new Set<string>();
		for (const routeKey in routes) {
			const methodAndPath = routeKey.split(' ');
			const method = methodAndPath[0];
			const path = methodAndPath.slice(1).join(' ');

			const routeHandler = routes[routeKey];
			if (routeHandler === undefined) {
				throw(new Error(`internal error: routeHandler missing for routeKey ${routeKey}`));
			}

			let newRoute: RouteHandlerWithConfig;

			if (typeof routeHandler === 'function') {
				newRoute = {
					bodyType: 'parsed',
					handler: routeHandler
				};
			} else {
				newRoute = routeHandler;
			}

			if (method !== 'ERROR') {
				if (method === undefined || path === undefined) {
					newRoutes[routeKey] = newRoute;

					continue;
				}

				if (!validMethods.has(method)) {
					newRoutes[routeKey] = newRoute;

					continue;
				}
			}

			const validMethodsForPath = methodsByPath[path];

			let validMethodsForPathParts: string[] = [];
			if (validMethodsForPath !== undefined) {
				validMethodsForPath.add('OPTIONS');
				validMethodsForPathParts = Array.from(validMethodsForPath);
			} else {
				validMethodsForPathParts = [...Array.from(validMethods), 'OPTIONS'];
			}

			newRoutes[routeKey] = {
				...newRoute,
				async handler(...args: Parameters<RouteHandlerMethod<unknown>>) {
					// This is typed properly, but TS can't infer it here
					// @ts-ignore
					const retval = await newRoute.handler(...args);

					/* Add CORS headers to the response for the original route handler */
					if (retval.contentType === 'application/json' || retval.contentType === undefined) {
						if (!('headers' in retval) || retval.headers === undefined) {
							retval.headers = {};
						}
						retval.headers['Access-Control-Allow-Origin'] = '*';
					}

					return(retval);
				}
			};

			if (!seenPaths.has(path) && path !== '' && path !== undefined) {
				const corsRouteKey = `OPTIONS ${path}`;

				newRoutes[corsRouteKey] = {
					bodyType: 'none',
					async handler() {
						return({
							output: '',
							statusCode: 204,
							contentType: 'text/plain',
							headers: {
								'Access-Control-Allow-Origin': '*',
								'Access-Control-Allow-Methods': validMethodsForPathParts.join(', '),
								'Access-Control-Allow-Headers': 'Content-Type',
								'Access-Control-Max-Age': '86400'
							}
						});
					}
				};
				seenPaths.add(path);
			}
		}

		return(newRoutes);
	}

	async #getRoutes(): Promise<RoutesWithConfigs> {
		if (this.#routes === undefined) {
			const routes = this.#buildRoutes();
			this.#routes = routes;
			routes.catch(() => {
				if (this.#routes === routes) {
					this.#routes = undefined;
				}
			});
		}

		return(await this.#routes);
	}

	async #buildRoutes(): Promise<RoutesWithConfigs> {
		return(KeetaNetAnchorHTTPServer.addCORS({
			ERROR: async function(_ignore_params, postData) {
				const errorInfo = AssertHTTPErrorData(postData);

				const retval = {
					output: errorInfo.error,
					statusCode: errorInfo.statusCode ?? 400,
					contentType: errorInfo.contentType ?? 'text/plain'
				};

				return(retval);
			},
			...(await this.initRoutes(this.#config))
		}));
	}

	async #handleRequest(routes: RoutesWithConfigs, request: TransportRequest, timing: RequestTiming): Promise<TransportResponse> {
		/*
		 * Normalize the input URL by stripping leading slashes and
		 * combining it with the base URL to get the full URL for routing.
		 */
		const inputURLRaw = normalizeRequestPath(request.path);
		const inputURLObject = new URL(inputURLRaw, 'http://localhost');
		const inputURL = inputURLObject.pathname + (function() {
			if (inputURLObject.search === '') {
				return('');
			}

			return('?' + inputURLObject.searchParams.toString());
		})();
		const url = new URL(inputURL, request.origin);
		const method = request.method;

		const plainResponse = function(statusCode: number, body: string): TransportResponse {
			return({ statusCode, headers: { 'Content-Type': 'text/plain' }, body });
		};

		/*
		 * If the request is malformed, reject it immediately
		 */
		if (inputURLRaw.at(0) !== '/') {
			return(plainResponse(400, 'Bad Request'));
		}

		/*
		 * Lookup the route based on the request
		 */
		const requestedRouteAndParams = KeetaNetAnchorHTTPServer.routeFind(method, url, routes);
		if (requestedRouteAndParams === null) {
			return(plainResponse(404, 'Not Found'));
		}

		/*
		 * Extract the route handler and the parameters from
		 * the request
		 */
		const { route, params } = requestedRouteAndParams;

		/**
		 * Attempt to run the route, catch any errors
		 */
		let result: Awaited<ReturnType<RouteHandlerMethod>> | undefined = undefined;
		let generatedResult = false;
		try {
			let bodyData: JSONSerializable | Buffer | undefined;

			const shouldCheckBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

			if (typeof route === 'function') {
				throw(new Error('internal error: Route handler missing body type configuration, should have been added in addCORS'));
			}

			/**
			 * If POST'ing, PUT'ing, or PATCH'ing, read and parse the request body
			 */
			if (shouldCheckBody && route.bodyType !== 'none') {
				const bodySizeLimit = route.maxBodySize ?? MAX_REQUEST_SIZE;

				// Early rejection based on Content-Length header
				const contentLength = request.headers['content-length'];
				let declaredSize = Number.NaN;
				if (contentLength !== undefined) {
					declaredSize = Number.parseInt(contentLength, 10);
				}

				let data: Buffer | null = null;
				if (Number.isNaN(declaredSize) || declaredSize <= bodySizeLimit) {
					using bodyTimer = timing.startTime('http-request-body');
					data = await request.readBody(bodySizeLimit);
					bodyTimer.end();
				}

				if (data === null) {
					request.discardBody();

					return(plainResponse(413, 'Payload Too Large'));
				}

				if (route.bodyType === 'raw') {
					bodyData = data;
				} else if (route.bodyType === 'parsed' && request.headers['content-type'] === 'application/json') {
					try {
						// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
						bodyData = JSON.parse(data.toString('utf-8'));
					} catch {
						throw(new Error('Invalid JSON data'));
					}
				} else if (data.length > 0) {
					throw(new KeetaAnchorUserError('Unsupported content type'));
				}
			}

			/**
			 * Call the route handler
			 */
			result = await timing.runTimer('http-handler', async function() {
				// @ts-ignore
				return(await route.handler(params, bodyData, request.headers, url, { timing }));
			});

			generatedResult = true;
		} catch (err) {
			let logLevel: Lowercase<LogLevel> = 'error';
			if (KeetaAnchorError.isInstance(err)) {
				/*
				 * We're able to safely cast this here because the cast
				 * duplicates the logic.
				 */
				// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
				logLevel = err.logLevel.toLowerCase() as Lowercase<typeof err.logLevel>;
			}

			/**
			 * If an error occurs, log it and return an error page
			 */
			this.logger?.[logLevel]('KeetaAnchorHTTP.Server', err);

			/**
			 * If it is a user error, provide a user-friendly error page
			 */
			const errorHandlerRoute = routes['ERROR'];
			if (errorHandlerRoute !== undefined) {
				let errBody;
				if (KeetaAnchorError.isInstance(err) && err['userError']) {
					errBody = err.asErrorResponse('application/json');
				} else {
					errBody = {
						error: JSON.stringify({ ok: false, error: 'Internal Server Error' }),
						statusCode: 500,
						contentType: 'application/json'
					};
				}

				// @ts-ignore
				result = await errorHandlerRoute.handler(new Map(), errBody, request.headers, url, { timing });
				generatedResult = true;
			}

			if (!generatedResult) {
				/**
				 * Otherwise provide a generic error page
				 */
				return(plainResponse(500, 'Internal Server Error'));
			}
		}

		if (result === undefined) {
			throw(new Error('internal error: No result'));
		}

		const headers: TransportResponse['headers'] = {};
		for (const headerKey in result.headers ?? {}) {
			const headerValue = result.headers?.[headerKey];
			if (headerValue !== undefined) {
				headers[headerKey] = headerValue;
			}
		}
		headers['Content-Type'] = result.contentType ?? 'application/json';

		return({
			statusCode: result.statusCode ?? 200,
			headers,
			body: result.output
		});
	}

	async #syncLogger(): Promise<void> {
		if ('sync' in this.logger && typeof this.logger.sync === 'function') {
			try {
				await this.logger.sync();
			} catch {
				/* ignore errors */
			}
		}
	}

	private async main(onSetPort?: (port: number) => void): Promise<void> {
		this.logger?.debug('KeetaAnchorHTTP.Server', 'Starting HTTP server...');

		const port = this.port;

		const routes = await this.#getRoutes();

		const { Server } = await import('http');
		const server = new Server(async (request, response) => {
			const timing = new KeetaNetLib.RequestTiming();
			timing.log = this.logger;

			let fallbackProtocol = 'http';
			if ('encrypted' in request.socket && request.socket.encrypted === true) {
				fallbackProtocol = 'https';
			}
			const protocol = requestProtocol(request.headers['x-forwarded-proto'], fallbackProtocol);

			/*
			 * Get the Base URL from the request Host header (if
			 * available) or default to localhost. This is used
			 * to construct the full URL for routing.
			 */
			const origin = requestOrigin(protocol, request.headers.host);
			if (origin === null) {
				response.statusCode = 400;
				response.setHeader('Content-Type', 'text/plain');
				response.end('Bad Request');
				return;
			}

			const result = await this.#handleRequest(routes, {
				method: request.method ?? 'GET',
				path: request.url ?? '/',
				origin,
				headers: request.headers,
				readBody: async function(limit) {
					return(await readBody(request, limit));
				},
				discardBody: function() {
					request.resume();
				}
			}, timing);

			/*
			 * Finalize the response by adding the Server-Timing
			 * header, **writing the output**, syncing the logger and
			 * ending the response.
			 */
			response.statusCode = result.statusCode;
			for (const headerKey in result.headers) {
				const headerValue = result.headers[headerKey];
				if (headerValue !== undefined) {
					response.setHeader(headerKey, headerValue);
				}
			}

			const serverTiming = timing.toServerTimingHeader();
			if (serverTiming !== '') {
				response.setHeader('Server-Timing', serverTiming);
			}

			if (request.method !== 'HEAD' && !NULL_BODY_STATUSES.has(result.statusCode)) {
				response.write(result.body);
			}

			await this.#syncLogger();

			response.end();
		});
		this.#server = server;

		/**
		 * Create a promise to wait for the server to close
		 */
		const waiter = new Promise<void>((resolve) => {
			server.on('close', () => {
				this.logger?.debug('KeetaAnchorHTTP.Server', 'Server closed');
				resolve();
			});
		});

		/**
		 * Start listening on the port
		 */
		server.listen(port, () => {
			const address = server.address();
			if (address !== null && typeof address === 'object') {
				// @ts-ignore
				this.port = address.port;
				onSetPort?.(this.port);
			}
			this.logger?.debug('KeetaAnchorHTTP.Server', 'Listening on port:', this.port);
		});

		/**
		 * Wait for the server to close
		 */
		await waiter;
	}

	/**
	 * Serve one request without a listening socket, for a runtime with a
	 * fetch handler (Cloudflare Workers, Deno, Bun). Needs the `url` option.
	 */
	async fetch(request: Request): Promise<Response> {
		if (this.#server === undefined && this.#url === undefined && this.#urlParts?.hostname === undefined) {
			throw(new Error('A server that serves requests with fetch() needs the "url" option, with at least a hostname'));
		}

		this.#servingFetch = true;
		const routes = await this.#getRoutes();

		const timing = new KeetaNetLib.RequestTiming();
		timing.log = this.logger;

		const requestURL = new URL(request.url);
		const headers = headersToIncomingHTTPHeaders(request.headers);
		const protocol = requestProtocol(headers['x-forwarded-proto'], requestURL.protocol.slice(0, -1));
		const origin = requestOrigin(protocol, requestURL.host);
		if (origin === null) {
			return(new Response('Bad Request', { status: 400, headers: { 'Content-Type': 'text/plain' }}));
		}

		const result = await this.#handleRequest(routes, {
			method: request.method,
			path: requestURL.pathname + requestURL.search,
			origin,
			headers,
			readBody: async function(limit) {
				return(await readStreamBody(request.body, limit));
			},
			discardBody: function() {
				if (request.body !== null && !request.body.locked) {
					request.body.cancel().catch(function() {
						/* ignore errors */
					});
				}
			}
		}, timing);

		const responseHeaders = new Headers();
		for (const headerKey in result.headers) {
			const headerValue = result.headers[headerKey];
			if (headerValue !== undefined) {
				responseHeaders.set(headerKey, headerValue);
			}
		}

		const serverTiming = timing.toServerTimingHeader();
		if (serverTiming !== '') {
			responseHeaders.set('Server-Timing', serverTiming);
		}

		await this.#syncLogger();

		if (result.statusCode < 200 || result.statusCode > 599) {
			this.logger?.error('KeetaAnchorHTTP.Server', `Route returned status ${result.statusCode}, which a fetch() Response cannot carry`);

			return(new Response('Internal Server Error', { status: 500, headers: { 'Content-Type': 'text/plain' }}));
		}

		let body: string | Uint8Array | null = null;
		if (request.method !== 'HEAD' && !NULL_BODY_STATUSES.has(result.statusCode)) {
			if (typeof result.body === 'string') {
				body = result.body;
			} else {
				body = new Uint8Array(result.body.buffer, result.body.byteOffset, result.body.byteLength);
			}
		}

		return(new Response(body, { status: result.statusCode, headers: responseHeaders }));
	}

	/**
	 * Start the HTTP server and wait for it to be fully initialized.
	 */
	async start(): Promise<void> {
		/*
		 * Start the server and wait for it to be initialized before returning
		 */
		await new Promise<void>((resolve, reject) => {
			this.#serverPromise = this.main(function() {
				resolve();
			}).catch(function(error: unknown) {
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
				reject(error);
			});
		});
	}

	/**
	 * Wait for the server to terminate. This will only resolve once the
	 * server has been stopped.
	 */
	async wait(): Promise<void> {
		await this.#serverPromise;
	}

	/**
	 * Stop the HTTP server and wait for it to be fully terminated.
	 */
	async stop(): Promise<void> {
		this.#server?.close();
		// @ts-ignore
		this.#server = undefined;
		this.#routes = undefined;
		this.#servingFetch = false;
		await this.wait();
	}

	/**
	 * Get the URL of the server, which can be used to make requests to
	 * it.  This will use "localhost" as the hostname and the port that
	 * the server is listening on by default but can be overridden by
	 * setting a custom URL.
	 */
	get url(): string {
		const servedByFetch = this.#server === undefined && this.#servingFetch;
		if (!servedByFetch && (this.port === 0 || this.#server === undefined)) {
			throw(new Error('Server not started'));
		}

		if (this.#url !== undefined) {
			let newURL: string;
			if (typeof this.#url === 'string') {
				newURL = this.#url;
			} else if (this.#url instanceof URL || ('port' in this.#url && 'hostname' in this.#url && 'toString' in this.#url)) {
				newURL = this.#url.toString();
			} else if (typeof this.#url === 'function') {
				newURL = this.#url(this);
			} else {
				assertNever(this.#url);
			}

			const newURLObj = new URL(newURL);
			newURLObj.pathname = '/';
			newURLObj.search = '';

			const retval = newURLObj.toString();

			return(retval);
		}

		const urlObj = new URL('http://localhost');
		const port = this.#urlParts?.port ?? (servedByFetch ? undefined : this.port);
		if (port !== undefined) {
			urlObj.port = String(port);
		}
		urlObj.hostname = this.#urlParts?.hostname ?? 'localhost';
		urlObj.protocol = this.#urlParts?.protocol ?? 'http:';
		urlObj.pathname = '/';
		urlObj.search = '';

		const retval = urlObj.toString();

		return(retval);
	}

	set url(value: undefined | string | URL | ((object: this) => string)) {
		this.#urlParts = undefined;
		this.#url = value;
	}

	/**
	 * The context to verify a signed request against: the request as
	 * seen at this server's public URL, this server's replay guard, and
	 * whether it accepts legacy signatures.
	 */
	protected requestAuthContext(method: string, requestURL: URL, body?: RequestAuthContext['body']): RequestAuthContext {
		return({
			method,
			url: publicRequestURL(this.url, requestURL),
			body,
			replayGuard: this.replayGuard,
			acceptLegacySignatures: this.acceptLegacyRequestSignatures
		});
	}

	[Symbol.asyncDispose](): Promise<void> {
		return(this.stop());
	}
}
