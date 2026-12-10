import { expect, test } from 'vitest';
import * as HTTPServer from './index.js';
import { KeetaAnchorUserError } from '../error.js';
import crypto from 'crypto';
import * as http from 'node:http';
import { Buffer } from '../utils/buffer.js';
import { asleep } from '../utils/asleep.js';

function hashData(data: Buffer): Buffer {
	const hash = crypto.createHash('sha256');
	hash.update(data);
	return(hash.digest());
}

type SendRequest = (url: URL, init: RequestInit) => Promise<Response>;

function sendWithFetchHandler(server: { fetch(request: Request): Promise<Response> }): SendRequest {
	return(async function(url, init) {
		return(await server.fetch(new Request(url, init)));
	});
}

/* node:http keeps what the server sends, where fetch() drops the body of a null body status and cannot set Host */
async function nodeHTTPRequest(url: URL, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number | undefined; body: string; }> {
	return(await new Promise(function(resolve, reject) {
		const request = http.request(url, { headers }, function(response) {
			let body = '';
			response.setEncoding('utf8');
			response.on('data', function(chunk: string) {
				body += chunk;
			});
			response.on('end', function() {
				resolve({ status: response.statusCode, body });
			});
		});
		request.on('error', reject);
		request.end();
	}));
}

async function testHTTPRequest(serverURL: string, path: string, method: 'GET' | 'POST' | 'OPTIONS' | 'HEAD', body?: string, send: SendRequest = fetch): Promise<{ code: number; body: unknown }> {
	const fullURL = new URL(path, serverURL);

	const options: RequestInit = {
		method: method,
		headers: {
			'Accept': 'application/json'
		}
	};

	if (method === 'POST' && body !== undefined) {
		options.headers = {
			...options.headers,
			'Content-Type': 'application/json'
		};
		options.body = body;
	}

	const response = await send(fullURL, options);

	let responseBody: unknown;
	if (method === 'HEAD' || [204, 205, 304].includes(response.status)) {
		responseBody = await response.text();
	} else if (response.headers.get('Content-Type')?.includes('application/json')) {
		responseBody = await response.json();
	} else if (response.headers.get('Content-Type')?.includes('application/octet-stream')) {
		responseBody = await response.arrayBuffer();
	} else {
		responseBody = await response.text();
	}

	return({
		code: response.status,
		body: responseBody
	});
}

