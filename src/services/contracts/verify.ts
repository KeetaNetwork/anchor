/**
 * Verifying a contract's source: rebuild it in the pinned build image
 * (./build-image.ts) and compare the program's SHA-256 with the code hash
 * the network recorded when the contract was deployed. A match means that
 * source is what runs. The same build also exports the contract's
 * interface (its `contract_interface()`; see the contract SDK's
 * `interface` module), so explorers can decode its calls and state.
 *
 * Everything runs in Docker: the source, and the crates it fetches, are
 * code that the build runs (build scripts, macros), so a verifier keeps it
 * away from its own machine. Only the program, the interface and the
 * source files come out.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Buffer } from '../../lib/utils/buffer.js';
import type { ScramToolchainPin } from './build-image.js';
import { AGAVE_VERSION, BUILD_PLATFORM, BUILD_SOURCE_DIR, PLATFORM_TOOLS_VERSION, SCRAM_DOWNLOAD_URL, SCRAM_GIT_COMMIT, SCRAM_GIT_REPOSITORY, SCRAM_SHA256, SCRAM_VERSION, buildDockerfile, buildImageTag, validateScramPin } from './build-image.js';

/** Runs a command, as `child_process.spawn` would; replaceable for tests. */
export type CommandRunner = (command: string, args: string[], options?: { cwd?: string; }) => Promise<{ code: number; stdout: string; stderr: string; }>;

