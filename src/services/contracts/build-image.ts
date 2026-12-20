/**
 * The environment contracts are built in when a build must be checkable:
 * a Docker image with every tool pinned, so the same source always gives
 * the same program, byte for byte, on any machine. A verifier rebuilds a
 * contract's source in it and compares the SHA-256 with the code hash the
 * network recorded when the contract was deployed.
 *
 * The image is defined here, not pulled from a registry: its tag is the
 * SHA-256 of this Dockerfile, so a verification names exactly the
 * environment it used, and anyone can build the same one.
 */
import { createHash } from 'node:crypto';

/** The Anza (Agave) release whose `cargo-build-sbf` builds contracts. */
export const AGAVE_VERSION = 'v4.3.2';

/** The platform tools (`rustc` and LLVM for sBPF) it builds with. */
export const PLATFORM_TOOLS_VERSION = 'v1.57';

/** The Scram compiler version pinned for `.scram` contract builds. */
export const SCRAM_VERSION = '1.0.0';

/** SHA-256 digest of the pinned Scram compiler binary or tarball. */
export const SCRAM_SHA256 = '';

/** HTTPS URL of the pinned Scram CLI release tarball when fetched by archive. */
export const SCRAM_DOWNLOAD_URL = '';

/** Optional HTTPS Git repository URL when building a commit-pinned Scram compiler. */
export const SCRAM_GIT_REPOSITORY = '';

/** Optional 40-character Git commit SHA when building a commit-pinned Scram compiler. */
export const SCRAM_GIT_COMMIT = '';

/** Builds are for one platform, so their output does not depend on the host's. */
export const BUILD_PLATFORM = 'linux/amd64';

/** Where the source is put inside the container: the same path everywhere, as builds may embed it. */
export const BUILD_SOURCE_DIR = '/build';

/** Explicit cryptographic pin for the Stage 2 Scram compiler toolchain. */
export interface ScramToolchainPin {
	version: string;
	sha256: string;
	downloadUrl?: string | undefined;
	gitRepository?: string | undefined;
	gitCommit?: string | undefined;
}

const SHA256_HEX = /^[0-9a-f]{64}$/iu;
const GIT_COMMIT_HEX = /^[0-9a-f]{40}$/iu;
const HTTPS_URL = /^https:\/\/\S+$/u;

/** Validate that a Scram compiler pin carries a SHA-256 digest and a pinned archive or commit source. */
export function validateScramPin(pin: Partial<ScramToolchainPin>): ScramToolchainPin {
	const version = (pin.version ?? SCRAM_VERSION).trim();
	const sha256 = (pin.sha256 ?? '').trim().toLowerCase();
	const downloadUrl = pin.downloadUrl?.trim() || undefined;
	const gitRepository = pin.gitRepository?.trim() || undefined;
	const gitCommit = pin.gitCommit?.trim().toLowerCase() || undefined;

	if (version === '') {
		throw(new Error('Scram compiler pin missing SCRAM_VERSION'));
	}
	if (!SHA256_HEX.test(sha256)) {
		throw(new Error('Scram compiler pin missing a valid 64-hex SCRAM_SHA256 digest'));
	}
	const hasDownload = downloadUrl !== undefined;
	const hasGit = gitRepository !== undefined || gitCommit !== undefined;
	if (!hasDownload && !hasGit) {
		throw(new Error('Scram compiler pin requires either SCRAM_DOWNLOAD_URL or SCRAM_GIT_REPOSITORY+SCRAM_GIT_COMMIT'));
	}
	if (downloadUrl !== undefined && !HTTPS_URL.test(downloadUrl)) {
		throw(new Error('Scram compiler SCRAM_DOWNLOAD_URL must be an https:// URL'));
	}
	if (hasGit) {
		if (gitRepository === undefined || !HTTPS_URL.test(gitRepository)) {
			throw(new Error('Scram compiler SCRAM_GIT_REPOSITORY must be an https:// URL'));
		}
		if (gitCommit === undefined || !GIT_COMMIT_HEX.test(gitCommit)) {
			throw(new Error('Scram compiler SCRAM_GIT_COMMIT must be a 40-hex commit hash'));
		}
	}
	return({
		version,
		sha256,
		...(downloadUrl !== undefined ? { downloadUrl } : {}),
		...(gitRepository !== undefined ? { gitRepository } : {}),
		...(gitCommit !== undefined ? { gitCommit } : {})
	});
}