test('Basic Functionality', async function() {
	/*
	 * Test that the HTTP Server provides the routes defined
	 */
	{
		type ConfigWithAttr = HTTPServer.KeetaAnchorHTTPServerConfig & { attr: string; };

		await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<ConfigWithAttr> {
			protected async initRoutes(config: ConfigWithAttr): Promise<HTTPServer.Routes> {
				expect(config.attr).toBeDefined();

				const routes: HTTPServer.Routes = {};

				routes['GET /api/1'] = async function() {
					return({
						output: JSON.stringify({ message: 'GET /api/1 route works!' }),
						statusCode: 200
					});
				};

				routes['GET /api/2/:id'] = async function(params) {
					return({
						output: JSON.stringify({
							message: `GET /api/2 route works!`,
							params: [...params.entries()]
						}),
						statusCode: 200
					});
				};

				routes['POST /api/3/:id'] = routes['POST /api/3'] = async function(params, body) {
					return({
						output: JSON.stringify({
							message: `POST /api/3 route works!`,
							body: body,
							params: [...params.entries()]
						}),
						statusCode: 200
					});
				};

				routes['GET /binary-data'] = async function() {
					return({
						output: Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]),
						statusCode: 200,
						contentType: 'application/octet-stream'
					});
				};

				routes['GET /api/internal-server-error'] = async function() {
					throw(new Error(`Internal error ${crypto.randomUUID()}`));
				};

				routes['HEAD /api/1'] = async function() {
					return({ output: JSON.stringify({ message: 'HEAD /api/1 has no body' }), statusCode: 200 });
				};

				routes['GET /api/reset-content'] = async function() {
					return({ output: 'a body that the server drops', statusCode: 205 });
				};

				routes['GET /api/not-modified'] = async function() {
					return({ output: 'a body that the server drops', statusCode: 304 });
				};

				routes['GET /api/user-error'] = async function() {
					throw(new KeetaAnchorUserError('This is a user error'));
				};

				routes['POST /api/test-raw/:hash'] = {
					bodyType: 'raw',
					handler: async function(params, body) {
						const hashParam = params.get('hash');
						if (typeof hashParam !== 'string') {
							throw(new Error('Missing hash parameter'));
						}

						const gotHash = hashData(body);
						const expectedHash = Buffer.from(hashParam, 'hex');

						const equals = gotHash.compare(expectedHash) === 0;

						if (!equals) {
							throw(new Error('Hash does not match'));
						}

						return({ output: 'true' });
					}
				};

				// Wildcard route - captures variable-depth paths
				routes['GET /api/files/**'] = async function(params) {
					const wildcardPath = params.get('**');
					return({
						output: JSON.stringify({
							message: 'Wildcard route works!',
							path: wildcardPath
						}),
						statusCode: 200
					});
				};

				// Exact route that should take priority over wildcard
				routes['GET /api/files/special'] = async function() {
					return({
						output: JSON.stringify({
							message: 'Exact route takes priority!'
						}),
						statusCode: 200
					});
				};

				// Wildcard with path parameter (defined before /api/** for priority)
				routes['GET /api/users/:id/**'] = async function(params) {
					const userId = params.get('id');
					const wildcardPath = params.get('**');
					return({
						output: JSON.stringify({
							message: 'Wildcard with param!',
							id: userId,
							path: wildcardPath
						}),
						statusCode: 200
					});
				};

				// Fallback wildcard
				routes['GET /api/**'] = async function(params) {
					const wildcardPath = params.get('**');
					return({
						output: JSON.stringify({
							message: 'Less specific wildcard!',
							path: wildcardPath
						}),
						statusCode: 200
					});
				};

				return(routes);
			}
		})({ port: 0, attr: 'test-attribute' });

		/*
		 * Start the server to ensure that the routes are initialized and available.
		 */
		await server.start();

		/*
		 * After starting the server, we expect that the URL is
		 * defined and accessible.
		 */
		expect(server.url).toBeDefined();

		const testRawPostBody = JSON.stringify({ test: 'data' });
		const testRawPostHash = hashData(Buffer.from(testRawPostBody)).toString('hex');

		/*
		 * Make some requests to the server to verify that the routes
		 * work as expected.
		*/
		const checks = [{
			method: 'GET',
			path: '/api/1',
			responseMatch: {
				message: 'GET /api/1 route works!'
			}
		}, {
			method: 'GET',
			path: '/api/2/123',
			responseMatch: {
				message: 'GET /api/2 route works!',
				params: [['id', '123']]
			}
		}, {
			method: 'POST',
			path: '/api/3',
			body: {
				data: 'test-data'
			},
			responseMatch: {
				message: 'POST /api/3 route works!',
				body: {
					data: 'test-data'
				},
				params: []
			}
		}, {
			method: 'POST',
			path: '/api/3/456',
			body: {
				data: 'test-data'
			},
			responseMatch: {
				message: 'POST /api/3 route works!',
				body: {
					data: 'test-data'
				},
				params: [['id', '456']]
			}
		}, {
			method: 'GET',
			path: '/api/does-not-exist',
			responseMatch: {
				message: 'Less specific wildcard!',
				path: 'does-not-exist'
			}
		}, {
			method: 'GET',
			path: '/other/does-not-exist',
			statusCode: 404
		}, {
			method: 'OPTIONS',
			path: '/api/1',
			statusCode: 204,
			responseMatch: ''
		}, {
			method: 'HEAD',
			path: '/api/1',
			statusCode: 200,
			responseMatch: ''
		}, {
			method: 'GET',
			path: '/api/reset-content',
			statusCode: 205,
			responseMatch: ''
		}, {
			method: 'GET',
			path: '/api/not-modified',
			statusCode: 304,
			responseMatch: ''
		}, {
			method: 'GET',
			path: '/api/internal-server-error',
			statusCode: 500,
			responseMatch: {
				ok: false,
				error: 'Internal Server Error'
			}
		}, {
			method: 'GET',
			path: '/api/user-error',
			statusCode: 400,
			responseMatch: {
				ok: false,
				error: 'This is a user error'
			}
		}, {
			method: 'GET',
			path: '/binary-data',
			statusCode: 200,
			responseMatchBinary: Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
		}, {
			method: 'POST',
			path: `/api/test-raw/${testRawPostHash}`,
			body: testRawPostBody,
			statusCode: 200
		},
		{
			method: 'POST',
			path: `/api/test-raw/${testRawPostHash}`,
			body: `${testRawPostBody} `,
			statusCode: 500
		},
		// Wildcard route tests
		{
			method: 'GET',
			path: '/api/files/user/abc123/documents/report.pdf',
			responseMatch: {
				message: 'Wildcard route works!',
				path: 'user/abc123/documents/report.pdf'
			}
		},
		{
			method: 'GET',
			path: '/api/files/simple.txt',
			responseMatch: {
				message: 'Wildcard route works!',
				path: 'simple.txt'
			}
		},
		// Exact route takes priority over wildcard
		{
			method: 'GET',
			path: '/api/files/special',
			responseMatch: {
				message: 'Exact route takes priority!'
			}
		},
		// Trailing slash falls through to /api/*
		{
			method: 'GET',
			path: '/api/files/',
			responseMatch: {
				message: 'Less specific wildcard!',
				path: 'files'
			}
		},
		// Multiple trailing slashes fall through to /api/*
		{
			method: 'GET',
			path: '/api/files///',
			responseMatch: {
				message: 'Less specific wildcard!',
				path: 'files'
			}
		},
		// Trailing slash after content is stripped
		{
			method: 'GET',
			path: '/api/files/folder/',
			responseMatch: {
				message: 'Wildcard route works!',
				path: 'folder'
			}
		},
		// Falls through to /api/*
		{
			method: 'GET',
			path: '/api/other/something',
			responseMatch: {
				message: 'Less specific wildcard!',
				path: 'other/something'
			}
		},
		// More specific wildcard takes priority
		{
			method: 'GET',
			path: '/api/files/doc.txt',
			responseMatch: {
				message: 'Wildcard route works!',
				path: 'doc.txt'
			}
		},
		// Wildcard with path parameter
		{
			method: 'GET',
			path: '/api/users/abc123/documents/report.pdf',
			responseMatch: {
				message: 'Wildcard with param!',
				id: 'abc123',
				path: 'documents/report.pdf'
			}
		},
		// Wildcard with path parameter (single segment)
		{
			method: 'GET',
			path: '/api/users/user42/file.txt',
			responseMatch: {
				message: 'Wildcard with param!',
				id: 'user42',
				path: 'file.txt'
			}
		}] as const;

		/* Every check runs through the listening socket and through fetch() */
		for (const check of checks.flatMap(function(entry) { return([{ ...entry, send: fetch }, { ...entry, send: sendWithFetchHandler(server) }]); })) {
			let body;
			if ('body' in check) {
				if (typeof check.body === 'string') {
					body = check.body;
				} else {
					body = JSON.stringify(check.body);
				}
			}

			const response = await testHTTPRequest(server.url, check.path, check.method, body, check.send);

			if ('statusCode' in check) {
				expect(response.code).toBe(check.statusCode);
			} else {
				expect(response.code).toBe(200);
			}

			if ('responseMatchBinary' in check) {
				expect(response.body).toBeInstanceOf(ArrayBuffer);
				if (!(response.body instanceof ArrayBuffer)) {
					throw(new Error('Unexpected non-ArrayBuffer response body'));
				}
				const responseBuffer = Buffer.from(response.body);
				expect(responseBuffer.toString('base64')).toEqual(check.responseMatchBinary.toString('base64'));
			} else if ('responseMatch' in check && typeof check.responseMatch === 'string') {
				expect(response.body).toBe(check.responseMatch);
			} else if ('responseMatch' in check) {
				expect(response.body).toMatchObject(check.responseMatch);
			}
		}

		expect(await nodeHTTPRequest(new URL('/api/reset-content', server.url))).toEqual({ status: 205, body: '' });

		/*
		 * Ensure we can update the URL
		 */
		const urlChecks: {
			in: string | URL | undefined | ((serverObj: typeof server | InstanceType<typeof HTTPServer.KeetaNetAnchorHTTPServer>) => string);
			out: string | ((serverObj: { port: number }) => string);
		}[] = [
			{ in: 'http://example.com/foo', out: 'http://example.com/' },
			{ in: 'https://example.com:8080/bar/baz', out: 'https://example.com:8080/' },
			{ in: 'https://example.com:8080/bar/baz?a=b', out: 'https://example.com:8080/' },
			{ in: new URL('http://localhost:3000/some/path'), out: 'http://localhost:3000/' },
			{ in: undefined, out: function(serverObj) { return(`http://localhost:${serverObj.port}/`); } },
			{
				in: function(serverObj: typeof server | InstanceType<typeof HTTPServer.KeetaNetAnchorHTTPServer>) {
					return('http://localhost:' + String(serverObj.port) + '/some/other/path');
				},
				out: function(serverObj) {
					return('http://localhost:' + String(serverObj.port) + '/');
				}
			}
		];
		for (const urlCheck of urlChecks) {
			server.url = urlCheck.in;

			let outCheck: string;
			if (typeof urlCheck.out === 'function') {
				outCheck = urlCheck.out(server);
			} else {
				outCheck = urlCheck.out;
			}

			expect(server.url).toBe(outCheck);
		}

		/*
		 * Same URL checks, plus some more supported by the
		 * constructor configuration `url` option
		 */
		const constructionURLChecks: {
			in: ConstructorParameters<typeof HTTPServer.KeetaNetAnchorHTTPServer<ConfigWithAttr>>[0]['url'];
			out: string | ((serverObj: { port: number }) => string);
		}[] = [
			...urlChecks,
			{
				in: {
					hostname: 'example.com'
				},
				out: function(serverObj) {
					return('http://example.com:' + String(serverObj.port) + '/');
				}
			}, {
				in: {
					protocol: 'https:',
					port: 443
				},
				out: 'https://localhost/'
			}
		];

		for (const urlCheck of constructionURLChecks) {
			await using tempServer = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<ConfigWithAttr> {
				protected async initRoutes(_ignore_config: ConfigWithAttr): Promise<HTTPServer.Routes> {
					const routes: HTTPServer.Routes = {};
					return(routes);
				}
			})({
				url: urlCheck.in,
				attr: 'test'
			});

			await tempServer.start();

			let outCheck: string;
			if (typeof urlCheck.out === 'function') {
				outCheck = urlCheck.out(tempServer);
			} else {
				outCheck = urlCheck.out;
			}

			expect(tempServer.url).toBe(outCheck);
		}

		/*
		 * A server that is never started serves fetch() at its
		 * configured URL, and needs that URL to do so
		 */
		{
			class EmptyServer extends HTTPServer.KeetaNetAnchorHTTPServer<ConfigWithAttr> {
				protected async initRoutes(_ignore_config: ConfigWithAttr): Promise<HTTPServer.Routes> {
					return({
						'GET /api/url': async () => ({ output: JSON.stringify({ url: this.url }) }),
						'GET /api/early-hints': async () => ({ output: '', statusCode: 103 }),
						'GET /api/beyond-range': async () => ({ output: '', statusCode: 600 })
					});
				}
			}

			const fetchOnlyServer = new EmptyServer({ url: 'https://anchor.example/some/path', attr: 'test' });
			expect(await testHTTPRequest('https://anchor.example', '/api/url', 'GET', undefined, sendWithFetchHandler(fetchOnlyServer))).toEqual({ code: 200, body: { url: 'https://anchor.example/' }});
			expect(await testHTTPRequest('https://anchor.example', '/api/missing', 'GET', undefined, sendWithFetchHandler(fetchOnlyServer))).toEqual({ code: 404, body: 'Not Found' });
			expect(await testHTTPRequest('https://anchor.example', '/api/early-hints', 'GET', undefined, sendWithFetchHandler(fetchOnlyServer))).toEqual({ code: 500, body: 'Internal Server Error' });
			expect(await testHTTPRequest('https://anchor.example', '/api/beyond-range', 'GET', undefined, sendWithFetchHandler(fetchOnlyServer))).toEqual({ code: 500, body: 'Internal Server Error' });

			const hostnameServer = new EmptyServer({ url: { hostname: 'anchor.example', protocol: 'https:' }, attr: 'test' });
			expect(await testHTTPRequest('https://anchor.example', '/api/url', 'GET', undefined, sendWithFetchHandler(hostnameServer))).toEqual({ code: 200, body: { url: 'https://anchor.example/' }});

			await expect(new EmptyServer({ attr: 'test' }).fetch(new Request('https://anchor.example/api/url'))).rejects.toThrow('A server that serves requests with fetch() needs the "url" option, with at least a hostname');
		}

		/*
		 * We call stop manually here to verify that it works,
		 * but if we did not call it, the server would be stopped
		 * automatically when the test function exits due to the
		 * use of `await using`.
		 */
		await server.stop();

		/*
		 * After stopping the server, we expect that accessing the URL will throw an error.
		 */
		expect(function() {
			return(server.url);
		}).toThrow();
	}
}, 90000);

