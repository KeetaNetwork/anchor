import { expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const seed = 'D6986115BE7334E50DA8D73B1A4670A510E8BF47E8C5C9960B8F5248EC7D6E3D';
const fromToken = 'keeta_apl64yaimzvvlma5vnmoxjaumfrp42orbh7xpjpcopyfddqhrt3t45rl4tuc4';
const toToken = 'keeta_anv7zz6fklzsmklyn45llqvwewgcmpampavyh2agqywpmihq55e6e57yitk3m';
const userAccount = 'keeta_aabanoc5wzwlkwh4lyedwpeytxftpiuo7t6hywohhnigwg2c7j7lmyr555nh2ly';

function findWorkerdBinary(): string | null {
	try {
		const workerdModule: unknown = createRequire(import.meta.url)('workerd');
		if (typeof workerdModule === 'object' && workerdModule !== null && 'default' in workerdModule && typeof workerdModule.default === 'string') {
			return(workerdModule.default);
		}
	} catch {
		/* No prebuilt binary for this platform */
	}

	return(null);
}

const workerdBinary = findWorkerdBinary();

async function freePort(): Promise<number> {
	return(await new Promise(function(resolve, reject) {
		const probe = net.createServer();
		probe.on('error', reject);
		probe.listen(0, '127.0.0.1', function() {
			const address = probe.address();
			probe.close(function() {
				if (address === null || typeof address === 'string') {
					reject(new Error('No port'));
					return;
				}
				resolve(address.port);
			});
		});
	}));
}

const repositoryRoot = path.join(import.meta.dirname, '..', '..', '..');

async function runProcess(command: string, args: string[]): Promise<string> {
	return(await new Promise(function(resolve, reject) {
		const child = spawn(command, args, { cwd: repositoryRoot, stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', function(chunk: Uint8Array) {
			stdout += new TextDecoder().decode(chunk);
		});
		child.stderr.on('data', function(chunk: Uint8Array) {
			stderr += new TextDecoder().decode(chunk);
		});
		child.on('error', reject);
		child.on('close', function(code) {
			if (code !== 0) {
				reject(new Error(`${command} exited with code ${code}: ${stderr}`));
				return;
			}
			resolve(stdout);
		});
	}));
}

async function bundleWorker(outputDirectory: string): Promise<string[]> {
	const script = `
		import { rolldown } from 'rolldown';
		import typiaPlugin from '@typia/unplugin/rolldown';
		const [input, dir] = process.argv.slice(1);
		const bundle = await rolldown({
			input,
			platform: 'browser',
			logLevel: 'silent',
			resolve: { conditionNames: ['workerd', 'worker', 'browser', 'import', 'default'] },
			plugins: [typiaPlugin()]
		});
		const { output } = await bundle.write({ dir, format: 'esm', entryFileNames: 'worker.js' });
		await bundle.close();
		const names = output.filter((chunk) => chunk.type === 'chunk').map((chunk) => chunk.fileName);
		process.stdout.write(JSON.stringify(['worker.js', ...names.filter((name) => name !== 'worker.js')]));
	`;

	const stdout = await runProcess(process.execPath, ['--input-type=module', '--eval', script, path.join(import.meta.dirname, 'workerd.test.worker.ts'), outputDirectory]);
	const moduleNames: unknown = JSON.parse(stdout);
	if (!Array.isArray(moduleNames) || !moduleNames.every(function(name) { return(typeof name === 'string'); })) {
		throw(new Error(`Unexpected bundle output: ${stdout}`));
	}

	return(moduleNames);
}

async function startWorkerd(binary: string, workDirectory: string, moduleNames: string[]): Promise<{ baseURL: string; process: ChildProcess; }> {
	for (let attempt = 1; ; attempt++) {
		const port = await freePort();

		await fs.mkdir(path.join(workDirectory, 'storage'), { recursive: true });

		/* The compatibility date is before nodejs_compat became the default, so no Node.js built-in is available */
		await fs.writeFile(path.join(workDirectory, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [ (name = "main", worker = .worker), (name = "storage", disk = (path = "${path.join(workDirectory, 'storage')}", writable = true)) ],
	sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ]
);
const worker :Workerd.Worker = (
	modules = [ ${moduleNames.map(function(name) { return(`(name = "${name}", esModule = embed "${name}")`); }).join(', ')} ],
	bindings = [ (name = "SEED", text = "${seed}"), (name = "ANCHOR_STORAGE", durableObjectNamespace = "KeetaAnchorStorageDurableObject") ],
	durableObjectNamespaces = [ (className = "KeetaAnchorStorageDurableObject", uniqueKey = "anchor-storage", enableSql = true) ],
	durableObjectStorage = (localDisk = "storage"),
	compatibilityDate = "2024-09-01"
);
`);

		let stderr = '';
		const workerd = spawn(binary, ['serve', '--verbose', path.join(workDirectory, 'config.capnp')], { stdio: ['ignore', 'ignore', 'pipe'] });
		workerd.stderr.on('data', function(chunk: Uint8Array) {
			stderr += new TextDecoder().decode(chunk);
		});
		workerd.on('error', function(error) {
			stderr += `${String(error)}\n`;
		});

		/* Another process can take the port between freePort() and the bind */
		const deadline = Date.now() + 30_000;
		const started = await new Promise<boolean>(function(resolve) {
			const timer = setInterval(function() {
				if (stderr.includes('Listening on')) {
					clearInterval(timer);
					resolve(true);
				} else if (workerd.exitCode !== null || workerd.pid === undefined || stderr.includes('Address already in use') || Date.now() > deadline) {
					clearInterval(timer);
					resolve(false);
				}
			}, 50);
		});

		if (started) {
			return({ baseURL: `http://127.0.0.1:${port}`, process: workerd });
		}

		workerd.kill();
		if (attempt >= 3 || !stderr.includes('Address already in use')) {
			throw(new Error(`workerd did not start: ${stderr}`));
		}
	}
}