export const runCommand: CommandRunner = async function(command, args, options = {}) {
	return(await new Promise(function(resolvePromise, reject) {
		const child = spawn(command, args, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
		child.on('error', reject);
		child.on('close', (code) => {
			resolvePromise({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf-8'), stderr: Buffer.concat(stderr).toString('utf-8') });
		});
	}));
};

/** What builds a contract: the image, and the tools in it. */
export interface BuilderInfo {
	image: string;
	dockerfileSha256: string;
	agave: string;
	platformTools: string;
	scram: string;
	scramSha256: string;
	platform: string;
}

export function resolveScramPin(override?: Partial<ScramToolchainPin>): Partial<ScramToolchainPin> {
	return({
		version: override?.version ?? process.env['KEETA_SCRAM_VERSION'] ?? SCRAM_VERSION,
		sha256: override?.sha256 ?? process.env['KEETA_SCRAM_SHA256'] ?? SCRAM_SHA256,
		downloadUrl: override?.downloadUrl ?? process.env['KEETA_SCRAM_DOWNLOAD_URL'] ?? SCRAM_DOWNLOAD_URL,
		gitRepository: override?.gitRepository ?? process.env['KEETA_SCRAM_GIT_REPOSITORY'] ?? SCRAM_GIT_REPOSITORY,
		gitCommit: override?.gitCommit ?? process.env['KEETA_SCRAM_GIT_COMMIT'] ?? SCRAM_GIT_COMMIT
	});
}

export function builderInfo(scramPin?: Partial<ScramToolchainPin>): BuilderInfo {
	const resolved = resolveScramPin(scramPin);
	const dockerfile = buildDockerfile(resolved);
	return({
		image: buildImageTag(dockerfile),
		dockerfileSha256: createHash('sha256').update(dockerfile).digest('hex'),
		agave: AGAVE_VERSION,
		platformTools: PLATFORM_TOOLS_VERSION,
		scram: resolved.version ?? SCRAM_VERSION,
		scramSha256: (resolved.sha256 ?? '').trim().toLowerCase(),
		platform: BUILD_PLATFORM
	});
}

/** A contract's source: a directory, the manifest of the workspace or package in it, and the package. */
export interface ContractSource {
	dir: string;
	/** Relative to `dir`; `Cargo.toml` by default */
	manifestPath?: string | undefined;
	package: string;
}

async function check(run: CommandRunner, command: string, args: string[], what: string): Promise<string> {
	const result = await run(command, args);
	if (result.code !== 0) {
		throw(new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim().split('\n').slice(-12).join('\n')}`));
	}
	return(result.stdout);
}

/** Build the image unless it is there already. Returns its tag. */
export async function ensureBuildImage(run: CommandRunner = runCommand, options?: { scramPin?: Partial<ScramToolchainPin> | undefined; requireScramCompiler?: boolean | undefined; }): Promise<string> {
	const resolvedPin = resolveScramPin(options?.scramPin);
	if (options?.requireScramCompiler === true || options?.scramPin !== undefined) {
		validateScramPin(resolvedPin);
	}
	const dockerfile = buildDockerfile(resolvedPin);
	const tag = buildImageTag(dockerfile);
	if ((await run('docker', ['image', 'inspect', tag])).code === 0) {
		return(tag);
	}
	const context = await mkdtemp(join(tmpdir(), 'keeta-contract-image-'));
	try {
		await writeFile(join(context, 'Dockerfile'), dockerfile);
		await check(run, 'docker', ['build', '--platform', BUILD_PLATFORM, '-t', tag, context], 'Building the build image');
	} finally {
		await rm(context, { recursive: true, force: true });
	}
	return(tag);
}

function manifestOf(source: ContractSource): string {
	const manifest = source.manifestPath ?? 'Cargo.toml';
	if (manifest.startsWith('/') || manifest.split(/[\\/]/u).includes('..')) {
		throw(new Error('The manifest path must be inside the source'));
	}
	return(manifest);
}

/** Longest a step in the build image may take, in seconds: a build that never ends would hold up a verifier for good. */
const IN_IMAGE_TIMEOUT_SECONDS = 3_600;

/**
 * What a step in the build image may use. Builds run the source's own code
 * (build scripts, procedural macros, the interface exporter), so a source
 * must not be able to starve the machine that checks it.
 */
const IN_IMAGE_LIMITS = ['--memory', '4g', '--memory-swap', '4g', '--cpus', '2', '--pids-limit', '1024'];

/** Where cargo keeps downloaded crates and git dependencies in the build image. */
const CARGO_DEPENDENCY_DIRS = ['/usr/local/cargo/registry', '/usr/local/cargo/git'];

/** How a step in the build image runs. */
interface StepOptions {
	/**
	 * Whether it may reach the network. Only steps that run none of the
	 * source's code do: they fetch what the steps that do then use offline.
	 */
	network: boolean;
	/** A host directory for cargo's downloads, so a step that fetches them leaves them for the next */
	dependencies?: string | undefined;
	/** Scram compiler pin for Stage 2 image validation */
	scramPin?: Partial<ScramToolchainPin> | undefined;
	/** Whether Scram toolchain pin validation is mandatory for this step */
	requireScramCompiler?: boolean | undefined;
}

/**
 * The user the build image's steps run as: this process's own, so a step
 * reads and writes the directories mounted for it (and nothing else of the
 * host's) as their owner, without privileges, and leaves files this process
 * can remove.
 */
function stepUser(): string {
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	return(uid === undefined || gid === undefined ? '1000:1000' : `${uid}:${gid}`);
}

/**
 * Run a shell script in the build image, with the source copied to the
 * build path (it is mounted read-only) and `out` mounted at /out. The step
 * runs as an unprivileged user (see `stepUser`), with no capabilities and
 * its resources limited.
 */
async function inImage(run: CommandRunner, source: ContractSource, out: string, script: string, what: string, options: StepOptions): Promise<string> {
	const image = await ensureBuildImage(run, { scramPin: options.scramPin, requireScramCompiler: options.requireScramCompiler });
	const dependencyMounts = options.dependencies === undefined ? [] : CARGO_DEPENDENCY_DIRS.map((dir) => ['-v', `${join(resolve(options.dependencies ?? ''), dir.split('/').pop() ?? '')}:${dir}`]).flat();
	/*
	 * Copied entry by entry, not as ".", which would have tar set the mode
	 * of the build path (the image's, not this user's). Without build output
	 * or git's data: a working tree's target
	 * directories are not source. Nor Cargo's configuration (`.cargo`),
	 * which can change the build (flags, a linker or rustc wrapper, crates
	 * replaced by copies in the source) without being part of the source a
	 * verification shows.
	 *
	 * Every step uses the platform tools' Rust, the one the build compiles
	 * with, as the image's rustup knows it: a toolchain the image pins, which
	 * a source's `rust-toolchain.toml` cannot swap for another one fetched at
	 * run time (rustup gives `RUSTUP_TOOLCHAIN` precedence over that file).
	 */
	const step = `export RUSTUP_TOOLCHAIN="$(rustup toolchain list | sed -n 's/^\\([^ ]*-sbpf-solana-${PLATFORM_TOOLS_VERSION}\\).*/\\1/p' | head -n 1)" && test -n "$RUSTUP_TOOLCHAIN" && cd /src && find . -mindepth 1 -maxdepth 1 ! -name .git ! -name target ! -name .cargo -print0 | tar -cf - --null --exclude=target --exclude=.cargo -T - | tar -C ${BUILD_SOURCE_DIR} --no-same-owner -xf - && cd ${BUILD_SOURCE_DIR} && ${script}`;
	return(await check(run, 'docker', [
		'run', '--rm', '--init', '--platform', BUILD_PLATFORM,
		...(options.network ? [] : ['--network', 'none']),
		...IN_IMAGE_LIMITS,
		// The toolchain is found under root's home, which the image lets any user read.
		'--user', stepUser(), '-e', 'HOME=/root',
		'--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
		'-v', `${resolve(source.dir)}:/src:ro`,
		'-v', `${resolve(out)}:/out`,
		...dependencyMounts,
		'-e', `KEETA_STEP=${step}`,
		image,
		'timeout', '-k', '10', String(IN_IMAGE_TIMEOUT_SECONDS), 'sh', '-ec', 'eval "$KEETA_STEP"'
	], what));
}

/** A fresh host directory for cargo's downloads, made for one build and removed with it. */
async function dependencyDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'keeta-contract-deps-'));
	for (const sub of CARGO_DEPENDENCY_DIRS) {
		await mkdir(join(dir, sub.split('/').pop() ?? ''));
	}
	return(dir);
}

function shellQuote(text: string): string {
	return(`'${text.replace(/'/gu, '\'\\\'\'')}'`);
}

const PACKAGE_NAME = /^[A-Za-z0-9_-]+$/u;

/** The directory of `name`'s manifest, from `cargo metadata` output. */
export function packageDirIn(metadata: string, name: string): string {
	const parsed: unknown = JSON.parse(metadata);
	const packages: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'packages') : undefined;
	const list: unknown[] = Array.isArray(packages) ? packages : [];
	const found = list.find((entry) => typeof entry === 'object' && entry !== null && Reflect.get(entry, 'name') === name);
	const manifest: unknown = typeof found === 'object' && found !== null ? Reflect.get(found, 'manifest_path') : undefined;
	if (typeof manifest !== 'string') {
		throw(new Error(`No package ${name} in the source`));
	}
	return(manifest.replace(/[\\/]Cargo\.toml$/u, ''));
}

/** The package's directory, relative to the source's root, as `cargo metadata` finds it in the build image. */
export async function packageDirOf(source: ContractSource, run: CommandRunner = runCommand): Promise<string> {
	const out = await mkdtemp(join(tmpdir(), 'keeta-contract-metadata-'));
	try {
		const metadata = await inImage(run, source, out, `cargo metadata --no-deps --format-version 1 --manifest-path ${shellQuote(manifestOf(source))}`, 'Reading the source\'s packages', { network: false });
		const dir = packageDirIn(metadata, source.package);
		const inside = relative(BUILD_SOURCE_DIR, dir);
		if (inside.startsWith('..') || inside.startsWith('/')) {
			throw(new Error(`${source.package} is outside the source`));
		}
		return(inside.split(sep).join('/'));
	} finally {
		await rm(out, { recursive: true, force: true });
	}
}

/** A local package the build compiles. */
export interface LocalPackage {
	name: string;
	version: string;
	/** Its directory, relative to the source's root */
	dir: string;
}

/**
 * Every local package the build compiles: the package and its path
 * dependencies, such as the contract SDK. These are what a verification
 * shows as the source; registry crates are pinned by the lock file instead.
 */
export async function localPackagesOf(source: ContractSource, run: CommandRunner = runCommand, options?: { locked?: boolean | undefined; scramPin?: Partial<ScramToolchainPin> | undefined; }): Promise<{ packages: LocalPackage[]; workspaceDir: string | undefined; }> {
	if (!PACKAGE_NAME.test(source.package)) {
		throw(new Error(`Not a package name: ${source.package}`));
	}
	const scramEntry = await detectScramEntry(source);
	if (scramEntry !== undefined && options?.locked === false) {
		throw(new Error('Scram Stage 2 builds require --locked dependency resolution'));
	}
	const prepared = scramEntry === undefined ? undefined : await compileScramToCrate(source, scramEntry, run, { scramPin: options?.scramPin });
	const buildSource = prepared?.source ?? source;
	const useLocked = scramEntry !== undefined || (options?.locked ?? (await hasCargoLock(buildSource)));
	if (useLocked && !(await hasCargoLock(buildSource))) {
		throw(new Error(`Missing required Cargo.lock for locked build of ${buildSource.package}`));
	}
	const lockFlag = useLocked ? ' --locked' : '';
	const out = await mkdtemp(join(tmpdir(), 'keeta-contract-metadata-'));
	try {
		// Resolving downloads the dependencies' manifests, and runs none of their code.
		const metadata: unknown = JSON.parse(await inImage(run, buildSource, out, `cargo metadata --format-version 1${lockFlag} --manifest-path ${shellQuote(manifestOf(buildSource))}`, 'Reading the source\'s dependencies', { network: true, scramPin: options?.scramPin }));
		const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined);
		const packagesField = field(metadata, 'packages');
		const packages: unknown[] = Array.isArray(packagesField) ? packagesField : [];
		const nodesField = field(field(metadata, 'resolve'), 'nodes');
		const nodes: unknown[] = Array.isArray(nodesField) ? nodesField : [];

		// The package and everything it depends on: not the workspace's other members.
		const dependencies = new Map<string, string[]>();
		for (const node of nodes) {
			const id = field(node, 'id');
			const on = field(node, 'dependencies');
			if (typeof id === 'string') {
				dependencies.set(id, Array.isArray(on) ? on.filter((entry): entry is string => typeof entry === 'string') : []);
			}
		}
		const start = packages.find((entry) => field(entry, 'name') === buildSource.package);
		const startId = field(start, 'id');
		const reached = new Set<string>();
		for (let pending = typeof startId === 'string' ? [startId] : []; pending.length > 0;) {
			const id = pending.pop() ?? '';
			if (!reached.has(id)) {
				reached.add(id);
				pending = [...pending, ...(dependencies.get(id) ?? [])];
			}
		}

		const found = new Map<string, LocalPackage>();
		for (const entry of packages) {
			const id = field(entry, 'id');
			const name = field(entry, 'name');
			const version = field(entry, 'version');
			const manifest = field(entry, 'manifest_path');
			const origin = field(entry, 'source');
			if (typeof id !== 'string' || !reached.has(id) || typeof name !== 'string' || typeof manifest !== 'string' || (origin !== null && origin !== undefined)) {
				continue;
			}
			const inside = relative(BUILD_SOURCE_DIR, manifest.replace(/[\\/]Cargo\.toml$/u, ''));
			if (!inside.startsWith('..') && !inside.startsWith('/')) {
				const dir = inside.split(sep).join('/');
				found.set(dir, { name, version: typeof version === 'string' ? version : '', dir });
			}
		}
		// The workspace's root holds the manifest whose profiles and patches the build uses, and the lock file.
		const workspaceRoot = field(metadata, 'workspace_root');
		const workspaceDir = typeof workspaceRoot === 'string' ? relative(BUILD_SOURCE_DIR, workspaceRoot) : undefined;
		return({
			packages: [...found.values()].sort((a, b) => a.dir.localeCompare(b.dir)),
			workspaceDir: workspaceDir === undefined || workspaceDir.startsWith('..') || isAbsolute(workspaceDir) ? undefined : workspaceDir.split(sep).join('/')
		});
	} finally {
		await rm(out, { recursive: true, force: true });
		if (prepared !== undefined) {
			await rm(prepared.dir, { recursive: true, force: true });
		}
	}
}