test('Wildcard specificity: most specific route wins regardless of definition order', async function() {
	// Define routes in reverse specificity order
	const server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /api/**'] = async function(params) {
				return({
					output: JSON.stringify({ handler: 'catch-all', path: params.get('**') }),
					statusCode: 200
				});
			};

			routes['GET /api/files/**'] = async function(params) {
				return({
					output: JSON.stringify({ handler: 'files', path: params.get('**') }),
					statusCode: 200
				});
			};

			routes['GET /api/files/images/**'] = async function(params) {
				return({
					output: JSON.stringify({ handler: 'images', path: params.get('**') }),
					statusCode: 200
				});
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	const cases = [
		{ path: '/api/other/thing', expectedHandler: 'catch-all' },
		{ path: '/api/files/doc.txt', expectedHandler: 'files' },
		{ path: '/api/files/images/photo.png', expectedHandler: 'images' },
		{ path: '/api/files/images/vacation/beach.jpg', expectedHandler: 'images' }
	];

	for (const testCase of cases) {
		const response = await testHTTPRequest(server.url, testCase.path, 'GET');
		expect(response.code).toBe(200);
		expect(response.body).toMatchObject({ handler: testCase.expectedHandler });
	}

	await server.stop();
}, 30000);

test('Request origin: honors X-Forwarded-Proto, defaults to http, and refuses a protocol and Host that cannot make a URL', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /protocol'] = async function(_params, _body, _headers, requestUrl) {
				return({
					output: JSON.stringify({ protocol: requestUrl.protocol }),
					statusCode: 200
				});
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	const cases = [
		{ header: 'https', expected: 'https:' },
		{ header: 'http', expected: 'http:' },
		{ header: 'https, http', expected: 'https:' },
		{ header: undefined, expected: 'http:' },
		{ header: 'not a scheme', expected: 'http:' }
	];

	for (const testCase of cases) {
		const headers: { [key: string]: string; } = { 'Accept': 'application/json' };
		if (testCase.header !== undefined) {
			headers['X-Forwarded-Proto'] = testCase.header;
		}

		const response = await fetch(new URL('/protocol', server.url), {
			method: 'GET',
			headers: headers
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ protocol: testCase.expected });

		const fetchHandlerResponse = await server.fetch(new Request('http://anchor.example/protocol', { headers }));
		expect(await fetchHandlerResponse.json()).toMatchObject({ protocol: testCase.expected });
	}

	expect(await nodeHTTPRequest(new URL('/protocol', server.url), { 'Host': 'a b' })).toEqual({ status: 400, body: 'Bad Request' });

	/* A forwarded protocol that cannot have a port does not make a URL with the port of the Host */
	const invalidOriginResponse = await server.fetch(new Request('http://anchor.example:8443/protocol', { headers: { 'X-Forwarded-Proto': 'file' }}));
	expect({ status: invalidOriginResponse.status, body: await invalidOriginResponse.text() }).toEqual({ status: 400, body: 'Bad Request' });

	/* The server still answers after the invalid request */
	const afterInvalidHost = await fetch(new URL('/protocol', server.url));
	expect(await afterInvalidHost.json()).toEqual({ protocol: 'http:' });

	await server.stop();
}, 30000);

