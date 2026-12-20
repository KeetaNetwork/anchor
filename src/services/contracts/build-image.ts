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

/** Optional SHA-256 of the Scram CLI release archive when fetched at image build time. */
export const SCRAM_SHA256 = '';

/** Optional URL of the Scram CLI release archive when fetched at image build time. */
export const SCRAM_DOWNLOAD_URL = '';

/** Builds are for one platform, so their output does not depend on the host's. */
export const BUILD_PLATFORM = 'linux/amd64';

/** Where the source is put inside the container: the same path everywhere, as builds may embed it. */
export const BUILD_SOURCE_DIR = '/build';

export const BUILD_DOCKERFILE: string = [
	'# keeta-contract verifiable build environment',
	'FROM rust@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1',
	'ENV DEBIAN_FRONTEND=noninteractive',
	'RUN apt-get update && apt-get install -y --no-install-recommends bzip2 ca-certificates curl git && rm -rf /var/lib/apt/lists/*',
	`RUN sh -c "$(curl -sSfL https://release.anza.xyz/${AGAVE_VERSION}/install)"`,
	'ENV PATH="/root/.local/share/solana/install/active_release/bin:$PATH"',
	`ARG SCRAM_VERSION=${SCRAM_VERSION}`,
	`ARG SCRAM_SHA256=${SCRAM_SHA256}`,
	`ARG SCRAM_DOWNLOAD_URL=${SCRAM_DOWNLOAD_URL}`,
	'RUN if [ -n "${SCRAM_DOWNLOAD_URL}" ]; then \\',
	'\ttest -n "${SCRAM_SHA256}" \\',
	'\t&& curl -fsSL "${SCRAM_DOWNLOAD_URL}" -o /tmp/scram.tar.gz \\',
	'\t&& echo "${SCRAM_SHA256}  /tmp/scram.tar.gz" | sha256sum -c - \\',
	'\t&& tar -xzf /tmp/scram.tar.gz -C /usr/local/bin scram \\',
	'\t&& chmod 755 /usr/local/bin/scram \\',
	'\t&& rm -f /tmp/scram.tar.gz; \\',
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
].join('\n');

/** The image's tag: the SHA-256 of the Dockerfile, so it names its environment exactly. */
export function buildImageTag(): string {
	return(`keeta-contract-build:${createHash('sha256').update(BUILD_DOCKERFILE).digest('hex').slice(0, 16)}`);
}
