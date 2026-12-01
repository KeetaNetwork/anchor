# @keetanetwork/anchor

[![npm version](https://img.shields.io/npm/v/@keetanetwork/anchor.svg)](https://www.npmjs.com/package/@keetanetwork/anchor)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=KeetaPay_anchor&metric=coverage&token=628af58f03b821dbb0bb7e8f8104d0f3b832876d)](https://sonarcloud.io/summary/new_code?id=KeetaPay_anchor)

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