test('maxBodySize: rejects oversized requests', async function() {
	const MAX_BODY = 64;
	let handlerCalled = false;

	const server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['PUT /api/upload'] = {
				bodyType: 'raw',
				maxBodySize: MAX_BODY,
				handler: async function() {
					handlerCalled = true;
					return({ output: JSON.stringify({ ok: true }), statusCode: 200 });
				}
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	// Request with Content-Length exceeding maxBodySize should get 413
	handlerCalled = false;
	const oversizedResponse = await fetch(new URL('/api/upload', server.url), {
		method: 'PUT',
		headers: { 'Content-Type': 'application/octet-stream' },
		body: Buffer.alloc(MAX_BODY + 1)
	});
	expect(oversizedResponse.status).toBe(413);
	expect(handlerCalled).toBe(false);

	// Request within maxBodySize should succeed
	handlerCalled = false;
	const okResponse = await fetch(new URL('/api/upload', server.url), {
		method: 'PUT',
		headers: { 'Content-Type': 'application/octet-stream' },
		body: Buffer.alloc(MAX_BODY)
	});
	expect(okResponse.status).toBe(200);
	expect(handlerCalled).toBe(true);

	await server.stop();
}, 30000);

async function requestServerTiming(serverURL: string, path: string, init?: RequestInit): Promise<{ status: number; sections: string[] | null; durations: { [section: string]: number; } | null; }> {
	const response = await fetch(new URL(path, serverURL), init);
	await response.arrayBuffer();

	const header = response.headers.get('Server-Timing');
	if (header === null) {
		return({ status: response.status, sections: null, durations: null });
	}

	const durations: { [section: string]: number; } = {};
	const sections = header.split(', ').map(function(entry) {
		const [section = '', duration = ''] = entry.split(';dur=');
		expect(duration).toMatch(/^\d+$/);
		durations[section] = parseInt(duration, 10);

		return(section);
	});

	return({ status: response.status, sections: sections, durations: durations });
}

test('Server-Timing: reports server and handler sections on every response', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /timed'] = async function(_ignore_params, _ignore_body, _ignore_headers, _ignore_url, { timing }) {
				await timing.runTimer('lookup', async function() {
					return(true);
				});

				return({ output: JSON.stringify({ ok: true }) });
			};

			routes['POST /echo'] = async function(_ignore_params, body) {
				return({ output: JSON.stringify(body) });
			};

			routes['GET /fails'] = async function() {
				throw(new Error('internal failure'));
			};

			routes['POST /empty'] = async function() {
				return({ output: JSON.stringify({ ok: true }) });
			};

			routes['DELETE /item'] = async function() {
				return({ output: JSON.stringify({ deleted: true }) });
			};

			routes['GET /user-error'] = async function() {
				throw(new KeetaAnchorUserError('bad input'));
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	expect(await requestServerTiming(server.url, '/timed')).toMatchObject({ status: 200, sections: ['http-handler-1', 'lookup-0'] });
	expect(await requestServerTiming(server.url, '/echo', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ hello: 'world' })
	})).toMatchObject({ status: 200, sections: ['http-request-body-0', 'http-handler-1'] });
	expect(await requestServerTiming(server.url, '/fails')).toMatchObject({ status: 500, sections: ['http-handler-0'] });
	expect(await requestServerTiming(server.url, '/user-error')).toMatchObject({ status: 400, sections: ['http-handler-0'] });
	expect(await requestServerTiming(server.url, '/empty', { method: 'POST' })).toMatchObject({ status: 200, sections: ['http-request-body-0', 'http-handler-1'] });
	expect(await requestServerTiming(server.url, '/item', { method: 'DELETE' })).toMatchObject({ status: 200, sections: ['http-request-body-0', 'http-handler-1'] });
	expect(await requestServerTiming(server.url, '/missing')).toMatchObject({ status: 404, sections: null });
}, 30000);

