import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Buffer } from '../../lib/utils/buffer.js';
import type { ScramToolchainPin } from './build-image.js';
import { BUILD_DOCKERFILE, BUILD_PLATFORM, SCRAM_VERSION, buildDockerfile, buildImageTag, validateScramPin } from './build-image.js';
import type { CommandRunner } from './verify.js';
import { ensureBuildImage, exportInterface, libraryHash, parseScramManifest, verifiableBuild } from './verify.js';
import { ContractVerifier } from './verifier.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) {
		await step();
	}
});

const CONTRACT = `keeta_${'a'.repeat(60)}`;
const COMMIT = 'c'.repeat(40);
const INTERFACE = { format: 'keeta-contract-interface', name: 'example', instruction: 'Instruction', accounts: [], views: [], types: {}};

/**
 * Docker and git, faked: `cargo metadata` names the package, the build
 * writes `program` to the mounted output, the interface export prints
 * INTERFACE, and a clone copies `repository`'s files.
 */
function fakeRunner(program: () => Buffer, calls: string[][]): CommandRunner {
	return(async (command, args) => {
		calls.push([command, ...args]);
		if (command === 'git') {
			if (args[0] === 'clone') {
				const dir = args.at(-1) ?? '';
				await mkdir(join(dir, 'example', 'src'), { recursive: true });
				await writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["example"]\n');
				await writeFile(join(dir, 'example', 'Cargo.toml'), '[package]\nname = "example"\n');
				await writeFile(join(dir, 'example', 'src', 'lib.rs'), 'pub fn contract_interface() {}\n');
				await mkdir(join(dir, 'sdk', 'src'), { recursive: true });
				await writeFile(join(dir, 'sdk', 'Cargo.toml'), '[package]\nname = "sdk"\n');
				await writeFile(join(dir, 'sdk', 'src', 'lib.rs'), '// the contract SDK\n');
				await mkdir(join(dir, 'other', 'src'), { recursive: true });
				await writeFile(join(dir, 'other', 'src', 'lib.rs'), '// not the example\n');
			}
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (args[0] === 'image') {
			return({ code: 0, stdout: '', stderr: '' });
		}
		// The step's script is passed in the environment, not as an argument.
		const script = args.find((arg) => arg.startsWith('KEETA_STEP='))?.slice('KEETA_STEP='.length) ?? '';
		if (script.includes('cargo fetch')) {
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (script.includes('cargo metadata')) {
			// The workspace has another contract, which the example does not use: its files are not part of the verification.
			// The example builds with the SDK, a local package: a library, listed apart from the example's own files.
			const packages = [
				{ id: 'example 0.1.0', name: 'example', version: '0.1.0', manifest_path: '/build/example/Cargo.toml', source: null },
				{ id: 'sdk 0.2.0', name: 'sdk', version: '0.2.0', manifest_path: '/build/sdk/Cargo.toml', source: null },
				{ id: 'other 0.1.0', name: 'other', manifest_path: '/build/other/Cargo.toml', source: null },
				{ id: 'borsh 1.0.0', name: 'borsh', manifest_path: '/root/.cargo/registry/borsh/Cargo.toml', source: 'registry+https://github.com/rust-lang/crates.io-index' }
			];
			const resolve = { nodes: [{ id: 'example 0.1.0', dependencies: ['borsh 1.0.0', 'sdk 0.2.0'] }, { id: 'sdk 0.2.0', dependencies: [] }, { id: 'other 0.1.0', dependencies: [] }, { id: 'borsh 1.0.0', dependencies: [] }] };
			return({ code: 0, stdout: JSON.stringify({ packages, resolve }), stderr: '' });
		}
		if (script.includes('cargo-build-sbf')) {
			const mount = args[args.indexOf('-v', args.indexOf('-v') + 1) + 1] ?? '';
			await writeFile(join(mount.replace(/:\/out$/u, ''), 'example.so'), program());
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (script.includes('cargo run')) {
			return({ code: 0, stdout: JSON.stringify(INTERFACE), stderr: '' });
		}
		return({ code: 1, stdout: '', stderr: `unexpected ${script}` });
	});
}

async function verifier(program: () => Buffer, codeHash: string) {
	const dataDir = await mkdtemp(join(tmpdir(), 'keeta-verifier-test-'));
	cleanup.push(async () => await rm(dataDir, { recursive: true, force: true }));
	const calls: string[][] = [];
	const service = new ContractVerifier({
		dataDir,
		codeHashOf: async (contract) => (contract === CONTRACT ? codeHash : null),
		run: fakeRunner(program, calls)
	});
	const url = await service.start();
	cleanup.push(async () => await service.stop());
	return({ url, calls });
}

async function until(url: string, contract: string, done: (status: { [key: string]: unknown; }) => boolean): Promise<{ [key: string]: unknown; }> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const status: unknown = await (await fetch(new URL(`api/verifications/${contract}`, url))).json();
		if (typeof status === 'object' && status !== null && done({ ...status })) {
			return({ ...status });
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw(new Error('the verification did not finish'));
}

const post = async (url: string, body: unknown) => await fetch(new URL('api/verify', url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('verifies source whose build matches the contract\'s code, and keeps that over a later mismatch', async () => {
	let program = Buffer.from('the program');
	const { url, calls } = await verifier(() => program, createHash('sha256').update('the program').digest('hex'));
	const request = { contract: CONTRACT, repository: 'https://example.com/contracts.git', commit: COMMIT, package: 'example' };

	expect((await post(url, request)).status).toBe(202);
	const first = await until(url, CONTRACT, (status) => status['status'] === 'done');
	expect(first['verification']).toMatchObject({
		format: 'keeta-contract-verification/v1',
		contract: CONTRACT,
		verified: true,
		source: { repository: request.repository, commit: COMMIT },
		package: 'example',
		interface: INTERFACE,
		files: [{ path: 'Cargo.toml' }, { path: 'example/Cargo.toml' }, { path: 'example/src/lib.rs' }],
		libraries: [{
			name: 'sdk',
			version: '0.2.0',
			dir: 'sdk',
			sha256: libraryHash([{ path: 'Cargo.toml', content: '[package]\nname = "sdk"\n' }, { path: 'src/lib.rs', content: '// the contract SDK\n' }]),
			files: [{ path: 'Cargo.toml', size: 23 }, { path: 'src/lib.rs', size: 20 }]
		}]
	});
	// The repository was cloned at exactly the commit, and built in the pinned image.
	expect(calls.some((call) => call[0] === 'git' && call.includes('checkout') && call.includes(COMMIT))).toBe(true);
	expect(calls.some((call) => call.includes('--platform') && call.join(' ').includes('cargo-build-sbf --arch v3 --tools-version'))).toBe(true);
	// Every step is limited and unprivileged; the steps that run the source's code are offline, and those that fetch are not.
	const steps = calls.filter((call) => call[0] === 'docker' && call[1] === 'run');
	const step = (text: string) => steps.filter((call) => call.join(' ').includes(text));
	expect(steps.length).toBeGreaterThan(0);
	for (const call of steps) {
		expect(call).toEqual(expect.arrayContaining(['--memory', '--pids-limit', '--user', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
		expect(call).not.toContain('--cap-add');
	}
	for (const call of [...step('cargo-build-sbf'), ...step('cargo run')]) {
		expect(call.join(' ')).toContain('--network none');
	}
	expect(step('cargo fetch').length).toBe(2);
	for (const call of step('cargo fetch')) {
		expect(call.join(' ')).not.toContain('--network none');
	}

	// The same commit is not checked again.
	const again = await post(url, request);
	expect(again.status).toBe(400);
	expect(await again.text()).toMatch(/verified from that commit already/u);

	// Verified files are served, for explorers to show (with CORS).
	const file = await fetch(new URL(`api/verifications/${CONTRACT}/files/example/src/lib.rs`, url));
	expect(file.headers.get('access-control-allow-origin')).toBe('*');
	expect(await file.text()).toBe('pub fn contract_interface() {}\n');
	// A library's files too, kept once under its hash.
	expect(await (await fetch(new URL(`api/verifications/${CONTRACT}/files/sdk/src/lib.rs`, url))).text()).toBe('// the contract SDK\n');

	// Other source that does not match is recorded as an attempt, and the verification stays.
	program = Buffer.from('another program');
	const other = { ...request, commit: 'b'.repeat(40) };
	expect((await post(url, other)).status).toBe(202);
	const second = await until(url, CONTRACT, (status) => typeof status['lastAttempt'] === 'object');
	expect(second['verification']).toMatchObject({ verified: true });
	expect(second['lastAttempt']).toMatchObject({ verified: false });
	// Checking it again straight away would give the same answer.
	expect((await post(url, other)).status).toBe(429);
});

test('refuses requests that could not be checked by anyone else, or that are not for a contract', async () => {
	const { url } = await verifier(() => Buffer.from('x'), 'f'.repeat(64));
	const good = { contract: CONTRACT, repository: 'https://example.com/contracts.git', commit: COMMIT, package: 'example' };
	for (const [change, error] of [
		[{ repository: '/Users/someone/contracts' }, /https/u],
		[{ commit: 'main' }, /40-character/u],
		[{ contract: `keeta_${'b'.repeat(60)}` }, /not a contract/u],
		[{ package: '../etc' }, /package/u],
		[{ manifestPath: '../Cargo.toml' }, /inside the repository/u]
	] as const) {
		const reply = await post(url, { ...good, ...change });
		expect(reply.status).toBe(400);
		const body: unknown = await reply.json();
		expect(typeof body === 'object' && body !== null ? String(Reflect.get(body, 'error')) : '').toMatch(error);
	}
	expect(await until(url, CONTRACT, () => true)).toMatchObject({ status: 'none' });
});

const TEST_SCRAM_PIN: ScramToolchainPin = {
	version: SCRAM_VERSION,
	downloadUrl: 'https://example.com/releases/scram-1.0.0-linux-amd64.tar.gz',
	sha256: 'a'.repeat(64)
};

test('build image pins Scram compiler args, sha256sum check, and fails closed when unpinned', async () => {
	expect(BUILD_PLATFORM).toBe('linux/amd64');
	expect(BUILD_DOCKERFILE).toContain(`ARG SCRAM_VERSION=${SCRAM_VERSION}`);
	expect(BUILD_DOCKERFILE).toContain('ARG SCRAM_SHA256=');
	expect(BUILD_DOCKERFILE).toContain('ARG SCRAM_DOWNLOAD_URL=');
	expect(BUILD_DOCKERFILE).toContain('ARG SCRAM_GIT_REPOSITORY=');
	expect(BUILD_DOCKERFILE).toContain('ARG SCRAM_GIT_COMMIT=');
	expect(BUILD_DOCKERFILE).toContain('sha256sum -c -');
	expect(BUILD_DOCKERFILE).toContain('exit 1');
	expect(BUILD_DOCKERFILE).toContain('/usr/local/bin');
	expect(buildImageTag()).toMatch(/^keeta-contract-build:[0-9a-f]{16}$/u);
	expect(buildDockerfile(TEST_SCRAM_PIN)).toContain(TEST_SCRAM_PIN.sha256);
	expect(validateScramPin(TEST_SCRAM_PIN)).toEqual({
		version: SCRAM_VERSION,
		downloadUrl: TEST_SCRAM_PIN.downloadUrl,
		sha256: TEST_SCRAM_PIN.sha256
	});
	expect(validateScramPin({
		version: SCRAM_VERSION,
		gitRepository: 'https://example.com/scram.git',
		gitCommit: 'd'.repeat(40),
		sha256: 'b'.repeat(64)
	}).gitCommit).toBe('d'.repeat(40));
	expect(() => validateScramPin({ version: SCRAM_VERSION, downloadUrl: '', sha256: '' })).toThrow(/SCRAM_SHA256/u);
	expect(() => validateScramPin({ version: SCRAM_VERSION, downloadUrl: 'http://insecure.example/scram.tgz', sha256: 'a'.repeat(64) })).toThrow(/https/u);

	await expect(ensureBuildImage(async () => ({ code: 0, stdout: '', stderr: '' }), { requireScramCompiler: true })).rejects.toThrow(/SCRAM_SHA256/u);
	const emptyPinDir = await mkdtemp(join(tmpdir(), 'keeta-unpinned-scram-test-'));
	cleanup.push(async () => await rm(emptyPinDir, { recursive: true, force: true }));
	await writeFile(join(emptyPinDir, 'scram.toml'), '[package]\nname = "escrow_scram"\nentry = "escrow.scram"\n');
	await writeFile(join(emptyPinDir, 'escrow.scram'), 'pub fn escrow_id() -> Bytes state_id "escrow" { b"escrow" }\n');
	await expect(verifiableBuild({ dir: emptyPinDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, async () => ({ code: 0, stdout: '', stderr: '' }))).rejects.toThrow(/SCRAM_SHA256/u);
	await expect(exportInterface({ dir: emptyPinDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, async () => ({ code: 0, stdout: '', stderr: '' }))).rejects.toThrow(/SCRAM_SHA256/u);
});

test('parseScramManifest supports quoted # hashes, inline dependency tables, and dotted keys strictly', () => {
	expect(parseScramManifest([
		'# Leading comment',
		'[package]',
		'name = "keeta-escrow" # trailing comment',
		'entry = "src/demo#1.scram" # hash inside quotes must stay intact',
		'',
		'[dependencies]',
		'shop = "../keeta-pet-shop"',
		'pet = { path = "../keeta-pet", version = "0.1.0" }',
		'shared = { path = \'../shared#v1\' }',
		'extra.path = "../extra"'
	].join('\n'))).toEqual({
		name: 'keeta-escrow',
		entry: 'src/demo#1.scram',
		dependencies: ['../keeta-pet-shop', '../keeta-pet', '../shared#v1', '../extra']
	});

	expect(parseScramManifest('[package]\nentry = """src/main.scram"""\n[dependencies.pet]\npath = "../keeta-pet"\n')).toEqual({
		entry: 'src/main.scram',
		dependencies: ['../keeta-pet']
	});
	expect(parseScramManifest('[package]\nentry = """foo\\\n  bar"""\n')).toEqual({
		entry: 'foobar',
		dependencies: []
	});
	expect(parseScramManifest('[package]\nentry = """foo\\  \r\n\t  bar.scram"""\n')).toEqual({
		entry: 'foobar.scram',
		dependencies: []
	});

	expect(() => parseScramManifest('[package]\nentry = 42\n')).toThrow(/package\.entry/u);
	expect(() => parseScramManifest('[dependencies]\nbad = { version = "0.1.0" }\n')).toThrow(/dependencies\.bad\.path/u);
	expect(() => parseScramManifest('[unclosed\n')).toThrow(/Invalid scram\.toml/u);
});

test('verifies .scram / scram.toml source with pinned Scram compiler, strict --locked resolution, and interface export', async () => {
	const program = Buffer.from('scram compiled sbpf program');
	const codeHash = createHash('sha256').update(program).digest('hex');
	const calls: string[][] = [];
	let emitLock = true;
	let emitSourceManifest = true;
	let tamperManifestSha = false;
	const scramRunner: CommandRunner = async (command, args) => {
		calls.push([command, ...args]);
		if (command === 'git') {
			if (args[0] === 'clone') {
				const dir = args.at(-1) ?? '';
				await mkdir(join(dir, 'contracts', 'escrow', 'src'), { recursive: true });
				await mkdir(join(dir, 'shared'), { recursive: true });
				await writeFile(
					join(dir, 'contracts', 'escrow', 'scram.toml'),
					'[package]\nname = "escrow_scram"\nentry = "src/escrow.scram"\ntarget = "keeta-sbpf"\n[dependencies]\nshared = { path = "../../shared" }\n'
				);
				await writeFile(
					join(dir, 'contracts', 'escrow', 'src', 'escrow.scram'),
					'import "../../../shared/lib.scram" as shared;\npub fn escrow_id() -> Bytes state_id "escrow" { b"escrow" }\n'
				);
				await writeFile(join(dir, 'shared', 'lib.scram'), 'pub fn helper() -> bool { true }\n');
			}
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (args[0] === 'image') {
			return({ code: 0, stdout: '', stderr: '' });
		}
		const script = args.find((arg) => arg.startsWith('KEETA_STEP='))?.slice('KEETA_STEP='.length) ?? '';
		const srcMount = args.find((arg) => arg.endsWith(':/src:ro'))?.slice(0, -':/src:ro'.length) ?? '';
		const outMount = args.find((arg) => arg.endsWith(':/out'))?.slice(0, -':/out'.length) ?? '';
		if (script.includes('scram build')) {
			await mkdir(join(outMount, 'src'), { recursive: true });
			await writeFile(join(outMount, 'Cargo.toml'), '[package]\nname = "escrow_scram"\nversion = "0.1.0"\n');
			if (emitLock) {
				await writeFile(join(outMount, 'Cargo.lock'), 'version = 4\n[[package]]\nname = "escrow_scram"\nversion = "0.1.0"\n');
			}
			await writeFile(join(outMount, 'src', 'lib.rs'), 'pub fn contract_interface() {}\n');
			if (emitSourceManifest) {
				const candidateFiles = ['contracts/escrow/scram.toml', 'contracts/escrow/src/escrow.scram', 'shared/lib.scram', 'scram.toml', 'escrow.scram'];
				const manifestFiles: Array<{ path: string; sha256: string; }> = [];
				let entryRel = '';
				for (const rel of candidateFiles) {
					const content = await import('node:fs/promises').then((fs) => fs.readFile(join(srcMount, rel), 'utf-8').catch(() => null));
					if (content !== null) {
						if (rel.endsWith('.scram') && entryRel === '') {
							entryRel = rel;
						}
						const sha = tamperManifestSha ? '0'.repeat(64) : createHash('sha256').update(content).digest('hex');
						manifestFiles.push({ path: rel, sha256: sha });
					}
				}
				await writeFile(
					join(outMount, 'source-manifest.json'),
					JSON.stringify({ version: 1, entry: entryRel, files: manifestFiles })
				);
			}
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (script.includes('cargo fetch')) {
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (script.includes('cargo metadata')) {
			const packages = [
				{ id: 'escrow_scram 0.1.0', name: 'escrow_scram', version: '0.1.0', manifest_path: '/build/Cargo.toml', source: null }
			];
			const resolve = { nodes: [{ id: 'escrow_scram 0.1.0', dependencies: [] }] };
			return({ code: 0, stdout: JSON.stringify({ packages, resolve, workspace_root: '/build' }), stderr: '' });
		}
		if (script.includes('cargo-build-sbf')) {
			await writeFile(join(outMount, 'escrow_scram.so'), program);
			return({ code: 0, stdout: '', stderr: '' });
		}
		if (script.includes('cargo run')) {
			return({ code: 0, stdout: JSON.stringify(INTERFACE), stderr: '' });
		}
		return({ code: 1, stdout: '', stderr: `unexpected ${script}` });
	};

	const dataDir = await mkdtemp(join(tmpdir(), 'keeta-verifier-scram-test-'));
	cleanup.push(async () => await rm(dataDir, { recursive: true, force: true }));
	const service = new ContractVerifier({
		dataDir,
		codeHashOf: async (contract) => (contract === CONTRACT ? codeHash : null),
		scramPin: TEST_SCRAM_PIN,
		run: scramRunner
	});
	const url = await service.start();
	cleanup.push(async () => await service.stop());

	const request = {
		contract: CONTRACT,
		repository: 'https://example.com/scram-contracts.git',
		commit: COMMIT,
		package: 'escrow_scram',
		manifestPath: 'contracts/escrow/scram.toml'
	};
	expect((await post(url, request)).status).toBe(202);
	const result = await until(url, CONTRACT, (status) => status['status'] === 'done');
	expect(result['verification']).toMatchObject({
		format: 'keeta-contract-verification/v1',
		contract: CONTRACT,
		verified: true,
		package: 'escrow_scram',
		manifestPath: 'contracts/escrow/scram.toml',
		builder: {
			scram: SCRAM_VERSION,
			scramSha256: TEST_SCRAM_PIN.sha256,
			platform: 'linux/amd64'
		},
		interface: INTERFACE,
		files: [
			{ path: 'contracts/escrow/scram.toml' },
			{ path: 'contracts/escrow/src/escrow.scram' },
			{ path: 'shared/lib.scram' }
		]
	});

	const dockerRuns = calls.filter((call) => call[0] === 'docker' && call[1] === 'run');
	const stepScripts = dockerRuns.map((call) => call.find((arg) => arg.startsWith('KEETA_STEP='))?.slice('KEETA_STEP='.length) ?? '');
	const scramIdx = stepScripts.findIndex((s) => s.includes('scram build'));
	const sbfIdx = stepScripts.findIndex((s) => s.includes('cargo-build-sbf --arch v3'));
	expect(scramIdx).toBeGreaterThanOrEqual(0);
	expect(sbfIdx).toBeGreaterThan(scramIdx);
	expect(stepScripts[scramIdx]).toContain("'contracts/escrow/src/escrow.scram' --target keeta-sbpf --package-name 'escrow_scram' --emit-source-manifest /out/source-manifest.json --source-root");
	expect(stepScripts[scramIdx]).not.toContain('scram.toml');
	expect(dockerRuns[scramIdx]?.join(' ')).toContain('--network none');

	// Stage 2 Scram builds require deterministic Cargo.lock and pass --locked everywhere dependency resolution runs.
	for (const s of stepScripts.filter((line) => (line.includes('cargo metadata') && !line.includes('--no-deps')) || line.includes('cargo fetch --locked --manifest-path') || line.includes('cargo-build-sbf'))) {
		expect(s).toContain('--locked');
	}
	expect(stepScripts.some((s) => s.includes('cargo metadata --format-version 1 --locked'))).toBe(true);
	expect(stepScripts.some((s) => s.includes('cargo fetch --locked --manifest-path'))).toBe(true);
	expect(stepScripts[sbfIdx]).toContain('--offline');

	const servedScram = await fetch(new URL(`api/verifications/${CONTRACT}/files/contracts/escrow/src/escrow.scram`, url));
	expect(servedScram.status).toBe(200);
	expect(await servedScram.text()).toContain('state_id "escrow"');

	// Direct `exportInterface` (used by `keeta-contract interface`) compiles `.scram` / `scram.toml` with pin.
	const localScramDir = await mkdtemp(join(tmpdir(), 'keeta-export-scram-test-'));
	cleanup.push(async () => await rm(localScramDir, { recursive: true, force: true }));
	await writeFile(join(localScramDir, 'scram.toml'), '[package]\nname = "escrow_scram"\nentry = "escrow.scram"\n');
	await writeFile(join(localScramDir, 'escrow.scram'), 'pub fn escrow_id() -> Bytes state_id "escrow" { b"escrow" }\n');
	const ifaceCalls: string[][] = [];
	const directIface = await exportInterface({ dir: localScramDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, async (command, args) => {
		ifaceCalls.push([command, ...args]);
		return(scramRunner(command, args));
	}, { scramPin: TEST_SCRAM_PIN });
	expect(directIface).toEqual(INTERFACE);
	expect(ifaceCalls.some((call) => call.join(' ').includes('scram build'))).toBe(true);

	// Fail closed if `scram build` omits Cargo.lock.
	emitLock = false;
	await expect(verifiableBuild({ dir: localScramDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, scramRunner, { scramPin: TEST_SCRAM_PIN })).rejects.toThrow(/Cargo\.lock/u);
	emitLock = true;

	// Fail closed if `scram build` omits source-manifest.json or SHA-256 mismatches (SCRAM-C-011).
	emitSourceManifest = false;
	await expect(verifiableBuild({ dir: localScramDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, scramRunner, { scramPin: TEST_SCRAM_PIN })).rejects.toThrow(/source-manifest\.json/u);
	emitSourceManifest = true;

	tamperManifestSha = true;
	await expect(verifiableBuild({ dir: localScramDir, package: 'escrow_scram', manifestPath: 'scram.toml' }, scramRunner, { scramPin: TEST_SCRAM_PIN })).rejects.toThrow(/SHA-256 mismatch/u);
	tamperManifestSha = false;

	// Fail closed when scram.toml attempts to escape package root with `entry = "../decoy.scram"`.
	const decoyRepoDir = await mkdtemp(join(tmpdir(), 'keeta-decoy-scram-test-'));
	cleanup.push(async () => await rm(decoyRepoDir, { recursive: true, force: true }));
	await mkdir(join(decoyRepoDir, 'pkg'), { recursive: true });
	await writeFile(join(decoyRepoDir, 'decoy.scram'), 'pub fn escrow_id() -> Bytes state_id "escrow" { b"decoy" }\n');
	await writeFile(join(decoyRepoDir, 'pkg', 'scram.toml'), '[package]\nname = "escrow_scram"\nentry = "../decoy.scram"\n');
	await expect(verifiableBuild({ dir: decoyRepoDir, package: 'escrow_scram', manifestPath: 'pkg/scram.toml' }, scramRunner, { scramPin: TEST_SCRAM_PIN })).rejects.toThrow(/inside the package/u);
});
