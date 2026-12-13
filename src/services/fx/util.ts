import type { TokenAddress } from "@keetanetwork/keetanet-client/lib/account.js";
import * as KeetaNet from "@keetanetwork/keetanet-client";
import { KeetaAnchorUserError } from "../../lib/error.js";
import type { ConversionInputCanonical, ConversionInputCanonicalJSON, KeetaNetToken } from "./common.js";
import type { ValidateQuoteArguments } from "./server.js";

export function convertQuoteToExpectedSwapWithoutCost(input: {
	quote: Omit<ValidateQuoteArguments, 'account'>,
	request: ConversionInputCanonical | ConversionInputCanonicalJSON,
}): NonNullable<{
		receive: {
			token: KeetaNetToken;
			amount: bigint;
		};
		send: {
			token: KeetaNetToken;
			amount: bigint;
		};
	}> {
	let expectedSendAmount: bigint;
	let expectedReceiveAmount: bigint;

	if (input.request.affinity === 'to') {
		expectedSendAmount = BigInt(input.request.amount);
		expectedReceiveAmount = input.quote.convertedAmount;
	} else {
		expectedSendAmount = input.quote.convertedAmount;
		expectedReceiveAmount = BigInt(input.request.amount);
	}

	return({
		receive: {
			token: KeetaNet.lib.Account.toAccount(input.request.from),
			amount: expectedReceiveAmount
		},
		send: {
			token: KeetaNet.lib.Account.toAccount(input.request.to),
			amount: expectedSendAmount
		}
	})
}

export type RefundValue = { token: TokenAddress; amount: bigint; };

export type ExtractedUserSwapOperations = {
	sends: Map<string, { token: TokenAddress; amount: bigint }>;
	receives: Map<string, { token: TokenAddress; amount: bigint }>;
};

/**
 * Extract and validate all SEND and RECEIVE operations in a user's swap block
 * against the target liquidity account.
 */
export function extractUserSwapOperations(
	block: InstanceType<typeof KeetaNet['lib']['Block']>,
	liquidityAccount: InstanceType<typeof KeetaNet['lib']['Account']>
): ExtractedUserSwapOperations {
	const sends = new Map<string, { token: TokenAddress; amount: bigint }>();
	const receives = new Map<string, { token: TokenAddress; amount: bigint }>();

	for (const operation of block.operations) {
		if (operation.type === KeetaNet.lib.Block.OperationType.SEND) {
			if (!(operation.to.comparePublicKey(liquidityAccount))) {
				throw(new KeetaAnchorUserError('Send operations in exchange block must be made sending to liquidity account'));
			}

			if (operation.amount <= 0n) {
				throw(new KeetaAnchorUserError('Send operations in exchange block must have positive amounts'));
			}

			const tokenPub = operation.token.publicKeyString.get();
			const existing = sends.get(tokenPub);
			sends.set(tokenPub, {
				token: operation.token,
				amount: (existing?.amount ?? 0n) + operation.amount
			});
		} else if (operation.type === KeetaNet.lib.Block.OperationType.RECEIVE) {
			if (!(operation.from.comparePublicKey(liquidityAccount))) {
				throw(new KeetaAnchorUserError('Receive operations in exchange block must be made requesting from liquidity account'));
			}

			if (operation.amount <= 0n) {
				throw(new KeetaAnchorUserError('Receive operations in exchange block must have positive amounts'));
			}

			const tokenPub = operation.token.publicKeyString.get();
			if (receives.has(tokenPub)) {
				throw(new KeetaAnchorUserError(`Multiple receive operations for token ${tokenPub} in exchange block are not allowed`));
			}

			receives.set(tokenPub, {
				token: operation.token,
				amount: operation.amount
			});
		} else {
			throw(new KeetaAnchorUserError(`Invalid operation type in exchange block: ${operation.type}`));
		}
	}

	return({ sends, receives });
}