test('Server-Timing: duration is present and nested sections add up', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /timed'] = async function(_ignore_params, _ignore_body, _ignore_headers, _ignore_url, { timing }) {
				await timing.runTimer('lookup', async function() {
					await timing.runTimer('read', async function() {
						await asleep(5);
					});
					await timing.runTimer('parse', async function() {
						await asleep(50);
					});
				});
				await timing.runTimer('render', async function() {
					await asleep(10);
				});

				return({ output: JSON.stringify({ ok: true }) });
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	const timed = await requestServerTiming(server.url, '/timed');
	expect(timed).toMatchObject({ status: 200, sections: ['http-handler-4', 'lookup-2', 'read-0', 'parse-1', 'render-3'] });

	const duration = function(section: string): number {
		const value = timed.durations?.[section];
		if (value === undefined) {
			throw(new Error(`internal error: section ${section} missing`));
		}

		return(value);
	};

	expect(duration('read-0')).toBeGreaterThanOrEqual(4);
	expect(duration('parse-1')).toBeGreaterThanOrEqual(49);
	expect(duration('render-3')).toBeGreaterThanOrEqual(9);
	expect(duration('lookup-2')).toBeGreaterThanOrEqual(duration('read-0') + duration('parse-1'));
	expect(duration('http-handler-4')).toBeGreaterThanOrEqual(duration('lookup-2') + duration('render-3'));
}, 30000);

