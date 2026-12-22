import { expect, vi } from 'vitest';
import { Errors, stateId } from './common.js';
import { Buffer } from '../../lib/utils/buffer.js';
import { KeetaNet } from '../../client/index.js';
import type { KeyPairAccount } from './test-utils.js';
import type { BlockJSONOperations } from '@keetanetwork/keetanet-client/lib/block/operations.js';
import { contractTest, escrow, instruction, newAccount, probe, program, setup } from './test-utils.js';

contractTest('the sequencer orders calls, and representatives run them and publish their outcome', async () => {
	await using world = await setup();
	const alice = newAccount();
	const { contracts, provider } = await world.as(alice);
	expect(provider.sequencer).toBe(world.sequencer.publicKeyString.get());

	// Deploying goes straight to the network, naming the sequencer.
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider, admin: alice });
	expect(await contracts.getContract(contract)).toMatchObject({ sequencer: provider.sequencer, admin: alice.publicKeyString.get(), creator: alice.publicKeyString.get() });

	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));
	const first = await provider.call({ instruction: counter });
	expect(first.writes).toEqual([{ owner: contract, id: stateId('counter').toString('hex'), version: 1n }]);
	expect(first.gasUsed).toBeGreaterThan(0n);
	// Alice's block became final first, on her own chain; then the sequencer ran it with its ordering on the
	// contract's chain, a staple of its own.
	expect(await world.client.client.getBlock(first.block)).not.toBeNull();
	expect(first.blocks).toHaveLength(1);
	expect((await world.client.client.getHeadBlock(contract))?.hash.toString().toLowerCase()).toBe(first.blocks[0]);

	// A simulation runs the call against the published state, and keeps nothing.
	const estimate = await contracts.simulate({ instruction: counter });
	expect(estimate.writes).toEqual([{ owner: contract, id: stateId('counter').toString('hex'), version: 2n }]);
	expect((await contracts.getState(contract, stateId('counter'))).version).toBe(1n);

	await provider.call({ instruction: counter });
	const state = await contracts.getState(contract, stateId('counter'));
	expect(state.version).toBe(2n);
	expect(state.data?.readBigUInt64LE()).toBe(2n);
	expect(await contracts.listState(contract)).toEqual([{ id: stateId('counter').toString('hex'), version: 2n, data: state.data }]);
}, 120_000);

contractTest('when the network charges for votes, a deploy pays them, and the deployer\'s next block follows its fee block', async () => {
	await using world = await setup();
	const alice = newAccount();
	await world.give(alice, 1_000n);
	await world.give(world.sequencer, 1_000n);
	world.fees.enable();
	const { contracts, provider } = await world.as(alice);

	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });
	// The deploy's staple ended with alice's fee block; her call block must follow it, not the deploy.
	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));
	await provider.call({ instruction: counter });
	expect((await contracts.getState(contract, stateId('counter'))).version).toBe(1n);
}, 120_000);

contractTest('concurrent callers share one staple, in the order they arrived', async () => {
	await using world = await setup({ batchWindowMs: 200 });
	const [alice, bob, carol] = [newAccount(), newAccount(), newAccount()];
	const { contracts } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: world.sequencer });
	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));

	const providers = await Promise.all([alice, bob, carol].map(async (account) => (await world.as(account)).provider));
	const results = await Promise.all(providers.map(async (provider) => await provider.call({ instruction: counter })));

	const [staple] = results.map((result) => result.blocks);
	for (const result of results) {
		expect(result.blocks).toEqual(staple);
	}
	// One ordering, running the three callers' calls.
	expect(staple).toHaveLength(1);
	expect(results.map((result) => result.writes[0]?.version).sort()).toEqual([1n, 2n, 3n]);
	expect((await contracts.getState(contract, stateId('counter'))).data?.readBigUInt64LE()).toBe(3n);
}, 120_000);