export function assertExchangeBlockParametersAndComputeRefund(args: {
	block: InstanceType<typeof KeetaNet['lib']['Block']>;
	liquidityAccount: InstanceType<typeof KeetaNet['lib']['Account']>;

	allowedLiquidityAccounts: null | InstanceType<typeof KeetaNet['lib']['Account']['Set']>;

	checks: Parameters<typeof convertQuoteToExpectedSwapWithoutCost>[0];

	isQuoteBasedExchange: boolean;
}): {
		refunds: RefundValue[];
	} {
	if (args.allowedLiquidityAccounts !== null && !(args.allowedLiquidityAccounts.has(args.liquidityAccount))) {
		throw(new KeetaAnchorUserError(`Invalid liquidity account provided ${args.liquidityAccount.publicKeyString.get()}`));
	}

	const { sends, receives } = extractUserSwapOperations(args.block, args.liquidityAccount);

	for (const { token } of sends.values()) {
		const validToken = token.comparePublicKey(args.checks.request.from)
			|| (token.comparePublicKey(args.checks.quote.cost.token) && args.checks.quote.cost.amount > 0n);

		if (!validToken) {
			throw(new KeetaAnchorUserError(`Invalid token sent/received in exchange block: ${token.publicKeyString.get()}`));
		}
	}

	for (const { token } of receives.values()) {
		if (!token.comparePublicKey(args.checks.request.to)) {
			throw(new KeetaAnchorUserError(`Invalid token sent/received in exchange block: ${token.publicKeyString.get()}`));
		}
	}

	const expected = convertQuoteToExpectedSwapWithoutCost(args.checks);

	const userSendsMinimum = {
		[expected.receive.token.publicKeyString.get()]: expected.receive.amount
	};

	const userWillReceiveMaximum = {
		[expected.send.token.publicKeyString.get()]: expected.send.amount
	};

	const costValue = args.checks.quote.cost;
	if (costValue.amount > 0n) {
		const feeTokenPub = costValue.token.publicKeyString.get();

		if (!userSendsMinimum[feeTokenPub]) {
			userSendsMinimum[feeTokenPub] = 0n;
		}

		userSendsMinimum[feeTokenPub] += costValue.amount;
	}

	const refunds: RefundValue[] = [];

	for (const [ tokenPub, amount ] of Object.entries(userSendsMinimum)) {
		const userDidSend = sends.get(tokenPub)?.amount ?? 0n;

		if (userDidSend !== amount && args.isQuoteBasedExchange) {
			throw(new KeetaAnchorUserError(`For quote based exchanges, user must send exactly the expected amount of ${amount} for token ${tokenPub}, user sent ${userDidSend}`));
		}

		if (userDidSend < amount) {
			throw(new KeetaAnchorUserError(`Expected send of ${amount}, only saw ${userDidSend} for token ${tokenPub}`));
		}

		// If the user sent more than the minimum and the excess is in the expected receive token or the cost token, consider it a refund.
		// This allows users to send more than the minimum if they want to receive more than the expected amount,
		// but still ensures that if they do so by mistake they will get a refund of the excess.
		if (userDidSend > amount) {
			let isRefundable = false;

			const excessToken = KeetaNet.lib.Account.toAccount(tokenPub).assertKeyType(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);

			if (excessToken.comparePublicKey(expected.receive.token)) {
				// If the affinity is from, and the user choose to send excess they should not be refunded
				if (args.checks.request.affinity === 'to') {
					isRefundable = true;
				}
			} else if (costValue.amount > 0n && excessToken.comparePublicKey(costValue.token)) {
				isRefundable = true;
			}

			const excessAmount = userDidSend - amount;
			if (isRefundable && excessAmount > 0n) {
				refunds.push({
					token: excessToken,
					amount: excessAmount
				});
			}
		}
	}

	for (const [ tokenPub, amount ] of Object.entries(userWillReceiveMaximum)) {
		const userAskedReceive = receives.get(tokenPub)?.amount;

		if (userAskedReceive === undefined || userAskedReceive <= 0n) {
			throw(new KeetaAnchorUserError(`Exchange block is missing required receive operation for token ${tokenPub}`));
		}

		if (userAskedReceive > amount) {
			throw(new KeetaAnchorUserError(`Expected to receive maximum of ${amount}, user asked for ${userAskedReceive} for token ${tokenPub}`));
		}
	}

	return({ refunds });
}