test('Server-Timing: a streamed request body is timed', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['POST /echo'] = async function(_ignore_params, body) {
				return({ output: JSON.stringify(body) });
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	const chunks = ['{"hello":', '"world"}'];
	const body = new ReadableStream({
		pull: async function(controller) {
			const chunk = chunks.shift();
			if (chunk === undefined) {
				controller.close();
				return;
			}

			controller.enqueue(new TextEncoder().encode(chunk));
			await asleep(50);
		}
	});

	const init: RequestInit & { duplex: 'half'; } = {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: body,
		duplex: 'half'
	};

	const streamed = await requestServerTiming(server.url, '/echo', init);
	expect(streamed).toMatchObject({ status: 200, sections: ['http-request-body-0', 'http-handler-1'] });
	expect(streamed.durations?.['http-request-body-0']).toBeGreaterThanOrEqual(49);
}, 30000);

test('Server-Timing: repeated sections are kept apart and unfinished ones are left out', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /repeat'] = async function(_ignore_params, _ignore_body, _ignore_headers, _ignore_url, { timing }) {
				await timing.runTimer('db', async function() {
					return(true);
				});
				await timing.runTimer('db', async function() {
					return(true);
				});
				timing.startTime('pending');

				return({ output: JSON.stringify({ ok: true }) });
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	expect(await requestServerTiming(server.url, '/repeat')).toMatchObject({ status: 200, sections: ['http-handler-2', 'db-0', 'db-1'] });
}, 30000);

