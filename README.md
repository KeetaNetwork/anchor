# @keetanetwork/anchor

[![npm version](https://img.shields.io/npm/v/@keetanetwork/anchor.svg)](https://www.npmjs.com/package/@keetanetwork/anchor)

The Keeta Network Anchor SDK for TypeScript: clients for using Anchor
services (FX, asset movement, KYC, usernames, notifications) and the
server toolkit for building and running your own Anchor.

Anchors connect Keeta Network to the outside world. They bridge the ledger
to bank rails, stablecoins, other blockchains, FX liquidity and identity
providers through one standard interface, so an application integrates once
and can reach every compatible provider. Read the
[Anchors overview](https://docs.keeta.com/anchors/overview) for the concepts.

## Features

- **Service discovery** through the Anchor Resolver: find every provider that
  supports a token, currency or rail, and compare them.
- **Typed clients** for each Anchor service:
  - `FX.Client`: currency and token conversion, quotes and estimates
  - `AssetMovement.Client`: deposits, withdrawals and cross-chain transfers
  - `KYC.Client`: identity verification and certificates
  - `Username.Client`: username lookup and registration
  - `Notification.Client`: notification channel registration
- **Signed requests** using your Keeta account, with signature checks on
  provider responses.
- **Anchor chaining**: plan multi-step conversions across several Anchors
  (for example CAD to USD to EUR).
- **Server SDK** for providers: HTTP server, request validation, metadata
  publishing for the resolver, and a queue for asynchronous work.
- Re-exports [`@keetanetwork/keetanet-client`](https://www.npmjs.com/package/@keetanetwork/keetanet-client)
  as `KeetaNet`, so one import covers accounts, the ledger and Anchors.

## Installation

```bash
npm install @keetanetwork/anchor
```

Requires Node.js 24. TypeScript types are included.

## Quick start: convert tokens with an FX Anchor

```ts
import * as KeetaAnchor from '@keetanetwork/anchor';

const { Account } = KeetaAnchor.KeetaNet.lib;

// Connect to the Keeta test network with your account
const account = Account.fromSeed(process.env.KEETA_SEED!, 0);
await using userClient = KeetaAnchor.KeetaNet.UserClient.fromNetwork('test', account);

// The FX client finds FX Anchors through the network's resolver
const fxClient = new KeetaAnchor.FX.Client(userClient);

// Ask every matching provider for a quote to convert KTA to USD.
// `amount` is in the smallest unit of the `affinity` side (here, KTA).
const quotes = await fxClient.getQuotes({
	from: userClient.baseToken.publicKeyString.get(),
	to: 'USD',
	amount: 1_000_000n,
	affinity: 'from'
});

// Accept the first quote and perform the exchange on the ledger
await quotes?.[0]?.createExchange();
```

The full, runnable version is in
[keetanet-examples](https://github.com/KeetaNetwork/keetanet-examples/blob/main/src/anchor/fx-client.ts).

## Building an Anchor

Each service has a server implementation that handles routing, request
validation, signatures and resolver metadata, so you only write the business
logic:

```ts
import { KeetaNetFXAnchorHTTPServer } from '@keetanetwork/anchor/services/fx/server.js';
```

Servers are available under `@keetanetwork/anchor/services/<service>/server.js`
for `fx`, `asset-movement`, `kyc`, `username`, `notification` and `storage`.
See [Anchor Server](https://docs.keeta.com/anchors/overview/anchor-server) and the
[FX server example](https://github.com/KeetaNetwork/keetanet-examples/blob/main/src/anchor/fx-server.ts).
[`@keetanetwork/demo-fx-anchor`](https://github.com/KeetaNetwork/demo-fx-anchor)
is a complete, deployable FX Anchor built on this package.

### Serverless runtimes (Cloudflare Workers, Deno, Bun)

`start()` listens on a port with the Node.js `http` module. A server can also serve requests with `fetch(request)`, which takes a Fetch API `Request` and returns a `Response` with no socket. Use it as the request handler of Cloudflare Workers, Deno or Bun. On Cloudflare Workers, the `nodejs_compat` flag is not necessary.

This example is a Cloudflare Worker. It reads the seed from the Worker environment (`env`). Deno and Bun do not give `env` to the handler, so read the seed from `Deno.env` or `process.env` there.

```ts
import * as KeetaNet from '@keetanetwork/keetanet-client';
import { KeetaNetFXAnchorHTTPServer } from '@keetanetwork/anchor/services/fx/server.js';

let server: KeetaNetFXAnchorHTTPServer | undefined;

export default {
	async fetch(request: Request, env: { ANCHOR_SEED: string; }): Promise<Response> {
		if (server === undefined) {
			const account = KeetaNet.lib.Account.fromSeed(env.ANCHOR_SEED, 0);
			const client = KeetaNet.UserClient.fromNetwork('main', account);

			/* Wait in this request until the client has its list of representatives */
			await client.client.getVersion().catch(function() {
				/* The update has ended; a later call can try the network again */
			});

			server = new KeetaNetFXAnchorHTTPServer({
				url: 'https://fx.example.com',
				accounts: new KeetaNet.lib.Account.Set([account]),
				signer: account,
				quoteSigner: account,
				client,
				fx: { /* currency pairs and getConversionRateAndFee() */ }
			});
		}

		return(await server.fetch(request));
	}
};
```

- Set the `url` option to the public URL of the server. The server verifies signed requests against this URL, not against the `Host` header. Without it, `fetch()` rejects.
- Create the server in the request handler. Cloudflare Workers does not allow I/O, timers or random values at the global scope.
- On Cloudflare Workers, a pending promise that one request creates never settles in a later request. A new KeetaNet client starts to get its list of representatives, and later calls wait for that promise. Thus wait for `client.client.getVersion()` in the request that creates the client, before other requests use it. If you do not, and the first request ends first, every later network call of the client waits forever.
- The default queue storage and the default `MemoryReplayGuard` keep their state in memory. A serverless platform runs many instances behind one URL and stops them at any time. Give the server a shared `replayGuard` and shared queue storage. Without them, a client can replay a signed request on another instance, and the server can lose the status of an exchange.
- If you give queue storage to the FX server, also set `autoRun: true` in `storage`, or run a queue processor. If you do neither, exchanges stay `pending`. With `autoRun`, the server processes the queue in the `createExchange` request, for at most 15 seconds.
- The Cloudflare Workers Free plan allows 10 ms of CPU time for each request. Signature operations can use more.

#### Shared state on Cloudflare Workers

`KeetaAnchorStorageDurableObject` is a Durable Object that keeps queue entries and replay guard claims in its SQLite storage. All Worker instances send their operations to the same object, and the object does each operation in one transaction. Use it with these classes:

- `KeetaAnchorQueueStorageDriverDurableObject` is the queue storage. It claims the next entry atomically, so two instances do not process the same entry.
- `DurableObjectReplayGuard` is the replay guard. It accepts a key one time until the claim expires, and it deletes expired claims.

Export the Durable Object class from the Worker, and give the binding to both classes:

```ts
import * as KeetaNet from '@keetanetwork/keetanet-client';
import { KeetaNetFXAnchorHTTPServer } from '@keetanetwork/anchor/services/fx/server.js';
import type { DurableObjectNamespaceLike } from '@keetanetwork/anchor/lib/cloudflare/durable-object.js';
import KeetaAnchorQueueStorageDriverDurableObject from '@keetanetwork/anchor/lib/queue/drivers/queue_durable_object.js';
import { DurableObjectReplayGuard } from '@keetanetwork/anchor/lib/http-server/replay-guard-durable-object.js';

export { KeetaAnchorStorageDurableObject } from '@keetanetwork/anchor/lib/cloudflare/durable-object.js';

let server: KeetaNetFXAnchorHTTPServer | undefined;

export default {
	async fetch(request: Request, env: { ANCHOR_SEED: string; ANCHOR_STORAGE: DurableObjectNamespaceLike; }): Promise<Response> {
		if (server === undefined) {
			const account = KeetaNet.lib.Account.fromSeed(env.ANCHOR_SEED, 0);
			const client = KeetaNet.UserClient.fromNetwork('main', account);

			/* Wait in this request until the client has its list of representatives */
			await client.client.getVersion().catch(function() {
				/* The update has ended; a later call can try the network again */
			});

			server = new KeetaNetFXAnchorHTTPServer({
				url: 'https://fx.example.com',
				accounts: new KeetaNet.lib.Account.Set([account]),
				signer: account,
				quoteSigner: account,
				client,
				replayGuard: new DurableObjectReplayGuard({ namespace: env.ANCHOR_STORAGE }),
				storage: {
					queue: new KeetaAnchorQueueStorageDriverDurableObject({ namespace: env.ANCHOR_STORAGE }),
					autoRun: true
				},
				fx: { /* currency pairs and getConversionRateAndFee() */ }
			});
		}

		return(await server.fetch(request));
	}
};
```

Declare the binding and the class in the Wrangler configuration. The Durable Object needs the SQLite storage backend, so put the class in `new_sqlite_classes`:

```jsonc
{
	"durable_objects": {
		"bindings": [{ "name": "ANCHOR_STORAGE", "class_name": "KeetaAnchorStorageDurableObject" }]
	},
	"migrations": [{ "tag": "v1", "new_sqlite_classes": ["KeetaAnchorStorageDurableObject"] }]
}
```

- By default, both classes use the object with the name `keeta-anchor-storage`. To keep the state of two Anchors apart, give each Anchor a different `objectName`.
- Each queue `path` (and each partition) has its own entries in the same object.
- One Durable Object does its operations one after the other, in one location. Requests from far regions get more latency. If one object is a bottleneck, give each service its own `objectName`.
- A row in the SQLite storage of a Durable Object is at most 2 MB. A queue request or output that is larger fails.

## Documentation

- [Keeta Network developer docs](https://docs.keeta.com/introduction/start-developing)
- [Anchors overview](https://docs.keeta.com/anchors/overview) and
  [Anchor types](https://docs.keeta.com/anchors/anchor-types)
- [Anchor Client](https://docs.keeta.com/anchors/overview/anchor-client)
- Guides: [fiat conversions with Anchor chaining](https://docs.keeta.com/guides/fiat-conversions-with-anchor-chaining),
  [fiat deposit from a bank](https://docs.keeta.com/guides/fiat-deposit-from-bank),
  [adding a KYC certificate](https://docs.keeta.com/guides/add-kyc-certificate)

## Related packages

- [`@keetanetwork/keetanet-client`](https://www.npmjs.com/package/@keetanetwork/keetanet-client): the KeetaNet SDK for accounts, blocks and the ledger
- [`@keetanetwork/currency-info`](https://www.npmjs.com/package/@keetanetwork/currency-info): ISO 4217 currency data and flags
- [`@keetanetwork/demo-fx-anchor`](https://www.npmjs.com/package/@keetanetwork/demo-fx-anchor): an example FX Anchor service

## Development

```bash
make            # build into dist/
make test       # run the test suite
make do-lint    # lint
```

Internal documentation for the Keeta team is in
[Notion](https://www.notion.so/keeta/Anchor-Project-7fbb6ec93cb24c1cb52526857402197d).

## License

Released under the Keeta Token Network Community License. See [LICENSE](https://github.com/KeetaNetwork/anchor/blob/main/LICENSE).