function isScramManifestPath(manifest: string): boolean {
	return(manifest.endsWith('.scram') || manifest === 'scram.toml' || manifest.endsWith('/scram.toml') || manifest.endsWith('\\scram.toml'));
}

async function hasCargoLock(source: ContractSource): Promise<boolean> {
	const rootLock = (await lstat(join(source.dir, 'Cargo.lock')).catch(() => null))?.isFile() === true;
	if (rootLock) {
		return(true);
	}
	const manifestDir = dirname(join(source.dir, manifestOf(source)));
	return((await lstat(join(manifestDir, 'Cargo.lock')).catch(() => null))?.isFile() === true);
}

type TomlValue = string | number | boolean | TomlValue[] | Map<string, unknown>;

function isTomlMap(value: unknown): value is Map<string, unknown> {
	return(value instanceof Map);
}

class TomlParser {
	readonly #src: string;
	#pos = 0;

	constructor(src: string) {
		this.#src = src;
	}

	parseDocument(): Map<string, unknown> {
		const root = new Map<string, unknown>();
		let current = root;
		while (this.#pos < this.#src.length) {
			this.#skipWsAndComments(true);
			if (this.#pos >= this.#src.length) {
				break;
			}
			const ch = this.#src[this.#pos];
			if (ch === '[') {
				if (this.#src[this.#pos + 1] === '[') {
					throw(new Error('Invalid scram.toml: array-of-tables [[...]] is unsupported'));
				}
				this.#pos += 1;
				const path = this.#parseKeyPath();
				this.#skipHorizontalWs();
				if (this.#src[this.#pos] !== ']') {
					throw(new Error('Invalid scram.toml: unclosed table header'));
				}
				this.#pos += 1;
				this.#expectLineEnd();
				current = this.#ensureTable(root, path);
			} else {
				const path = this.#parseKeyPath();
				this.#skipHorizontalWs();
				if (this.#src[this.#pos] !== '=') {
					throw(new Error(`Invalid scram.toml: expected '=' after key '${path.join('.')}'`));
				}
				this.#pos += 1;
				this.#skipHorizontalWs();
				const value = this.#parseValue();
				this.#expectLineEnd();
				this.#assignPath(current, path, value);
			}
		}
		return(root);
	}