test('Server-Timing: sections with invalid names fail the request', async function() {
	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /work'] = async function(_ignore_params, _ignore_body, _ignore_headers, url, { timing }) {
				/*
				 * There isn't an immediately obvious scenario where a user
				 * modifiable field would go into a timer but it allows for
				 * easy testing and gets ahead of the - admittedly unlikely -
				 * case where a developer put in escape characters
				 */
				await timing.runTimer(`work-${url.searchParams.get('name')}`, async function() {
					return(true);
				});

				return({ output: JSON.stringify({ ok: true }) });
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	expect(await requestServerTiming(server.url, '/work?name=a_1')).toMatchObject({ status: 200, sections: ['http-handler-1', 'work-a_1-0'] });
	expect(await requestServerTiming(server.url, '/work?name=a%0Ab')).toMatchObject({ status: 500, sections: ['http-handler-0'] });
	expect(await requestServerTiming(server.url, '/work?name=a,%20b;dur=999')).toMatchObject({ status: 500, sections: ['http-handler-0'] });
	expect(await requestServerTiming(server.url, '/work?name=a/b')).toMatchObject({ status: 500, sections: ['http-handler-0'] });
}, 30000);

test('Server-Timing: parallel requests each get their own timing', async function() {
	let handlersStarted = 0;
	let releaseHandlers: () => void = function() {};
	const allHandlersStarted = new Promise<void>(function(resolve) {
		releaseHandlers = resolve;
	});

	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			const routes: HTTPServer.Routes = {};

			routes['GET /work/:name'] = async function(params, _ignore_body, _ignore_headers, _ignore_url, { timing }) {
				await timing.runTimer(`work-${params.get('name')}`, async function() {
					handlersStarted++;
					if (handlersStarted === 3) {
						releaseHandlers();
					}

					await allHandlersStarted;
				});

				return({ output: JSON.stringify({ ok: true }) });
			};

			return(routes);
		}
	})({ port: 0 });

	await server.start();

	const [first, second, third] = await Promise.all([
		requestServerTiming(server.url, '/work/a'),
		requestServerTiming(server.url, '/work/b'),
		requestServerTiming(server.url, '/work/a')
	]);

	expect(first).toMatchObject({ status: 200, sections: ['http-handler-1', 'work-a-0'] });
	expect(second).toMatchObject({ status: 200, sections: ['http-handler-1', 'work-b-0'] });
	expect(third).toMatchObject({ status: 200, sections: ['http-handler-1', 'work-a-0'] });
}, 30000);