contractTest('when the network charges for votes, concurrent callers\' blocks are made final one at a time, each with its own fee block on the sequencer\'s chain', async () => {
	await using world = await setup({ batchWindowMs: 200 });
	const [alice, bob, carol] = [newAccount(), newAccount(), newAccount()];
	for (const account of [alice, bob, carol, world.sequencer]) {
		await world.give(account, 1_000n);
	}
	const { contracts } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: world.sequencer });
	world.fees.enable();
	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));

	const providers = await Promise.all([alice, bob, carol].map(async (account) => (await world.as(account)).provider));
	const results = await Promise.allSettled(providers.map(async (provider) => await provider.call({ instruction: counter })));

	expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
	expect((await contracts.getState(contract, stateId('counter'))).data?.readBigUInt64LE()).toBe(3n);
}, 120_000);

contractTest('a staple runs the calls of one contract, so the sequencer batches callers of different contracts apart', async () => {
	await using world = await setup({ batchWindowMs: 200 });
	const [alice, bob, carol] = [newAccount(), newAccount(), newAccount()];
	const { contracts } = await world.as(alice);
	const { contract: first } = await contracts.deploy({ code: program('keeta_probe'), sequencer: world.sequencer });
	const { contract: second } = await contracts.deploy({ code: program('keeta_probe'), sequencer: world.sequencer });

	// Arriving together, calls to two contracts land in two staples.
	const { provider: bobProvider } = await world.as(bob);
	const { provider: carolProvider } = await world.as(carol);
	const [toFirst, toSecond] = await Promise.all([
		bobProvider.call({ instruction: instruction(first, [{ name: 'counter', writable: true }], probe.increment(0)) }),
		carolProvider.call({ instruction: instruction(second, [{ name: 'counter', writable: true }], probe.increment(0)) })
	]);
	expect(toFirst.blocks).not.toEqual(toSecond.blocks);
	expect(toFirst.blocks).toHaveLength(1);
	expect(toSecond.blocks).toHaveLength(1);

	// A submission calling two contracts, or carrying a block that calls none, is refused before anything is voted on.
	const dave = newAccount();
	const call = (contract: string): BlockJSONOperations => ({ type: KeetaNet.lib.Block.OperationType.CONTRACT_CALL, contract: KeetaNet.lib.Account.fromPublicKeyString(contract), accounts: [], data: probe.increment(0), gasLimit: 1_400_000n, validUntil: new Date(Date.now() + 600_000) });
	const signed = async (operations: BlockJSONOperations[], previous: string | InstanceType<typeof KeetaNet.lib.Block.Hash> = KeetaNet.lib.Block.NO_PREVIOUS) => await new KeetaNet.lib.Block.Builder({ account: dave, signer: dave, previous, network: world.client.network, operations }).seal();
	const both = await bobProvider.submit([await signed([call(first), call(second)])]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(both) && both.kind === 'invalidBlock' && both.message.includes('call one contract')).toBe(true);
	const setRep = await signed([{ type: KeetaNet.lib.Block.OperationType.SET_REP, to: dave }]);
	const beside = await bobProvider.submit([setRep, await signed([call(first)], setRep.hash)]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(beside) && beside.kind === 'invalidBlock' && beside.message.includes('calls no contract')).toBe(true);
}, 120_000);

contractTest('a call its contract refuses lands as a failed call, without holding up the calls batched with it', async () => {
	await using world = await setup({ batchWindowMs: 200 });
	const [alice, bob] = [newAccount(), newAccount()];
	const { contracts, provider: aliceProvider } = await world.as(alice);
	const { provider: bobProvider } = await world.as(bob);
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: world.sequencer });

	const [good, bad] = await Promise.allSettled([
		aliceProvider.call({ instruction: instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0)) }),
		bobProvider.call({ instruction: instruction(contract, [], probe.fail('no thanks')) })
	]);
	expect(good.status).toBe('fulfilled');
	expect(bad.status).toBe('rejected');
	if (bad.status === 'rejected') {
		expect(Errors.CallFailed.isInstance(bad.reason) && bad.reason.kind === 'reverted').toBe(true);
		expect(String(bad.reason)).toMatch(/no thanks/u);
	}

	// Bob's failed call landed, and moved his chain on; his next call follows it.
	const next = await bobProvider.call({ instruction: instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0)) });
	expect(next.writes[0]?.version).toBe(2n);

	// A call that has run is refused at once, not voted on again.
	const replayed = await bobProvider.submit([new KeetaNet.lib.Block(Buffer.from((await world.client.client.getBlock(next.block))?.toBytes() ?? new ArrayBuffer(0)))]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(replayed) && replayed.kind === 'invalidBlock' && replayed.message.includes('has run already')).toBe(true);
}, 120_000);