	#skipHorizontalWs(): void {
		while (this.#pos < this.#src.length) {
			const ch = this.#src[this.#pos];
			if (ch === ' ' || ch === '\t') {
				this.#pos += 1;
			} else {
				break;
			}
		}
	}

	#skipWsAndComments(allowNewlines: boolean): void {
		while (this.#pos < this.#src.length) {
			const ch = this.#src[this.#pos];
			if (ch === ' ' || ch === '\t' || (allowNewlines && (ch === '\n' || ch === '\r'))) {
				this.#pos += 1;
			} else if (ch === '#') {
				while (this.#pos < this.#src.length && this.#src[this.#pos] !== '\n') {
					this.#pos += 1;
				}
			} else {
				break;
			}
		}
	}

	#expectLineEnd(): void {
		this.#skipHorizontalWs();
		if (this.#src[this.#pos] === '#') {
			while (this.#pos < this.#src.length && this.#src[this.#pos] !== '\n') {
				this.#pos += 1;
			}
		}
		if (this.#pos >= this.#src.length) {
			return;
		}
		if (this.#src[this.#pos] === '\r') {
			this.#pos += 1;
		}
		if (this.#src[this.#pos] === '\n') {
			this.#pos += 1;
			return;
		}
		throw(new Error(`Invalid scram.toml: unexpected trailing token near '${this.#src.slice(this.#pos, this.#pos + 24)}'`));
	}

	#parseKeyPath(): string[] {
		const segments: string[] = [];
		for (;;) {
			this.#skipHorizontalWs();
			segments.push(this.#parseSingleKey());
			this.#skipHorizontalWs();
			if (this.#src[this.#pos] === '.') {
				this.#pos += 1;
			} else {
				break;
			}
		}
		return(segments);
	}

	#parseSingleKey(): string {
		const ch = this.#src[this.#pos];
		if (ch === '"') {
			return(this.#parseBasicString());
		}
		if (ch === '\'') {
			return(this.#parseLiteralString());
		}
		const start = this.#pos;
		while (this.#pos < this.#src.length && /[A-Za-z0-9_-]/u.test(this.#src[this.#pos] ?? '')) {
			this.#pos += 1;
		}
		if (this.#pos === start) {
			throw(new Error(`Invalid scram.toml: expected key near '${this.#src.slice(this.#pos, this.#pos + 24)}'`));
		}
		return(this.#src.slice(start, this.#pos));
	}

	#parseValue(): TomlValue {
		const ch = this.#src[this.#pos];
		if (ch === '"') {
			if (this.#src.startsWith('"""', this.#pos)) {
				return(this.#parseMultilineBasicString());
			}
			return(this.#parseBasicString());
		}
		if (ch === '\'') {
			if (this.#src.startsWith('\'\'\'', this.#pos)) {
				return(this.#parseMultilineLiteralString());
			}
			return(this.#parseLiteralString());
		}
		if (ch === '[') {
			return(this.#parseArray());
		}
		if (ch === '{') {
			return(this.#parseInlineTable());
		}
		if (this.#src.startsWith('true', this.#pos) && !this.#isBareIdentChar(this.#src[this.#pos + 4])) {
			this.#pos += 4;
			return(true);
		}
		if (this.#src.startsWith('false', this.#pos) && !this.#isBareIdentChar(this.#src[this.#pos + 5])) {
			this.#pos += 5;
			return(false);
		}
		const numMatch = /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)/u.exec(this.#src.slice(this.#pos));
		if (numMatch?.[0] !== undefined) {
			this.#pos += numMatch[0].length;
			const normalized = numMatch[0].replace(/_/gu, '');
			const parsed = Number(normalized);
			if (Number.isNaN(parsed)) {
				throw(new Error(`Invalid scram.toml: invalid number '${numMatch[0]}'`));
			}
			return(parsed);
		}
		throw(new Error(`Invalid scram.toml: unexpected value near '${this.#src.slice(this.#pos, this.#pos + 24)}'`));
	}

	#isBareIdentChar(ch: string | undefined): boolean {
		return(ch !== undefined && /[A-Za-z0-9_-]/u.test(ch));
	}

	#parseBasicString(): string {
		this.#pos += 1;
		let out = '';
		while (this.#pos < this.#src.length) {
			const ch = this.#src[this.#pos];
			if (ch === '"') {
				this.#pos += 1;
				return(out);
			}
			if (ch === '\n' || ch === '\r') {
				throw(new Error('Invalid scram.toml: unclosed basic string'));
			}
			if (ch === '\\') {
				this.#pos += 1;
				out += this.#parseEscape();
			} else {
				out += ch ?? '';
				this.#pos += 1;
			}
		}
		throw(new Error('Invalid scram.toml: unclosed basic string'));
	}

	#parseMultilineBasicString(): string {
		this.#pos += 3;
		if (this.#src[this.#pos] === '\r' && this.#src[this.#pos + 1] === '\n') {
			this.#pos += 2;
		} else if (this.#src[this.#pos] === '\n') {
			this.#pos += 1;
		}
		let out = '';
		while (this.#pos < this.#src.length) {
			if (this.#src.startsWith('"""', this.#pos)) {
				this.#pos += 3;
				return(out);
			}
			const ch = this.#src[this.#pos];
			if (ch === '\\') {
				let lookahead = this.#pos + 1;
				while (lookahead < this.#src.length && (this.#src[lookahead] === ' ' || this.#src[lookahead] === '\t')) {
					lookahead += 1;
				}
				if (this.#src[lookahead] === '\r' && this.#src[lookahead + 1] === '\n') {
					lookahead += 2;
					while (lookahead < this.#src.length && (this.#src[lookahead] === ' ' || this.#src[lookahead] === '\t' || this.#src[lookahead] === '\r' || this.#src[lookahead] === '\n')) {
						lookahead += 1;
					}
					this.#pos = lookahead;
					continue;
				}
				if (this.#src[lookahead] === '\n') {
					lookahead += 1;
					while (lookahead < this.#src.length && (this.#src[lookahead] === ' ' || this.#src[lookahead] === '\t' || this.#src[lookahead] === '\r' || this.#src[lookahead] === '\n')) {
						lookahead += 1;
					}
					this.#pos = lookahead;
					continue;
				}
				this.#pos += 1;
				out += this.#parseEscape();
			} else {
				out += ch ?? '';
				this.#pos += 1;
			}
		}
		throw(new Error('Invalid scram.toml: unclosed multiline basic string'));
	}

	#parseLiteralString(): string {
		this.#pos += 1;
		const start = this.#pos;
		while (this.#pos < this.#src.length) {
			const ch = this.#src[this.#pos];
			if (ch === '\'') {
				const value = this.#src.slice(start, this.#pos);
				this.#pos += 1;
				return(value);
			}
			if (ch === '\n' || ch === '\r') {
				throw(new Error('Invalid scram.toml: unclosed literal string'));
			}
			this.#pos += 1;
		}
		throw(new Error('Invalid scram.toml: unclosed literal string'));
	}

	#parseMultilineLiteralString(): string {
		this.#pos += 3;
		if (this.#src[this.#pos] === '\r' && this.#src[this.#pos + 1] === '\n') {
			this.#pos += 2;
		} else if (this.#src[this.#pos] === '\n') {
			this.#pos += 1;
		}
		const closeIdx = this.#src.indexOf('\'\'\'', this.#pos);
		if (closeIdx < 0) {
			throw(new Error('Invalid scram.toml: unclosed multiline literal string'));
		}
		const value = this.#src.slice(this.#pos, closeIdx);
		this.#pos = closeIdx + 3;
		return(value);
	}

	#parseEscape(): string {
		const esc = this.#src[this.#pos];
		this.#pos += 1;
		switch (esc) {
			case 'b': return('\b');
			case 't': return('\t');
			case 'n': return('\n');
			case 'f': return('\f');
			case 'r': return('\r');
			case '"': return('"');
			case '\\': return('\\');
			case 'u':
			case 'U': {
				const len = esc === 'u' ? 4 : 8;
				const hex = this.#src.slice(this.#pos, this.#pos + len);
				if (!new RegExp(`^[0-9a-fA-F]{${len}}$`, 'u').test(hex)) {
					throw(new Error(`Invalid scram.toml: bad unicode escape \\${esc}${hex}`));
				}
				this.#pos += len;
				return(String.fromCodePoint(Number.parseInt(hex, 16)));
			}
			default:
				throw(new Error(`Invalid scram.toml: unknown escape sequence \\${esc ?? ''}`));
		}
	}

	#parseArray(): TomlValue[] {
		this.#pos += 1;
		const items: TomlValue[] = [];
		for (;;) {
			this.#skipWsAndComments(true);
			if (this.#src[this.#pos] === ']') {
				this.#pos += 1;
				return(items);
			}
			items.push(this.#parseValue());
			this.#skipWsAndComments(true);
			if (this.#src[this.#pos] === ',') {
				this.#pos += 1;
			} else if (this.#src[this.#pos] === ']') {
				this.#pos += 1;
				return(items);
			} else {
				throw(new Error('Invalid scram.toml: expected \',\' or \']\' in array'));
			}
		}
	}

	#parseInlineTable(): Map<string, unknown> {
		this.#pos += 1;
		const table = new Map<string, unknown>();
		for (;;) {
			this.#skipHorizontalWs();
			if (this.#src[this.#pos] === '}') {
				this.#pos += 1;
				return(table);
			}
			const path = this.#parseKeyPath();
			this.#skipHorizontalWs();
			if (this.#src[this.#pos] !== '=') {
				throw(new Error(`Invalid scram.toml: expected '=' inside inline table key '${path.join('.')}'`));
			}
			this.#pos += 1;
			this.#skipHorizontalWs();
			const value = this.#parseValue();
			this.#assignPath(table, path, value);
			this.#skipHorizontalWs();
			if (this.#src[this.#pos] === ',') {
				this.#pos += 1;
			} else if (this.#src[this.#pos] === '}') {
				this.#pos += 1;
				return(table);
			} else {
				throw(new Error('Invalid scram.toml: expected \',\' or \'}\' in inline table'));
			}
		}
	}

	#ensureTable(root: Map<string, unknown>, path: string[]): Map<string, unknown> {
		let cur = root;
		for (const seg of path) {
			const existing = cur.get(seg);
			if (existing === undefined) {
				const child = new Map<string, unknown>();
				cur.set(seg, child);
				cur = child;
			} else if (isTomlMap(existing)) {
				cur = existing;
			} else {
				throw(new Error(`Invalid scram.toml: key '${seg}' conflicts with existing non-table value`));
			}
		}
		return(cur);
	}

	#assignPath(target: Map<string, unknown>, path: string[], value: TomlValue): void {
		let cur = target;
		for (let i = 0; i < path.length - 1; i += 1) {
			const seg = path[i] ?? '';
			const existing = cur.get(seg);
			if (existing === undefined) {
				const child = new Map<string, unknown>();
				cur.set(seg, child);
				cur = child;
			} else if (isTomlMap(existing)) {
				cur = existing;
			} else {
				throw(new Error(`Invalid scram.toml: dotted key '${path.join('.')}' conflicts with existing value`));
			}
		}
		const leaf = path[path.length - 1] ?? '';
		if (cur.has(leaf)) {
			throw(new Error(`Invalid scram.toml: duplicate key '${path.join('.')}'`));
		}
		cur.set(leaf, value);
	}
}