/**
 * Send `chunks` as a chunked request body (no Content-Length), so only
 * the streaming check can enforce the limit.
 */
async function sendChunked(url: URL, method: string, contentType: string, chunks: Buffer[]): Promise<number> {
	return(await new Promise(function(resolve, reject) {
		const request = http.request(url, { method, headers: { 'Content-Type': contentType, 'Transfer-Encoding': 'chunked' }}, function(response) {
			response.resume();
			response.on('end', function() {
				resolve(response.statusCode ?? 0);
			});
		});
		request.on('error', reject);
		for (const chunk of chunks) {
			request.write(chunk);
		}
		request.end();
	}));
}

test('body limit: a chunked body over the limit is refused with 413 before the handler runs', async function() {
	const MAX_BODY = 1024;
	let handlerCalled = false;

	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			return({
				'PUT /api/upload': {
					bodyType: 'raw',
					maxBodySize: MAX_BODY,
					handler: async function() {
						handlerCalled = true;
						return({ output: JSON.stringify({ ok: true }) });
					}
				}
			});
		}
	})({ port: 0 });
	await server.start();

	/* 1023 bytes, then 2 more: only the last chunk crosses the limit */
	const over = await sendChunked(new URL('/api/upload', server.url), 'PUT', 'application/octet-stream', [ Buffer.alloc(MAX_BODY - 1), Buffer.alloc(2) ]);
	expect(over).toBe(413);
	expect(handlerCalled).toBe(false);

	const atLimit = await sendChunked(new URL('/api/upload', server.url), 'PUT', 'application/octet-stream', Array.from({ length: 16 }, function() { return(Buffer.alloc(MAX_BODY / 16)); }));
	expect(atLimit).toBe(200);
	expect(handlerCalled).toBe(true);

	/* fetch() reads a streamed body under the same limit */
	const sendStream = async function(chunks: Buffer[]): Promise<number> {
		const init: RequestInit & { duplex: 'half' } = {
			method: 'PUT',
			headers: { 'Content-Type': 'application/octet-stream' },
			body: new ReadableStream({
				start(controller) {
					for (const chunk of chunks) {
						controller.enqueue(new Uint8Array(chunk));
					}
					controller.close();
				}
			}),
			duplex: 'half'
		};

		const response = await server.fetch(new Request(new URL('/api/upload', server.url), init));
		return(response.status);
	};

	handlerCalled = false;
	expect(await sendStream([ Buffer.alloc(MAX_BODY - 1), Buffer.alloc(2) ])).toBe(413);
	expect(handlerCalled).toBe(false);
	expect(await sendStream([ Buffer.alloc(MAX_BODY / 2), Buffer.alloc(MAX_BODY / 2) ])).toBe(200);
	expect(handlerCalled).toBe(true);
}, 30000);

test('body limit: a route without its own limit refuses a JSON body over 1 MiB', async function() {
	let handlerCalled = false;

	await using server = new (class extends HTTPServer.KeetaNetAnchorHTTPServer<HTTPServer.KeetaAnchorHTTPServerConfig> {
		protected async initRoutes(): Promise<HTTPServer.Routes> {
			return({
				'POST /api/echo': async function() {
					handlerCalled = true;
					return({ output: JSON.stringify({ ok: true }) });
				}
			});
		}
	})({ port: 0 });
	await server.start();

	const big = JSON.stringify({ data: 'x'.repeat(1024 * 1024) });
	const status = await sendChunked(new URL('/api/echo', server.url), 'POST', 'application/json', [ Buffer.from(big) ]);
	expect(status).toBe(413);
	expect(handlerCalled).toBe(false);

	const small = await sendChunked(new URL('/api/echo', server.url), 'POST', 'application/json', [ Buffer.from(JSON.stringify({ data: 'x' })) ]);
	expect(small).toBe(200);
}, 30000);
