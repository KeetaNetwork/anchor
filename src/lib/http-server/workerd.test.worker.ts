import * as KeetaNet from '@keetanetwork/keetanet-client';
import { EncryptedContainer } from '../encrypted-container.js';
import { KeetaNetFXAnchorHTTPServer } from '../../services/fx/server.js';

type Env = { SEED: string; };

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

function getServer(seed: string): KeetaNetFXAnchorHTTPServer {
	if (server !== undefined) {
		return(server);
	}

	const accounts = testAccounts(seed);
	server = new KeetaNetFXAnchorHTTPServer({
		url: 'https://fx.anchor.example',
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

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (new URL(request.url).pathname === '/client-checks') {
			return(await clientChecks(env.SEED));
		}

		return(await getServer(env.SEED).fetch(request));
	}
};
