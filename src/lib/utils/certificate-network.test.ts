import { test, expect, vi } from 'vitest';
import * as KeetaNet from '@keetanetwork/keetanet-client';
import {
	certificateChainConfigFromBundle,
	DEFAULT_CERTIFICATE_BUNDLE_DELIMITER,
	verifyAccountCertificateChain
} from './certificate-network.js';
import { Certificate } from '../certificates.js';
import { buildChain, testSeed } from './tests/certificates.js';
import { createNodeAndClient } from './tests/node.js';

const VALID_NETWORK = 'test';

async function makeRootPEM(seedOffset: number): Promise<string> {
	const { root } = await buildChain({
		rootIssuer: KeetaNet.lib.Account.fromSeed(testSeed, seedOffset),
		leafSubject: KeetaNet.lib.Account.fromSeed(testSeed, seedOffset + 1)
	});
	return(root.toPEM());
}

const [singleRoot, multiRootA, multiRootB, customRootA, customRootB, padRoot] = await Promise.all([
	makeRootPEM(0),
	makeRootPEM(10),
	makeRootPEM(20),
	makeRootPEM(30),
	makeRootPEM(40),
	makeRootPEM(50)
]);

test.each([
	{
		name: 'single cert, default delimiter',
		args: { pemBundle: singleRoot },
		expected: 1
	},
	{
		name: 'multi cert, default delimiter',
		args: { pemBundle: [multiRootA, multiRootB].join(DEFAULT_CERTIFICATE_BUNDLE_DELIMITER) },
		expected: 2
	},
	{
		name: 'custom delimiter',
		args: { pemBundle: [customRootA, customRootB].join('###'), delimiter: '###' },
		expected: 2
	},
	{
		name: 'trims whitespace and discards empty entries',
		args: { pemBundle: `   ${padRoot}   ${DEFAULT_CERTIFICATE_BUNDLE_DELIMITER}${DEFAULT_CERTIFICATE_BUNDLE_DELIMITER}   ` },
		expected: 1
	}
])('certificateChainConfigFromBundle: $name', function({ args, expected }) {
	const config = certificateChainConfigFromBundle({ network: VALID_NETWORK, ...args });
	expect(config.trustedIssuers).toHaveLength(expected);
	expect(config.client).toBeDefined();
});

test('certificateChainConfigFromBundle: throws when bundle yields zero certificates', function() {
	expect(function() {
		certificateChainConfigFromBundle({
			pemBundle: `   ${DEFAULT_CERTIFICATE_BUNDLE_DELIMITER}   `,
			network: VALID_NETWORK
		});
	}).toThrow(/no certificates/);
});

const hourMs = 60 * 60 * 1000;

/**
 * An account and a trusted root for the certificate-validity tests.
 */
async function validityFixture(seedOffset: number) {
	const account = KeetaNet.lib.Account.fromSeed(testSeed, seedOffset);
	const rootIssuer = KeetaNet.lib.Account.fromSeed(testSeed, seedOffset + 1);
	const { root } = await buildChain({ rootIssuer, leafSubject: account });

	async function buildLeaf(serial: number, validFrom: Date, validTo: Date): Promise<Certificate> {
		return(await new Certificate.Builder({
			issuer: rootIssuer,
			subject: account,
			issuerDN: root.subjectDN,
			serial: serial,
			validFrom: validFrom,
			validTo: validTo
		}).build());
	}

	return({ account, root, buildLeaf });
}

test('verifyAccountCertificateChain: a certificate stops passing once it expires', async function() {
	const { account, root, buildLeaf } = await validityFixture(100);
	await using nodeAndClient = await createNodeAndClient(account);
	nodeAndClient.fees.disable();

	const now = Date.now();
	const leaf = await buildLeaf(10, new Date(now - hourMs), new Date(now + hourMs));
	await nodeAndClient.userClient.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, leaf, null);

	const args = { account, client: nodeAndClient.userClient.client, trustedIssuers: [root] };
	expect(await verifyAccountCertificateChain(args)).toBe('trusted');

	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(now + (2 * hourMs));
		expect(await verifyAccountCertificateChain(args)).toBe('untrusted');
	} finally {
		vi.useRealTimers();
	}
});

test.each([
	{ name: 'already expired when published', fromHours: -2, toHours: -1 },
	{ name: 'not yet valid', fromHours: 1, toHours: 2 }
])('verifyAccountCertificateChain: a certificate that is $name does not pass', async function({ fromHours, toHours }) {
	const { account, root, buildLeaf } = await validityFixture(110);
	await using nodeAndClient = await createNodeAndClient(account);
	nodeAndClient.fees.disable();

	const now = Date.now();
	const leaf = await buildLeaf(10, new Date(now + (fromHours * hourMs)), new Date(now + (toHours * hourMs)));
	await nodeAndClient.userClient.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, leaf, null);

	const status = await verifyAccountCertificateChain({ account, client: nodeAndClient.userClient.client, trustedIssuers: [root] });
	expect(status).toBe('untrusted');
});

test('verifyAccountCertificateChain: a valid certificate passes after an expired one', async function() {
	const { account, root, buildLeaf } = await validityFixture(120);
	await using nodeAndClient = await createNodeAndClient(account);
	nodeAndClient.fees.disable();

	const now = Date.now();
	const expired = await buildLeaf(10, new Date(now - (2 * hourMs)), new Date(now - hourMs));
	const valid = await buildLeaf(11, new Date(now - hourMs), new Date(now + hourMs));
	await nodeAndClient.userClient.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, expired, null);
	await nodeAndClient.userClient.modifyCertificate(KeetaNet.lib.Block.AdjustMethod.ADD, valid, null);

	/*
	 * Hand the records to the gate with the expired one first, so the
	 * test fails if the gate stops at the first invalid certificate
	 */
	const client = nodeAndClient.userClient.client;
	const records = await client.getAllCertificates(account);
	expect(records).toHaveLength(2);
	const ordered = [...records].sort(function(a, b) {
		return(a.certificate.notAfter.valueOf() - b.certificate.notAfter.valueOf());
	});
	expect(ordered[0]?.certificate.checkValid()).toBe(false);
	expect(ordered[1]?.certificate.checkValid()).toBe(true);

	const getAllCertificates = vi.spyOn(client, 'getAllCertificates').mockResolvedValueOnce(ordered);
	try {
		expect(await verifyAccountCertificateChain({ account, client, trustedIssuers: [root] })).toBe('trusted');
		expect(getAllCertificates).toHaveBeenCalledTimes(1);
	} finally {
		getAllCertificates.mockRestore();
	}
});