contractTest('calls carry their funds, and contracts pay out on their own authority, delivered by the sequencer', async () => {
	await using world = await setup();
	const [alice, bob, carol] = [newAccount(), newAccount(), newAccount()];
	await world.give(alice, 1_000n);
	const { contracts, provider } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_escrow'), sequencer: provider });

	// Alice opens an escrow for bob with 400, which carol arbitrates.
	const baseToken = world.client.baseToken;
	const open = instruction(contract, [{ name: 'escrow', writable: true }], escrow.open(carol, bob, BigInt(Date.now() + 3_600_000)));
	await provider.call({ instruction: open, funds: [{ token: baseToken, amount: 400n }] });
	expect(await world.balance(contract)).toBe(400n);
	expect(await world.balance(alice)).toBe(600n);

	// Only the arbiter can release it. The contract pays bob into his holding account, and the sequencer delivers it.
	const approve = instruction(contract, [{ name: 'escrow', writable: true }], escrow.approve('thanks'));
	await expect((await world.as(bob)).provider.call({ instruction: approve })).rejects.toThrow(/only the arbiter/u);
	await (await world.as(carol)).provider.call({ instruction: approve });
	expect(await world.balance(contract)).toBe(0n);
	expect(await world.balance(KeetaNet.lib.Contract.holdingAddress(KeetaNet.lib.Account.fromPublicKeyString(contract), bob, baseToken))).toBe(0n);
	expect(await world.balance(bob)).toBe(400n);
}, 120_000);

contractTest('a call\'s funds wait in its escrow until the staple that runs it takes them, and come back to the caller if it never runs', async () => {
	await using world = await setup();
	const alice = newAccount();
	await world.give(alice, 1_000n);
	const { contracts, provider } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_escrow'), sequencer: provider });
	const baseToken = world.client.baseToken;
	const open = instruction(contract, [{ name: 'escrow', writable: true }], escrow.open(newAccount(), newAccount(), BigInt(Date.now() + 3_600_000)));

	// A call with too little time left is refused before anything is voted on: representatives give no vote on running
	// it once it has expired by their clocks, which may be the network's tolerance for block dates ahead, and the
	// sequencer allows itself a minute on top to run it.
	const least = KeetaNet.lib.Block.DATE_TOLERANCE_MS + 60_000;
	const hurried = await contracts.callBlock({ instruction: open, funds: [{ token: baseToken, amount: 100n }], validUntil: new Date(Date.now() + least - 10_000) });
	const refused = await provider.submit([hurried]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(refused) && refused.kind === 'invalidBlock' && refused.message.includes(`at least ${least / 1000} seconds`)).toBe(true);

	// Alice publishes a call herself and never gives it to the sequencer: its 100 wait in its escrow account.
	const validUntil = new Date(Date.now() + 2_000);
	const neverRun = await contracts.callBlock({ instruction: open, funds: [{ token: baseToken, amount: 100n }], validUntil });
	await world.client.client.transmit([neverRun]);
	contracts.published(neverRun);
	const escrowAccount = KeetaNet.lib.Contract.escrowAddress(alice, neverRun.previous, 1);
	expect(await world.balance(escrowAccount)).toBe(100n);
	expect(await world.balance(alice)).toBe(900n);

	// Not until a little after it expires (so a refund never competes with a run the sequencer is still getting votes
	// for); then she takes them back herself, with no sequencer.
	await expect(contracts.refund(neverRun, 1)).rejects.toThrow();
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(validUntil.valueOf() + KeetaNet.lib.Contract.refundDelayMs - 60_000);
		await expect(contracts.refund(neverRun, 1)).rejects.toThrow();
		vi.setSystemTime(validUntil.valueOf() + KeetaNet.lib.Contract.refundDelayMs + 60_000);
		await contracts.refund(neverRun, 1);
	} finally {
		vi.useRealTimers();
	}
	expect(await world.balance(escrowAccount)).toBe(0n);
	expect(await world.balance(alice)).toBe(1_000n);

	// A call the sequencer runs takes its funds in the same staple, so the contract holds them at once.
	const ran = await provider.call({ instruction: open, funds: [{ token: baseToken, amount: 100n }] });
	expect(ran.blocks).toHaveLength(2);
	expect(await world.balance(contract)).toBe(100n);
	expect(await world.balance(alice)).toBe(900n);
}, 120_000);