/** Construct the pinned build Dockerfile for the supplied (or default) Scram toolchain pin. */
export function buildDockerfile(pin?: Partial<ScramToolchainPin>): string {
	const version = pin?.version ?? SCRAM_VERSION;
	const sha256 = pin?.sha256 ?? SCRAM_SHA256;
	const downloadUrl = pin?.downloadUrl ?? SCRAM_DOWNLOAD_URL;
	const gitRepository = pin?.gitRepository ?? SCRAM_GIT_REPOSITORY;
	const gitCommit = pin?.gitCommit ?? SCRAM_GIT_COMMIT;
	return([
		'# keeta-contract verifiable build environment',
		'FROM rust@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1',
		'ENV DEBIAN_FRONTEND=noninteractive',
		'RUN apt-get update && apt-get install -y --no-install-recommends bzip2 ca-certificates curl git && rm -rf /var/lib/apt/lists/*',
		`RUN sh -c "$(curl -sSfL https://release.anza.xyz/${AGAVE_VERSION}/install)"`,
		'ENV PATH="/root/.local/share/solana/install/active_release/bin:$PATH"',
		`ARG SCRAM_VERSION=${version}`,
		`ARG SCRAM_SHA256=${sha256}`,
		`ARG SCRAM_DOWNLOAD_URL=${downloadUrl}`,
		`ARG SCRAM_GIT_REPOSITORY=${gitRepository}`,
		`ARG SCRAM_GIT_COMMIT=${gitCommit}`,
		'RUN if [ -n "${SCRAM_DOWNLOAD_URL}" ]; then \\',
		'\techo "${SCRAM_SHA256}" | grep -Eq \'^[0-9a-fA-F]{64}$\' \\',
		'\t&& curl -fsSL "${SCRAM_DOWNLOAD_URL}" -o /tmp/scram.tar.gz \\',
		'\t&& echo "${SCRAM_SHA256}  /tmp/scram.tar.gz" | sha256sum -c - \\',
		'\t&& tar -xzf /tmp/scram.tar.gz -C /usr/local/bin scram \\',
		'\t&& chmod 755 /usr/local/bin/scram \\',
		'\t&& rm -f /tmp/scram.tar.gz; \\',
		'elif [ -n "${SCRAM_GIT_REPOSITORY}" ] && [ -n "${SCRAM_GIT_COMMIT}" ]; then \\',
		'\techo "${SCRAM_SHA256}" | grep -Eq \'^[0-9a-fA-F]{64}$\' \\',
		'\t&& echo "${SCRAM_GIT_COMMIT}" | grep -Eq \'^[0-9a-fA-F]{40}$\' \\',
		'\t&& git clone --quiet --no-checkout "${SCRAM_GIT_REPOSITORY}" /tmp/scram-src \\',
		'\t&& git -C /tmp/scram-src checkout --quiet --detach "${SCRAM_GIT_COMMIT}" \\',
		'\t&& cargo build --release --locked --manifest-path /tmp/scram-src/Cargo.toml -p scram-cli \\',
		'\t&& echo "${SCRAM_SHA256}  /tmp/scram-src/target/release/scram" | sha256sum -c - \\',
		'\t&& install -m 755 /tmp/scram-src/target/release/scram /usr/local/bin/scram \\',
		'\t&& rm -rf /tmp/scram-src; \\',
		'else \\',
		'\techo "scram compiler pin required: set SCRAM_SHA256 with SCRAM_DOWNLOAD_URL or SCRAM_GIT_REPOSITORY+SCRAM_GIT_COMMIT" >&2; \\',
		'\texit 1; \\',
		'fi',
		'# Fetch the platform tools into the image, so builds do not download them',
		'RUN cargo new --lib /tmp/warm && cd /tmp/warm \\',
		'\t&& printf \'[lib]\\ncrate-type = ["cdylib"]\\n\' >> Cargo.toml \\',
		`\t&& cargo-build-sbf --arch v3 --tools-version ${PLATFORM_TOOLS_VERSION} \\`,
		'\t&& rm -rf /tmp/warm',
		'# Builds run as an unprivileged user: it uses the toolchain where root installed it, and writes the build path',
		`RUN chmod 755 /root && mkdir -p ${BUILD_SOURCE_DIR} && chmod 1777 ${BUILD_SOURCE_DIR}`,
		`WORKDIR ${BUILD_SOURCE_DIR}`,
		''
	].join('\n'));
}

export const BUILD_DOCKERFILE: string = buildDockerfile();

/** The image's tag: the SHA-256 of the Dockerfile, so it names its environment exactly. */
export function buildImageTag(dockerfile: string = BUILD_DOCKERFILE): string {
	return(`keeta-contract-build:${createHash('sha256').update(dockerfile).digest('hex').slice(0, 16)}`);
}
