import { test, expect } from 'vitest';
import * as KeetaNetClient from '@keetanetwork/keetanet-client';
import { extractSignedFields, verifyMetadataSignature } from './anchor-metadata-signing.js';
import type { SignableServiceMetadata } from './anchor-metadata-signing.js';
import { assertSupportURL, resolveSharedAnchorMetadataLegalExtension } from './metadata.types.js';
import type { AnchorMetadataLegalField } from './metadata.types.js';
import type { ToValuizable } from './resolver.js';
import { SignData, objectToSignable } from './utils/signing.js';

const SUPPORT_URL = 'https://support.example.com/help';

function makeAccount() {
	return(KeetaNetClient.lib.Account.fromSeed(KeetaNetClient.lib.Account.generateRandomSeed(), 0));
}

/**
 * Wrap a plain JSON value as the lazy "valuizable" form the resolver hands
 * to {@link resolveSharedAnchorMetadataLegalExtension}: a function that
 * yields its children as further valuizables.
 */
function toValuizable(value: unknown): (expect: string) => Promise<unknown> {
	return(async function(expect: string): Promise<unknown> {
		if (expect === 'object' && typeof value === 'object' && value !== null) {
			const out: { [key: string]: unknown } = {};
			for (const [ key, child ] of Object.entries(value)) {
				out[key] = toValuizable(child);
			}

			return(out);
		}

		if (expect === 'array' && Array.isArray(value)) {
			return(value.map(toValuizable));
		}

		return(value);
	});
}

function legalValuizable(legal: AnchorMetadataLegalField): ToValuizable<AnchorMetadataLegalField> {
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	return(toValuizable(legal) as unknown as ToValuizable<AnchorMetadataLegalField>);
}

/**
 * Produce a metadata signature exactly the way `KeetaAnchorMetadataServer`
 * does: sign the canonical form of the signed-field subset.
 */
async function signMetadata(signer: ReturnType<typeof makeAccount>, metadata: SignableServiceMetadata) {
	const account = signer.publicKeyString.get();
	const signable = objectToSignable(extractSignedFields(account, metadata));

	return(await SignData(signer.assertAccount(), signable));
}

test('supportURL round-trips through metadata signing and is covered by the signature', async function() {
	const signer = makeAccount();

	const metadata: SignableServiceMetadata = {
		operations: { createAccount: 'https://example.com/api/v1/createAccount' },
		legal: {
			anchorDetails: { name: 'Test Anchor' },
			supportURL: SUPPORT_URL
		}
	};

	const signed = await signMetadata(signer, metadata);

	/* The signature verifies over metadata that includes supportURL */
	expect(await verifyMetadataSignature(signer, metadata, signed)).toBe(true);

	/* Tampering with supportURL invalidates the signature -> it is signed */
	const tampered: SignableServiceMetadata = {
		...metadata,
		legal: { ...metadata.legal, supportURL: 'https://evil.example.com/phish' }
	};
	expect(await verifyMetadataSignature(signer, tampered, signed)).toBe(false);

	/* Removing supportURL likewise changes the signed set */
	const removed: SignableServiceMetadata = {
		...metadata,
		legal: { anchorDetails: { name: 'Test Anchor' }}
	};
	expect(await verifyMetadataSignature(signer, removed, signed)).toBe(false);
});

test('assertSupportURL accepts https and rejects unsafe protocols', function() {
	expect(assertSupportURL(SUPPORT_URL)).toBe(SUPPORT_URL);

	expect(function() { return(assertSupportURL('http://support.example.com')); }).toThrow();
	expect(function() { return(assertSupportURL('javascript:alert(1)')); }).toThrow();
	expect(function() { return(assertSupportURL('data:text/html,<script>alert(1)</script>')); }).toThrow();
	expect(function() { return(assertSupportURL('not a url')); }).toThrow();
	expect(function() { return(assertSupportURL('https://user:pass@evil.example.com')); }).toThrow();
});

test('resolveSharedAnchorMetadataLegalExtension surfaces a valid https supportURL and drops an unsafe one', async function() {
	const resolvedHTTPS = await resolveSharedAnchorMetadataLegalExtension(legalValuizable({
		supportURL: SUPPORT_URL
	}), {});
	expect(resolvedHTTPS.legal?.supportURL).toBe(SUPPORT_URL);

	const resolvedHTTP = await resolveSharedAnchorMetadataLegalExtension(legalValuizable({
		supportURL: 'http://support.example.com'
	}), {});
	expect(resolvedHTTP.legal?.supportURL).toBeUndefined();
});