contractTest('when the network charges for votes, a refund pays them, and the caller\'s next block follows its fee block', async () => {
	await using world = await setup();
	const alice = newAccount();
	await world.give(alice, 1_000n);
	await world.give(world.sequencer, 1_000n);
	const { contracts, provider } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_escrow'), sequencer: provider });
	const baseToken = world.client.baseToken;
	const open = instruction(contract, [{ name: 'escrow', writable: true }], escrow.open(newAccount(), newAccount(), BigInt(Date.now() + 3_600_000)));
	const validUntil = new Date(Date.now() + 2_000);
	const neverRun = await contracts.callBlock({ instruction: open, funds: [{ token: baseToken, amount: 100n }], validUntil });
	await world.client.client.transmit([neverRun]);
	contracts.published(neverRun);
	const escrowAccount = KeetaNet.lib.Contract.escrowAddress(alice, neverRun.previous, 1);

	world.fees.enable();
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(validUntil.valueOf() + KeetaNet.lib.Contract.refundDelayMs + 60_000);
		await contracts.refund(neverRun, 1);
	} finally {
		vi.useRealTimers();
	}
	expect(await world.balance(escrowAccount)).toBe(0n);
	const refunded = await world.balance(alice);
	expect(refunded > 900n && refunded < 1_000n).toBe(true);

	const counter = await provider.call({ instruction: open, funds: [{ token: baseToken, amount: 100n }] });
	expect(counter.blocks.length).toBeGreaterThan(0);
}, 120_000);

contractTest('contracts call each other atomically when they share a sequencer', async () => {
	await using world = await setup();
	const alice = newAccount();
	const { contracts, provider } = await world.as(alice);
	const { contract: outer } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });
	const { contract: inner } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });

	// The outer probe increments the inner probe's counter, and reports it.
	const call = instruction(outer, [{ name: 'counter', writable: true, owner: inner }], probe.invoke(inner, [[0, true]], probe.increment(0), 0));
	const result = await provider.call({ instruction: call });
	expect(result.writes).toEqual([{ owner: inner, id: stateId('counter').toString('hex'), version: 1n }]);
	// Both contract chains are in the staple: the inner one with an empty ordering.
	expect(result.blocks).toHaveLength(2);
	expect((await contracts.getState(inner, stateId('counter'))).data?.readBigUInt64LE()).toBe(1n);
}, 120_000);

contractTest('the sequencer refuses calls to contracts it does not order', async () => {
	await using world = await setup();
	const alice = newAccount();
	const { contracts, provider } = await world.as(alice);
	const elsewhere: KeyPairAccount = newAccount();
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: elsewhere });

	await expect(provider.call({ instruction: instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0)) })).rejects.toSatisfy((error: unknown) => Errors.CallFailed.isInstance(error) && error.kind === 'notSequenced');
	await expect(provider.call({ instruction: instruction(alice.publicKeyString.get(), [], Buffer.alloc(0)) })).rejects.toThrow();
}, 120_000);

