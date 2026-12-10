import * as KeetaNet from '@keetanetwork/keetanet-client';
import { EncryptedContainer } from '../encrypted-container.js';
import { KeetaNetFXAnchorHTTPServer } from '../../services/fx/server.js';
import type { DurableObjectNamespaceLike } from '../cloudflare/durable-object.js';
import KeetaAnchorQueueStorageDriverDurableObject from '../queue/drivers/queue_durable_object.js';
import { DurableObjectReplayGuard } from './replay-guard-durable-object.js';
import { ConvertStringToRequestID } from '../queue/internal.js';
import { Errors } from '../queue/common.js';

export { KeetaAnchorStorageDurableObject } from '../cloudflare/durable-object.js';

type Env = { SEED: string; ANCHOR_STORAGE: DurableObjectNamespaceLike; };

function testAccounts(seed: string) {
	const { Account } = KeetaNet.lib;

	return({
		server: Account.fromSeed(seed, 0),
		from: Account.fromSeed(seed, 1, Account.AccountKeyAlgorithm.TOKEN),
		to: Account.fromSeed(seed, 2, Account.AccountKeyAlgorithm.TOKEN),
		user: Account.fromSeed(seed, 3)
	});
}

let server: KeetaNetFXAnchorHTTPServer | undefined;

function getServer(env: Env): KeetaNetFXAnchorHTTPServer {
	if (server !== undefined) {
		return(server);
	}

	const accounts = testAccounts(env.SEED);
	server = new KeetaNetFXAnchorHTTPServer({
		url: 'https://fx.anchor.example',
		replayGuard: new DurableObjectReplayGuard({ namespace: env.ANCHOR_STORAGE }),
		storage: { queue: new KeetaAnchorQueueStorageDriverDurableObject({ namespace: env.ANCHOR_STORAGE }), autoRun: true },
		accounts: new KeetaNet.lib.Account.Set([accounts.server]),
		signer: accounts.server,
		quoteSigner: accounts.server,
		client: KeetaNet.UserClient.fromNetwork('test', accounts.server),
		fx: {
			from: [{ currencyCodes: [accounts.from.publicKeyString.get()], to: [accounts.to.publicKeyString.get()] }],
			getConversionRateAndFee: async function() {
				return({ account: accounts.server, convertedAmount: 1000n, cost: { amount: 5n, token: accounts.from }});
			}
		}
	});

	return(server);
}

async function clientChecks(seed: string): Promise<Response> {
	const { user } = testAccounts(seed);
	const data = new TextEncoder().encode('signed in workerd');
	const signature = await user.sign(data.buffer);

	const container = EncryptedContainer.fromPlaintext('sealed in workerd', [user]);
	const opened = EncryptedContainer.fromEncryptedBuffer(await container.getEncodedBuffer(), [user]);

	return(Response.json({
		account: user.publicKeyString.get(),
		verified: user.verify(data.buffer, signature),
		plaintext: new TextDecoder().decode(await opened.getPlaintext())
	}));
}

async function storageChecks(env: Env): Promise<Response> {
	const queue = new KeetaAnchorQueueStorageDriverDurableObject({ namespace: env.ANCHOR_STORAGE, path: ['checks'] });
	const missingError = await queue.setStatus(ConvertStringToRequestID('missing'), 'completed').then(function() {
		return(null);
	}, function(error: unknown) {
		return(String(error));
	});
	const id = await queue.add({ step: 'first' }, { idempotentKeys: new Set([ConvertStringToRequestID('once')]) });
	let duplicateRefused = false;
	try {
		await queue.add({ step: 'second' }, { idempotentKeys: new Set([ConvertStringToRequestID('once')]) });
	} catch (error) {
		duplicateRefused = Errors.IdempotentExistsError.isInstance(error);
	}

	/* Worker IDs are branded numbers */
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const claimed = await queue.claimNext?.('pending', 7 as Parameters<NonNullable<typeof queue.claimNext>>[1]);
	await queue.setStatus(id, 'completed', { oldStatus: 'processing', output: { done: true }});
	const entry = await queue.get(id);

	const guard = new DurableObjectReplayGuard({ namespace: env.ANCHOR_STORAGE });
	const expiresAt = new Date(Date.now() + 60_000);

	return(Response.json({
		missingError,
		claimedRequest: claimed?.request,
		duplicateRefused,
		status: entry?.status,
		worker: entry?.worker,
		output: entry?.output,
		replay: [await guard.claim('nonce', expiresAt), await guard.claim('nonce', expiresAt)]
	}));
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (new URL(request.url).pathname === '/client-checks') {
			return(await clientChecks(env.SEED));
		}

		if (new URL(request.url).pathname === '/storage-checks') {
			return(await storageChecks(env));
		}

		return(await getServer(env).fetch(request));
	}
};