/** Parse `[package]` `entry`/`name` and `[dependencies]` path targets from `scram.toml` with strict TOML 1.0 syntax. */
export function parseScramManifest(toml: string): { entry?: string; name?: string; dependencies: string[]; } {
	const doc = new TomlParser(toml).parseDocument();
	let entry: string | undefined;
	let name: string | undefined;
	const dependencies: string[] = [];

	const pkgRaw = doc.get('package');
	if (pkgRaw !== undefined) {
		if (!isTomlMap(pkgRaw)) {
			throw(new Error('Invalid scram.toml: [package] must be a table'));
		}
		const rawEntry = pkgRaw.get('entry');
		if (rawEntry !== undefined) {
			if (typeof rawEntry !== 'string' || rawEntry.trim() === '') {
				throw(new Error('Invalid scram.toml: package.entry must be a non-empty string'));
			}
			entry = rawEntry;
		}
		const rawName = pkgRaw.get('name');
		if (rawName !== undefined) {
			if (typeof rawName !== 'string' || rawName.trim() === '') {
				throw(new Error('Invalid scram.toml: package.name must be a non-empty string'));
			}
			name = rawName;
		}
	}

	const depsRaw = doc.get('dependencies');
	if (depsRaw !== undefined) {
		if (!isTomlMap(depsRaw)) {
			throw(new Error('Invalid scram.toml: [dependencies] must be a table'));
		}
		for (const [depName, depSpec] of depsRaw.entries()) {
			if (typeof depSpec === 'string') {
				if (depSpec.trim() === '') {
					throw(new Error(`Invalid scram.toml: dependencies.${depName} path must not be empty`));
				}
				dependencies.push(depSpec);
			} else if (isTomlMap(depSpec)) {
				const depPath = depSpec.get('path');
				if (typeof depPath !== 'string' || depPath.trim() === '') {
					throw(new Error(`Invalid scram.toml: dependencies.${depName}.path must be a non-empty string`));
				}
				dependencies.push(depPath);
			} else {
				throw(new Error(`Invalid scram.toml: unsupported dependency specification for '${depName}'`));
			}
		}
	}

	return({
		...(entry !== undefined ? { entry } : {}),
		...(name !== undefined ? { name } : {}),
		dependencies
	});
}

async function resolveScramBuildTarget(source: ContractSource, scramEntry: string): Promise<{ entry: string; packageName: string; pkgRootRel: string; }> {
	const root = await realpath(resolve(source.dir));
	if (scramEntry.endsWith('.scram')) {
		if (scramEntry.startsWith('/') || scramEntry.split(/[\\/]/u).includes('..')) {
			throw(new Error('The Scram entry path must be inside the source'));
		}
		const realEntry = await realpath(resolve(root, scramEntry)).catch(() => null);
		if (realEntry === null || !isInside(root, realEntry)) {
			throw(new Error('The Scram entry path must be inside the source'));
		}
		const entryRel = relative(root, realEntry).split(sep).join('/');
		return({ entry: entryRel, packageName: source.package, pkgRootRel: relative(root, dirname(realEntry)).split(sep).join('/') });
	}
	const manifestFull = join(root, scramEntry);
	const realManifest = await realpath(manifestFull).catch(() => null);
	if (realManifest === null || !isInside(root, realManifest)) {
		throw(new Error('scram.toml must be inside the source'));
	}
	const pkgRoot = dirname(realManifest);
	const pkgRootRel = relative(root, pkgRoot).split(sep).join('/');
	const parsed = parseScramManifest(await readFile(realManifest, 'utf-8'));
	const packageName = parsed.name !== undefined && PACKAGE_NAME.test(parsed.name) ? parsed.name : source.package;
	if (parsed.entry === undefined) {
		return({ entry: relative(root, realManifest).split(sep).join('/'), packageName, pkgRootRel });
	}
	if (parsed.entry.startsWith('/') || parsed.entry.split(/[\\/]/u).includes('..')) {
		throw(new Error('The Scram entry path must be inside the package'));
	}
	const realEntry = await realpath(resolve(pkgRoot, parsed.entry)).catch(() => null);
	if (realEntry === null || !isInside(pkgRoot, realEntry) || !isInside(root, realEntry)) {
		throw(new Error('The Scram entry path must resolve inside the package'));
	}
	const entryRel = relative(root, realEntry).split(sep).join('/');
	return({ entry: entryRel, packageName, pkgRootRel });
}

function normalizeScramManifestPath(rawPath: string): string {
	const trimmed = rawPath.replace(/\\/gu, '/').trim();
	const prefix = `${BUILD_SOURCE_DIR}/`;
	const rel = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
	if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) {
		throw(new Error(`Invalid path in Scram source-manifest.json: ${rawPath}`));
	}
	return(rel);
}