/* CI must run it; elsewhere, a platform without a prebuilt binary skips it */
test.skipIf(workerdBinary === null && process.env['CI'] !== 'true')('workerd: the client library, an FX server served by fetch() and Durable Object storage run without Node.js built-ins', async function() {
	if (workerdBinary === null) {
		throw(new Error('The "workerd" package has no binary for this platform'));
	}

	await using cleanup = new AsyncDisposableStack();

	const workDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'anchor-workerd-'));
	cleanup.defer(async function() {
		await fs.rm(workDirectory, { recursive: true, force: true });
	});

	const moduleNames = await bundleWorker(workDirectory);
	const workerd = await startWorkerd(workerdBinary, workDirectory, moduleNames);
	cleanup.defer(function() {
		workerd.process.kill();
	});

	const send = async function(pathname: string, init?: RequestInit): Promise<Response> {
		return(await fetch(new URL(pathname, workerd.baseURL), { ...init, signal: AbortSignal.timeout(30_000) }));
	};

	/* Account keys, signatures and encrypted containers work in the worker */
	const clientChecks = await send('/client-checks');
	expect(await clientChecks.json()).toEqual({
		account: userAccount,
		verified: true,
		plaintext: 'sealed in workerd'
	});

	/* An estimate needs only the configured rate, so the FX server answers it without the network */
	const estimate = await send('/api/getEstimate', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ request: { from: fromToken, to: toToken, amount: '100', affinity: 'from' }})
	});
	expect(estimate.status).toBe(200);
	expect(estimate.headers.get('Access-Control-Allow-Origin')).toBe('*');
	expect(await estimate.json()).toEqual({
		ok: true,
		estimate: {
			request: { from: fromToken, to: toToken, amount: '100', affinity: 'from' },
			convertedAmount: '0x3E8',
			expectedCost: { min: '0x5', max: '0x5', token: fromToken },
			requiresQuote: true
		}
	});

	const invalidEstimate = await send('/api/getEstimate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: { from: 'not a token' }}) });
	expect(invalidEstimate.status).toBe(400);

	const preflight = await send('/api/getEstimate', { method: 'OPTIONS' });
	expect(preflight.status).toBe(204);
	expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');

	/* Queue entries and replay guard claims live in a Durable Object, on its SQLite storage */
	const storageChecks = await send('/storage-checks');
	expect(await storageChecks.json()).toEqual({
		missingError: 'Error: Request with ID missing not found',
		claimedRequest: { step: 'first' },
		duplicateRefused: true,
		status: 'completed',
		worker: null,
		output: { done: true },
		replay: [true, false]
	});

	const missing = await send('/api/missing');
	expect(missing.status).toBe(404);
	expect(await missing.text()).toBe('Not Found');
}, 300000);