contractTest('every call pays the sequencer\'s fee, so none is free', async () => {
	await using world = await setup({ fee: { perCall: 1_000n, perGas: 1n }});
	const alice = newAccount();
	await world.give(alice, 10_000_000n);
	const { contracts, provider } = await world.as(alice);
	expect(provider.fee).toEqual({ token: world.client.baseToken.publicKeyString.get(), perCall: 1_000n, perGas: 1n, final: { perCall: 1_000n, perGas: 0n }});
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });
	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));

	// The provider adds the fee to the caller's block: 1000 for the call, 1 per unit of its gas limit.
	const sequencerBefore = await world.balance(world.sequencer);
	const aliceBefore = await world.balance(alice);
	await provider.call({ instruction: counter, gasLimit: 50_000n });
	expect(await world.balance(world.sequencer) - sequencerBefore).toBe(51_000n);
	expect(aliceBefore - await world.balance(alice)).toBe(51_000n);

	// A call its contract refuses still pays: the fee lands with the call's block, and the call runs, failed,
	// changing nothing.
	const failingBefore = await world.balance(world.sequencer);
	await expect(provider.call({ instruction: instruction(contract, [], probe.fail('nope')), gasLimit: 50_000n })).rejects.toSatisfy((error: unknown) => Errors.CallFailed.isInstance(error) && error.kind === 'reverted');
	expect(await world.balance(world.sequencer) - failingBefore).toBe(51_000n);

	// A block that does not pay, or pays too little, is refused before it is voted on.
	for (const fee of [undefined, { sequencer: provider.sequencer, token: world.client.baseToken, amount: 50_999n }]) {
		const block = await contracts.callBlock({ instruction: counter, gasLimit: 50_000n, ...(fee !== undefined ? { fee } : {}) });
		const refused = await provider.submit([block]).catch((error: unknown) => error);
		expect(Errors.CallFailed.isInstance(refused) && refused.kind === 'fee').toBe(true);
	}
	expect((await contracts.getState(contract, stateId('counter'))).version).toBe(1n);
}, 120_000);

contractTest('the sequencer never dates an ordering before the one it follows, so a contract\'s time never goes backwards', async () => {
	await using world = await setup();
	const alice = newAccount();
	const { contracts, provider } = await world.as(alice);
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });

	// An ordering of another caller's call dated a minute ahead, as a sequencer whose clock ran fast would sign. (A
	// staple of an empty ordering alone is refused: an ordering pins a chain only for calls in its staple.) The
	// call is final first.
	const ahead = new Date(Date.now() + 60_000);
	const account = KeetaNet.lib.Account.fromPublicKeyString(contract);
	const earlier = newAccount();
	const callerBlock = await new KeetaNet.lib.Block.Builder({
		account: earlier,
		signer: earlier,
		previous: KeetaNet.lib.Block.NO_PREVIOUS,
		network: world.client.network,
		operations: [{ type: KeetaNet.lib.Block.OperationType.CONTRACT_CALL, contract: account, accounts: [{ owner: account, id: stateId('counter'), writable: true }], data: probe.increment(0), gasLimit: 1_400_000n, validUntil: new Date(Date.now() + 600_000) }]
	}).seal();
	await world.client.client.transmit([callerBlock]);
	await world.client.client.transmit([await new KeetaNet.lib.Block.Builder({
		account,
		signer: world.sequencer,
		previous: (await world.client.client.getHeadBlock(account))?.hash ?? KeetaNet.lib.Block.NO_PREVIOUS,
		network: world.client.network,
		date: ahead,
		operations: [{ type: KeetaNet.lib.Block.OperationType.CONTRACT_ORDER, calls: [{ block: callerBlock.hash, operationIndex: 0 }], revision: 0n }]
	}).seal()]);

	// The next ordering is dated no earlier, though this clock is behind it.
	const result = await provider.call({ instruction: instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0)) });
	const ordering = await world.client.client.getBlock(new KeetaNet.lib.Block.Hash(result.blocks[0] ?? ''));
	expect(ordering?.date.valueOf()).toBeGreaterThanOrEqual(ahead.valueOf());
}, 120_000);