async function readScramSourceManifest(
	crateDir: string,
	source: ContractSource,
	scramEntry: string,
	target: { entry: string; pkgRootRel: string; }
): Promise<SourceFile[]> {
	const manifestJsonPath = join(crateDir, 'source-manifest.json');
	const rawManifest = await readFile(manifestJsonPath, 'utf-8').catch(() => {
		throw(new Error('Scram Stage 2 build did not produce required /out/source-manifest.json'));
	});
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawManifest);
	} catch {
		throw(new Error('Invalid Scram source-manifest.json'));
	}
	if (typeof parsed !== 'object' || parsed === null) {
		throw(new Error('Invalid Scram source-manifest.json: root must be an object'));
	}
	const entryRaw = Reflect.get(parsed, 'entry');
	const filesRaw = Reflect.get(parsed, 'files');
	if (typeof entryRaw !== 'string' || !Array.isArray(filesRaw) || filesRaw.length === 0) {
		throw(new Error('Invalid Scram source-manifest.json: missing entry or files'));
	}
	const root = await realpath(resolve(source.dir));
	const pkgRoot = target.pkgRootRel === '' ? root : resolve(root, target.pkgRootRel);
	const normalizedEntry = normalizeScramManifestPath(entryRaw);
	const realManifestEntry = await realpath(resolve(root, normalizedEntry)).catch(() => null);
	if (realManifestEntry === null || !isInside(pkgRoot, realManifestEntry) || !isInside(root, realManifestEntry)) {
		throw(new Error(`Scram source-manifest.json entry '${entryRaw}' escapes package root`));
	}
	if (relative(root, realManifestEntry).split(sep).join('/') !== target.entry && !scramEntry.endsWith('scram.toml')) {
		throw(new Error(`Scram source-manifest.json entry '${normalizedEntry}' does not match '${target.entry}'`));
	}

	const reader = new SourceReader(root);
	const byPath = new Map<string, SourceFile>();
	const addVerifiedFile = async (relPath: string, expectedSha256?: string) => {
		const realTarget = await realpath(resolve(root, relPath)).catch(() => null);
		if (realTarget === null || !isInside(root, realTarget)) {
			throw(new Error(`Scram source-manifest.json file '${relPath}' escapes source root`));
		}
		const file = await reader.file(root, realTarget);
		if (file === null) {
			throw(new Error(`Scram source-manifest.json file '${relPath}' is unreadable or exceeds size limits`));
		}
		if (expectedSha256 !== undefined) {
			const actualSha = createHash('sha256').update(file.content).digest('hex');
			if (actualSha !== expectedSha256.toLowerCase()) {
				throw(new Error(`Scram source-manifest.json SHA-256 mismatch for '${relPath}'`));
			}
		}
		if (!byPath.has(file.path)) {
			byPath.set(file.path, file);
		}
	};

	for (const item of filesRaw) {
		if (typeof item === 'string') {
			await addVerifiedFile(normalizeScramManifestPath(item));
		} else if (typeof item === 'object' && item !== null) {
			const itemPath = Reflect.get(item, 'path');
			const itemSha = Reflect.get(item, 'sha256');
			if (typeof itemPath !== 'string') {
				throw(new Error('Invalid Scram source-manifest.json file entry'));
			}
			if (itemSha !== undefined && (typeof itemSha !== 'string' || !/^[0-9a-fA-F]{64}$/u.test(itemSha))) {
				throw(new Error(`Invalid Scram source-manifest.json sha256 for '${itemPath}'`));
			}
			await addVerifiedFile(normalizeScramManifestPath(itemPath), itemSha);
		} else {
			throw(new Error('Invalid Scram source-manifest.json file entry'));
		}
	}

	if (!byPath.has(target.entry) && target.entry.endsWith('.scram')) {
		throw(new Error(`Scram source-manifest.json omitted compiled entrypoint '${target.entry}'`));
	}
	if (scramEntry.endsWith('scram.toml') && !byPath.has(scramEntry)) {
		await addVerifiedFile(scramEntry);
	}
	const lockRel = target.pkgRootRel === '' ? 'scram.lock' : `${target.pkgRootRel}/scram.lock`;
	if ((await lstat(join(root, lockRel)).catch(() => null))?.isFile() === true && !byPath.has(lockRel)) {
		await addVerifiedFile(lockRel);
	}
	return([...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)));
}

/** Detect whether `source` is a `.scram` / `scram.toml` contract and return its entry path relative to `source.dir`. */
export async function detectScramEntry(source: ContractSource): Promise<string | undefined> {
	if (source.manifestPath !== undefined) {
		const manifest = manifestOf(source);
		return(isScramManifestPath(manifest) ? manifest : undefined);
	}
	if ((await lstat(join(source.dir, 'Cargo.toml')).catch(() => null))?.isFile() === true) {
		return(undefined);
	}
	if ((await lstat(join(source.dir, 'scram.toml')).catch(() => null))?.isFile() === true) {
		return('scram.toml');
	}
	const entries = await readdir(source.dir, { withFileTypes: true }).catch(() => []);
	const scramFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.scram')).map((entry) => entry.name).sort();
	const preferred = `${source.package}.scram`;
	if (scramFiles.includes(preferred)) {
		return(preferred);
	}
	return(scramFiles.length === 1 ? scramFiles[0] : undefined);
}

/** Compile a `.scram` / `scram.toml` source into a deterministic sBPF Rust crate offline inside the build image. */
async function compileScramToCrate(source: ContractSource, scramEntry: string, run: CommandRunner, options?: { scramPin?: Partial<ScramToolchainPin> | undefined; }): Promise<{ dir: string; source: ContractSource; sourceFiles: SourceFile[]; }> {
	validateScramPin(resolveScramPin(options?.scramPin));
	const target = await resolveScramBuildTarget(source, scramEntry);
	const crateDir = await mkdtemp(join(tmpdir(), 'keeta-scram-crate-'));
	try {
		await inImage(
			run,
			source,
			crateDir,
			`scram build ${shellQuote(target.entry)} --target keeta-sbpf --package-name ${shellQuote(target.packageName)} --emit-source-manifest /out/source-manifest.json --source-root ${shellQuote(BUILD_SOURCE_DIR)} -o /out`,
			`Compiling Scram contract ${target.packageName}`,
			{ network: false, scramPin: options?.scramPin, requireScramCompiler: true }
		);
		const crateSource: ContractSource = { dir: crateDir, manifestPath: 'Cargo.toml', package: target.packageName };
		if (!(await hasCargoLock(crateSource))) {
			throw(new Error(`Scram Stage 2 build for ${target.packageName} did not produce required Cargo.lock`));
		}
		const sourceFiles = await readScramSourceManifest(crateDir, source, scramEntry, target);
		return({ dir: crateDir, source: crateSource, sourceFiles });
	} catch (error) {
		await rm(crateDir, { recursive: true, force: true });
		throw(error);
	}
}