contractTest('a caller can publish its call itself, paying the vote fees, and the sequencer runs it once final, for a lower fee', async () => {
	await using world = await setup({ fee: { perCall: 1_000n, perGas: 1n, final: { perCall: 500n, perGas: 0n }}});
	const alice = newAccount();
	await world.give(alice, 10_000_000n);
	await world.give(world.sequencer, 1_000n);
	const { contracts, provider } = await world.as(alice);
	expect(provider.fee?.final).toEqual({ perCall: 500n, perGas: 0n });
	const { contract } = await contracts.deploy({ code: program('keeta_probe'), sequencer: provider });
	const counter = instruction(contract, [{ name: 'counter', writable: true }], probe.increment(0));

	// With vote fees on, alice pays the call's own; the sequencer pays none, since the staple that runs the call is
	// voted on for nothing, and takes only its lower fee.
	world.fees.enable();
	const sequencerBefore = await world.balance(world.sequencer);
	const aliceBefore = await world.balance(alice);
	const ran = await provider.call({ instruction: counter, gasLimit: 50_000n }, { publish: 'caller' });
	expect(ran.writes).toEqual([{ owner: contract, id: stateId('counter').toString('hex'), version: 1n }]);
	expect(await world.balance(world.sequencer) - sequencerBefore).toBe(500n);
	expect(aliceBefore - await world.balance(alice)).toBe(501n);

	// Her next call, published by the sequencer, follows her fee block, and costs the full fee, less the vote fee the
	// sequencer pays.
	const next = await provider.call({ instruction: counter, gasLimit: 50_000n });
	expect(next.writes[0]?.version).toBe(2n);
	expect(await world.balance(world.sequencer) - sequencerBefore).toBe(500n + 51_000n - 1n);
	world.fees.disable();

	// The lower fee is for blocks already final: an unpublished block paying it is refused.
	const cheap = await contracts.callBlock({ instruction: counter, gasLimit: 50_000n, fee: { sequencer: provider.sequencer, token: world.client.baseToken, amount: 500n }});
	const refused = await provider.submit([cheap]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(refused) && refused.kind === 'fee').toBe(true);

	// A final block paying less than that is refused too, and its call has not run.
	const short = await contracts.callBlock({ instruction: counter, gasLimit: 50_000n, fee: { sequencer: provider.sequencer, token: world.client.baseToken, amount: 499n }});
	await contracts.publish(short, 'call');
	const unpaid = await provider.submit([short]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(unpaid) && unpaid.kind === 'fee' && unpaid.message.includes('already final')).toBe(true);
	expect((await contracts.getState(contract, stateId('counter'))).version).toBe(2n);
}, 120_000);

contractTest('anyone can submit a final call, but it runs once', async () => {
	await using world = await setup({ batchWindowMs: 200 });
	const [alice, bob] = [newAccount(), newAccount()];
	await world.give(alice, 1_000n);
	const { contracts } = await world.as(alice);
	const { provider: bobProvider } = await world.as(bob);
	const { contract } = await contracts.deploy({ code: program('keeta_escrow'), sequencer: bobProvider });
	const baseToken = world.client.baseToken;

	// Alice publishes a funded call herself; bob hands it to the sequencer twice at once. One submission runs it,
	// taking its funds from its escrow; the other is refused before anything is voted on.
	const open = instruction(contract, [{ name: 'escrow', writable: true }], escrow.open(newAccount(), newAccount(), BigInt(Date.now() + 3_600_000)));
	const block = await contracts.callBlock({ instruction: open, funds: [{ token: baseToken, amount: 100n }] });
	await contracts.publish(block, 'call');
	const [first, second] = await Promise.allSettled([bobProvider.submit([block]), bobProvider.submit([block])]);
	const outcomes = [first, second].map((settled) => settled.status);
	expect(outcomes.sort()).toEqual(['fulfilled', 'rejected']);
	const rejected = [first, second].find((settled) => settled.status === 'rejected');
	expect(rejected?.status === 'rejected' && Errors.CallFailed.isInstance(rejected.reason) && rejected.reason.kind === 'invalidBlock').toBe(true);
	expect(await world.balance(contract)).toBe(100n);
	expect(await world.balance(KeetaNet.lib.Contract.escrowAddress(alice, block.previous, 1))).toBe(0n);

	// Once it has run, it is refused at once.
	const again = await bobProvider.submit([block]).catch((error: unknown) => error);
	expect(Errors.CallFailed.isInstance(again) && again.kind === 'invalidBlock' && again.message.includes('has run already')).toBe(true);
}, 120_000);