/** Build `source.package` in the build image: the program, and its SHA-256. */
export async function verifiableBuild(source: ContractSource, run: CommandRunner = runCommand, options?: { locked?: boolean | undefined; scramPin?: Partial<ScramToolchainPin> | undefined; }): Promise<{ program: Buffer; sha256: string; builder: BuilderInfo; }> {
	if (!PACKAGE_NAME.test(source.package)) {
		throw(new Error(`Not a package name: ${source.package}`));
	}
	const scramEntry = await detectScramEntry(source);
	if (scramEntry !== undefined && options?.locked === false) {
		throw(new Error('Scram Stage 2 builds require --locked dependency resolution'));
	}
	const prepared = scramEntry === undefined ? undefined : await compileScramToCrate(source, scramEntry, run, { scramPin: options?.scramPin });
	const buildSource = prepared?.source ?? source;
	const useLocked = scramEntry !== undefined || (options?.locked ?? (await hasCargoLock(buildSource)));
	if (useLocked && !(await hasCargoLock(buildSource))) {
		throw(new Error(`Missing required Cargo.lock for locked build of ${buildSource.package}`));
	}
	const fetchFlags = useLocked ? '--locked ' : '';
	const sbfTailFlags = useLocked ? '--locked --offline' : '--offline';
	try {
		// The package's own manifest: given a workspace's, cargo-build-sbf looks for every member's program.
		const packageManifest = `${await packageDirOf(buildSource, run)}/Cargo.toml`;
		const out = await mkdtemp(join(tmpdir(), 'keeta-contract-build-'));
		const dependencies = await dependencyDir();
		try {
			await inImage(run, buildSource, out, `cargo fetch ${fetchFlags}--manifest-path ${shellQuote(packageManifest)}`, `Fetching ${buildSource.package}'s dependencies`, { network: true, dependencies, scramPin: options?.scramPin });
			// The build runs the source's build scripts and macros: offline, with what was fetched.
			await inImage(run, buildSource, out, `cargo-build-sbf --arch v3 --tools-version ${PLATFORM_TOOLS_VERSION} --manifest-path ${shellQuote(packageManifest)} --sbf-out-dir /out -- ${sbfTailFlags}`, `Building ${buildSource.package}`, { network: false, dependencies, scramPin: options?.scramPin });
			const path = join(out, `${buildSource.package.replace(/-/gu, '_')}.so`);
			// The build wrote it, so it is not trusted: a link would read a file of this machine's instead.
			if ((await lstat(path).catch(() => null))?.isFile() !== true) {
				throw(new Error(`The build of ${buildSource.package} made no program`));
			}
			const program = await readFile(path);
			return({ program, sha256: createHash('sha256').update(program).digest('hex'), builder: builderInfo(options?.scramPin) });
		} finally {
			await rm(out, { recursive: true, force: true });
			await rm(dependencies, { recursive: true, force: true });
		}
	} finally {
		if (prepared !== undefined) {
			await rm(prepared.dir, { recursive: true, force: true });
		}
	}
}

/** The crate that prints a contract's interface: it calls the package's `contract_interface()`. */
export function interfaceExporter(packageDir: string, crateName: string): { manifest: string; main: string; } {
	return({
		manifest: [
			'[package]',
			'name = "keeta-contract-interface-export"',
			'version = "0.0.0"',
			'edition = "2021"',
			'publish = false',
			'',
			'[dependencies]',
			`contract = { package = ${JSON.stringify(crateName)}, path = ${JSON.stringify(packageDir)} }`,
			'',
			'[workspace]',
			''
		].join('\n'),
		main: 'fn main() {\n\tprint!("{}", contract::contract_interface().to_json());\n}\n'
	});
}

/** The contract's interface (JSON), exported in the build image from `source`. */
export async function exportInterface(source: ContractSource, run: CommandRunner = runCommand, options?: { scramPin?: Partial<ScramToolchainPin> | undefined; }): Promise<unknown> {
	if (!PACKAGE_NAME.test(source.package)) {
		throw(new Error(`Not a package name: ${source.package}`));
	}
	const scramEntry = await detectScramEntry(source);
	const prepared = scramEntry === undefined ? undefined : await compileScramToCrate(source, scramEntry, run, { scramPin: options?.scramPin });
	const buildSource = prepared?.source ?? source;
	const out = await mkdtemp(join(tmpdir(), 'keeta-contract-interface-'));
	const dependencies = await dependencyDir();
	try {
		const exporter = interfaceExporter(`${BUILD_SOURCE_DIR}/${await packageDirOf(buildSource, run)}`, buildSource.package);
		await writeFile(join(out, 'Cargo.toml'), exporter.manifest);
		await mkdir(join(out, 'src'));
		await writeFile(join(out, 'src', 'main.rs'), exporter.main);
		// Fetch, keeping the lock file it resolves; then build and run the exporter, which runs the source's code, offline.
		await inImage(run, buildSource, out, 'cp -a /out /tmp/export && cargo fetch --manifest-path /tmp/export/Cargo.toml && cp /tmp/export/Cargo.lock /out/Cargo.lock', `Fetching ${buildSource.package}'s interface exporter`, { network: true, dependencies, scramPin: options?.scramPin });
		const printed = await inImage(run, buildSource, out, 'cp -a /out /tmp/export && cargo run --quiet --offline --locked --manifest-path /tmp/export/Cargo.toml', `Exporting ${buildSource.package}'s interface`, { network: false, dependencies, scramPin: options?.scramPin });
		const parsed: unknown = JSON.parse(printed);
		return(parsed);
	} finally {
		await rm(out, { recursive: true, force: true });
		await rm(dependencies, { recursive: true, force: true });
		if (prepared !== undefined) {
			await rm(prepared.dir, { recursive: true, force: true });
		}
	}
}

/** Most bytes of source files a verification keeps, in all, and for one file. */
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const SOURCE_FILE = /\.(?:rs|toml|lock|md|scram)$/u;

type SourceFile = { path: string; content: string; };

/** Whether `path` is `dir` or inside it. */
function isInside(dir: string, path: string): boolean {
	const inside = relative(dir, path);
	return(inside === '' || (!inside.startsWith('..') && !isAbsolute(inside)));
}

/** Reads source files within the size limits, shared by everything one verification keeps. */
class SourceReader {
	#total = 0;
	/** The source's root, its links resolved: no file outside it is read */
	readonly #source: string;

	constructor(source: string) {
		this.#source = source;
	}

	/**
	 * The file at `path`, its path given relative to `root`; `null` if
	 * missing, over the limits, or not a plain file inside the source. The
	 * source is not trusted: a link in it could point anywhere on this
	 * machine, and what it points to would be served as verified source.
	 */
	async file(root: string, path: string): Promise<SourceFile | null> {
		const info = await lstat(path).catch(() => null);
		if (info === null || !info.isFile() || info.size > MAX_FILE_BYTES || this.#total + info.size > MAX_SOURCE_BYTES) {
			return(null);
		}
		const real = await realpath(path).catch(() => null);
		if (real === null || !isInside(this.#source, real)) {
			return(null);
		}
		this.#total += info.size;
		return({ path: relative(root, path).split(sep).join('/'), content: await readFile(path, 'utf-8') });
	}

	/** A package's source files, under `dir`, with paths relative to `root`. */
	async package(root: string, dir: string): Promise<SourceFile[]> {
		const files: SourceFile[] = [];
		const walk = async (at: string): Promise<void> => {
			for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
				if (entry.name === 'target' || entry.name.startsWith('.')) {
					continue;
				}
				const path = join(at, entry.name);
				if (entry.isDirectory()) {
					await walk(path);
				} else if (SOURCE_FILE.test(entry.name)) {
					const file = await this.file(root, path);
					if (file !== null) {
						files.push(file);
					}
				}
			}
		};
		await walk(dir);
		return(files);
	}
}

/**
 * A local package a contract builds with besides its own, such as the
 * contract SDK. Many contracts share one, so a verification names it by
 * the hash of its source instead of listing its files with the contract's.
 */
export interface ContractLibrary {
	name: string;
	version: string;
	/** Its directory, relative to the source's root */
	dir: string;
	/**
	 * The SHA-256 of its files (`libraryHash`), with their paths taken from
	 * its own directory: the same source has the same hash in any repository
	 */
	sha256: string;
	/** Its files, relative to its directory */
	files: SourceFile[];
}

/** The SHA-256 a library is known by: of each file's path, length and content, in path order. */
export function libraryHash(files: SourceFile[]): string {
	const hash = createHash('sha256');
	for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
		const content = Buffer.from(file.content, 'utf-8');
		hash.update(`${file.path}\n${content.length}\n`);
		hash.update(content);
	}
	return(hash.digest('hex'));
}

/**
 * The source a verification shows: the contract's own files (its
 * package, and the workspace's manifest and lock file, which pin every
 * dependency), and the other local packages it builds with as libraries.
 */
export async function sourceFiles(source: ContractSource, packages: LocalPackage[], workspaceDir?: string): Promise<{ files: SourceFile[]; libraries: ContractLibrary[]; }> {
	const root = resolve(source.dir);
	const reader = new SourceReader(await realpath(root));
	const files: SourceFile[] = [];
	const own = packages.find((entry) => entry.name === source.package);
	const manifestDir = resolve(root, manifestOf(source), '..');
	// The manifest given, and the workspace's root above it: its manifest's profiles and patches, and its lock file, shape the build.
	const workspace = workspaceDir === undefined ? manifestDir : resolve(root, workspaceDir);
	for (const dir of new Set([workspace, manifestDir])) {
		if (own !== undefined && resolve(root, own.dir) === dir) {
			continue;
		}
		for (const name of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) {
			const file = await reader.file(root, join(dir, name));
			if (file !== null) {
				files.push(file);
			}
		}
	}
	if (own !== undefined) {
		files.push(...await reader.package(root, join(root, own.dir)));
	}

	const libraries: ContractLibrary[] = [];
	for (const library of packages.filter((entry) => entry !== own)) {
		const dir = join(root, library.dir);
		const libraryFiles = await reader.package(dir, dir);
		libraries.push({ ...library, sha256: libraryHash(libraryFiles), files: libraryFiles });
	}
	return({ files, libraries });
}

/** A check of a contract's source against the code the network runs. */
export interface ContractVerification {
	format: 'keeta-contract-verification/v1';
	contract: string;
	/** The SHA-256 of the contract's code, as the network records it */
	codeHash: string;
	/** The SHA-256 of the program built from the source */
	builtHash: string;
	/** Whether they match: the source is what runs */
	verified: boolean;
	source: { repository: string; commit: string; } | { local: string; };
	package: string;
	manifestPath: string;
	builder: BuilderInfo;
	/** The contract's interface, from `contract_interface()`; `null` if it has none */
	interface: unknown;
	/** The contract's own source files, relative to the source's root */
	files: SourceFile[];
	/** The other local packages it builds with, such as the contract SDK */
	libraries: ContractLibrary[];
	verifiedAt: string;
}

const COMMIT = /^[0-9a-f]{40}$/u;

/** A repository at an exact commit, checked out into a new directory. */
export async function checkout(repository: string, commit: string, run: CommandRunner = runCommand): Promise<string> {
	if (!COMMIT.test(commit)) {
		throw(new Error('The commit must be a full 40-character commit hash, so the source cannot move'));
	}
	const dir = await mkdtemp(join(tmpdir(), 'keeta-contract-source-'));
	try {
		// A server that stops sending would otherwise hold the clone, and a verifier's queue, for good.
		await check(run, 'git', ['clone', '--quiet', '--no-checkout', '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60', '--', repository, dir], `Cloning ${repository}`);
		await check(run, 'git', ['-C', dir, 'checkout', '--quiet', '--detach', commit], `Checking out ${commit}`);
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw(error);
	}
	return(dir);
}

export async function verifyContract(input: {
	contract: string;
	codeHash: string;
	source: ContractSource;
	origin: ContractVerification['source'];
	run?: CommandRunner;
	scramPin?: Partial<ScramToolchainPin> | undefined;
}): Promise<ContractVerification> {
	const run = input.run ?? runCommand;
	const scramEntry = await detectScramEntry(input.source);
	const prepared = scramEntry === undefined ? undefined : await compileScramToCrate(input.source, scramEntry, run, { scramPin: input.scramPin });
	const buildSource = prepared?.source ?? input.source;
	const buildOptions = prepared === undefined
		? undefined
		: { locked: true, ...(input.scramPin !== undefined ? { scramPin: input.scramPin } : {}) };
	try {
		const built = await verifiableBuild(buildSource, run, buildOptions);
		const { packages, workspaceDir } = await localPackagesOf(buildSource, run, buildOptions);
		let contractInterface: unknown = null;
		try {
			contractInterface = await exportInterface(buildSource, run, input.scramPin !== undefined ? { scramPin: input.scramPin } : undefined);
		} catch {
			/* A contract need not describe its interface */
		}
		const collected = prepared === undefined ? await sourceFiles(input.source, packages, workspaceDir) : { files: prepared.sourceFiles, libraries: [] };
		return({
			format: 'keeta-contract-verification/v1',
			contract: input.contract,
			codeHash: input.codeHash.toLowerCase(),
			builtHash: built.sha256,
			verified: built.sha256 === input.codeHash.toLowerCase(),
			source: input.origin,
			package: buildSource.package,
			manifestPath: scramEntry ?? manifestOf(input.source),
			builder: built.builder,
			interface: contractInterface,
			...collected,
			verifiedAt: new Date().toISOString()
		});
	} finally {
		if (prepared !== undefined) {
			await rm(prepared.dir, { recursive: true, force: true });
		}
	}
}
