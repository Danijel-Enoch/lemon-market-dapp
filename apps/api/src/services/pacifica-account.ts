import type { Signer } from "@lemon/pacifica";
import {
	associatedTokenAddress,
	createUsdcAccountIfMissing,
	lamportsRequired,
	MINIMUM_DEPOSIT_USDC,
	readSolanaCosts,
	USDC_MINT,
} from "@lemon/pacifica/deposit";
import { base58 } from "@scure/base";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { clients, config } from "../config";
import { AdminError } from "./admin";
import { getVault } from "./vaults";

/**
 * The agent's Pacifica side, set up before it is needed.
 *
 * Pacifica has no "register an account" call: an account comes into existence
 * the first time USDC is deposited to it, keyed by the Solana address that
 * signed the deposit. What *does* have to exist first is that address's USDC
 * token account — an on-chain account with rent to pay, which the agent's own
 * wallet cannot pay for because it holds USDC and never SOL.
 *
 * The bridge already creates it idempotently on the first crossing, so this is
 * not load-bearing. It is worth having anyway, for two reasons. The first
 * crossing happens with a depositor's capital already drawn out of the vault
 * and mid-flight between two chains, which is the worst moment to discover that
 * the fee payer is empty or misconfigured — this moves that discovery to vault
 * creation, where the fix costs nothing. And it gives an operator a way to see
 * that a freshly derived wallet is real on Solana rather than inferring it from
 * an address that has never appeared on chain.
 */

export interface PacificaAccountStatus {
	vault: string;
	/** The agent's Solana address, which *is* its Pacifica account id. */
	account: string;
	/** The USDC token account it deposits from. */
	tokenAccount: string;
	/** Whether that token account exists on-chain yet. */
	tokenAccountExists: boolean;
	/** USDC sitting in it, in base units. Zero when the account does not exist. */
	usdcBalance: string;
	/** Set once Pacifica has seen a deposit; null until then. */
	equityUsd: string | null;
	/**
	 * Margin the venue will let go of right now, in USDC.
	 *
	 * Pacifica's own figure, not one computed here: it is equity less what the
	 * open positions are collateralising, so withdrawing up to it cannot raise
	 * the leverage on a live hedge. Null until the account is registered.
	 */
	availableToWithdrawUsd: string | null;
	/** Pacifica's flat fee for moving USDC out, in USDC. Null when unknown. */
	withdrawalFeeUsd: string | null;
	/** True when Pacifica already knows this account. */
	registered: boolean;
	/** Whether an operator could run the setup right now. */
	canSetUp: boolean;
	/** Why not, when they cannot. */
	blockedReason: string | null;
	minimumDepositUsdc: number;
}

export interface PacificaAccountSetup {
	vault: string;
	account: string;
	tokenAccount: string;
	/** Null when the account already existed and nothing was sent. */
	hash: string | null;
	explorerUrl: string | null;
	/** Plain-language account of what happened, for the dashboard to show. */
	summary: string;
}

/**
 * The agent's Solana address, checked against the vault's on-chain agent.
 *
 * Same guard as the gas routes use, and for the same reason: the Solana
 * address is derived rather than on-chain, so the only way to know it belongs
 * to this vault is that its EVM sibling matches the address the vault names.
 */
async function resolveSolanaAgent(vaultAddress: string): Promise<{
	vault: string;
	solana: string;
	label: string;
	agentEnabled: boolean;
	/** Signs Pacifica's canonical JSON as the account itself, through the MPC network. */
	signer: Signer;
}> {
	if (!clients.nearMpc) {
		throw new AdminError(
			"NEAR chain signatures are not configured on this deployment, so the agent's Solana address cannot be derived. Set NEAR_ACCOUNT_ID and NEAR_PRIVATE_KEY.",
			503,
		);
	}

	const vault = await getVault(vaultAddress);
	if (!vault) throw new AdminError(`No vault at ${vaultAddress}`, 404);
	if (!vault.agentPath) {
		throw new AdminError(
			`No derivation path is recorded for ${vaultAddress}, so its Solana wallet cannot be derived.`,
			409,
		);
	}

	const derived = clients.nearMpc.derive(vault.agentPath);
	if (derived.evmAddress.toLowerCase() !== vault.agentWallet.toLowerCase()) {
		throw new AdminError(
			`Path "${vault.agentPath}" derives ${derived.evmAddress}, but ${vaultAddress} names ${vault.agentWallet} as its agent. The Solana address from that path does not belong to this vault.`,
			409,
		);
	}

	return {
		vault: vault.address,
		solana: derived.solanaAddress,
		label: vault.ticker ?? vault.address,
		agentEnabled: vault.agentEnabled,
		// Built here rather than at the call site because `clients.nearMpc` is only
		// known to be present inside this function, and the path is only known to
		// belong to this vault after the check above.
		signer: clients.nearMpc.solanaMessageSigner(vault.agentPath),
	};
}

/**
 * A fee payer secret in either of the two forms an operator will have one in.
 *
 * `solana-keygen` writes a JSON byte array; every browser wallet exports
 * base58. Accepting only one would meet the other with a checksum error rather
 * than a format complaint.
 */
function feePayerKeypair(): Keypair {
	const secret = config.solanaFeePayerSecret?.trim();
	if (!secret) {
		throw new AdminError(
			"SOLANA_FEE_PAYER_SECRET is not set. An agent's Solana wallet holds USDC but never SOL, so a separate keypair has to pay the rent on its token account.",
			503,
		);
	}

	try {
		const bytes = secret.startsWith("[")
			? Uint8Array.from(JSON.parse(secret) as number[])
			: base58.decode(secret);
		return Keypair.fromSecretKey(bytes);
	} catch (error) {
		throw new AdminError(
			`SOLANA_FEE_PAYER_SECRET is not a Solana secret key: expected base58 or a JSON byte array. ${error instanceof Error ? error.message : String(error)}`,
			503,
		);
	}
}

export async function pacificaAccountStatus(vaultAddress: string): Promise<PacificaAccountStatus> {
	const agent = await resolveSolanaAgent(vaultAddress);
	const owner = new PublicKey(agent.solana);
	const tokenAccount = associatedTokenAddress(owner, USDC_MINT);

	const connection = new Connection(config.solanaRpcUrl, "confirmed");

	// Pacifica answers for an account it has never seen with an error rather
	// than zeros, and "not registered yet" is the ordinary state of a new vault
	// — not something to surface as a failure.
	const [balance, account, bridgeAssets] = await Promise.all([
		connection.getTokenAccountBalance(tokenAccount, "confirmed").catch(() => null),
		clients.pacifica.accountInfo(agent.solana).catch(() => null),
		// Flat, and charged on every withdrawal — so an operator pulling a few
		// dollars of margin back needs to see it next to the amount, not discover
		// it in what arrives.
		clients.pacifica
			.bridgeInfo()
			.catch(() => null),
	]);

	const feePayerConfigured = Boolean(config.solanaFeePayerSecret?.trim());

	// What the fee payer can actually afford, not just whether one is set. The
	// button used to be enabled on a configured secret alone, which meant an
	// underfunded fee payer failed at `sendRawTransaction` with a runtime error
	// — at the one moment this whole flow exists to avoid.
	const funding = feePayerConfigured && balance === null ? await feePayerFunding(connection) : null;

	return {
		vault: agent.vault,
		account: agent.solana,
		tokenAccount: tokenAccount.toBase58(),
		tokenAccountExists: balance !== null,
		usdcBalance: balance ? balance.value.amount : "0",
		equityUsd: account?.account_equity ?? null,
		availableToWithdrawUsd: account?.available_to_withdraw ?? null,
		withdrawalFeeUsd:
			bridgeAssets?.find((asset) => asset.symbol.toUpperCase() === "USDC")?.withdrawal_fee ?? null,
		registered: account !== null,
		canSetUp: feePayerConfigured && balance === null && funding?.sufficient === true,
		blockedReason: !feePayerConfigured
			? "SOLANA_FEE_PAYER_SECRET is not set on this deployment, so nothing here can pay the rent on the token account."
			: balance !== null
				? "The token account already exists; there is nothing left to create."
				: (funding?.reason ?? null),
		minimumDepositUsdc: MINIMUM_DEPOSIT_USDC,
	};
}

/**
 * Whether the fee payer holds enough to create one token account.
 *
 * Same arithmetic the agent's bridge preflight runs, from the same shared
 * helpers, so the dashboard and the agent cannot disagree about whether a
 * deployment can pay its own way.
 */
async function feePayerFunding(
	connection: Connection,
): Promise<{ sufficient: boolean; reason: string | null }> {
	const payer = feePayerKeypair();
	const [lamports, costs] = await Promise.all([
		connection.getBalance(payer.publicKey, "confirmed"),
		readSolanaCosts({
			getMinimumBalanceForRentExemption: (bytes) =>
				connection.getMinimumBalanceForRentExemption(bytes, "confirmed"),
		}),
	]);

	const required = lamportsRequired(costs, true);
	if (BigInt(lamports) >= required) return { sufficient: true, reason: null };

	const sol = (value: bigint) => (Number(value) / 1e9).toFixed(6);
	return {
		sufficient: false,
		reason: `The fee payer ${payer.publicKey.toBase58()} holds ${sol(BigInt(lamports))} SOL and creating this token account needs ${sol(required)} — ${sol(required - BigInt(lamports))} short. Most of that is the account's rent (${sol(costs.tokenAccountRent)} SOL), paid once and never again. Send SOL to that address and this will go through.`,
	};
}

/**
 * Create the agent's USDC token account, paid for by the operator's fee payer.
 *
 * Idempotent by construction — the instruction is `CreateIdempotent`, so a
 * second run against an existing account is a no-op rather than a failure — but
 * the existing account is checked first anyway so the operator is told nothing
 * happened instead of paying a fee to be told nothing.
 *
 * Deliberately does not deposit. A Pacifica account is only registered once
 * USDC arrives, and that USDC is depositor capital which moves through the
 * vault and the bridge, under the agent's policy. An admin button that moved it
 * would be a second, unaudited path for the money.
 */
export async function setUpPacificaAccount(vaultAddress: string): Promise<PacificaAccountSetup> {
	const status = await pacificaAccountStatus(vaultAddress);

	if (status.tokenAccountExists) {
		return {
			vault: status.vault,
			account: status.account,
			tokenAccount: status.tokenAccount,
			hash: null,
			explorerUrl: null,
			summary: status.registered
				? "Already set up, and Pacifica has seen this account. Nothing to do."
				: "The USDC account already exists. Pacifica registers the account itself on the first deposit, which the agent makes when the vault has capital to deploy.",
		};
	}

	const payer = feePayerKeypair();
	const owner = new PublicKey(status.account);
	const connection = new Connection(config.solanaRpcUrl, "confirmed");

	const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
	const transaction = new Transaction();
	transaction.feePayer = payer.publicKey;
	transaction.recentBlockhash = blockhash;
	transaction.add(createUsdcAccountIfMissing({ payer: payer.publicKey, owner }));
	transaction.sign(payer);

	const hash = await connection.sendRawTransaction(transaction.serialize(), {
		skipPreflight: false,
		maxRetries: 3,
	});
	const confirmation = await connection.confirmTransaction(
		{ signature: hash, blockhash, lastValidBlockHeight },
		"confirmed",
	);
	if (confirmation.value.err) {
		throw new AdminError(
			`Solana rejected the token account creation: ${JSON.stringify(confirmation.value.err)} (${hash})`,
			502,
		);
	}

	return {
		vault: status.vault,
		account: status.account,
		tokenAccount: status.tokenAccount,
		hash,
		explorerUrl: `https://solscan.io/tx/${hash}`,
		summary: `The agent's USDC account exists on Solana. Pacifica registers the account itself on the first deposit of at least ${MINIMUM_DEPOSIT_USDC} USDC, which the agent makes once the vault has capital to deploy.`,
	};
}

/* -------------------------------------------------- Taking the margin back */

export interface PacificaMarginWithdrawal {
	vault: string;
	/** The Pacifica account the margin left. */
	account: string;
	/** Where it lands: the agent's own Solana wallet, which is the only destination Pacifica offers. */
	destination: string;
	/** USDC requested, exactly as Pacifica was asked for it. */
	amount: string;
	/** What was withdrawable before the request, for the record. */
	availableBefore: string;
	summary: string;
}

/**
 * The amount to ask Pacifica for, from the operator's input and the venue's own figure.
 *
 * Pure, and separated from the round trips around it because it is the only
 * part of this that is arithmetic on a typed string. A blank field means
 * "everything", and everything is Pacifica's number passed back unchanged
 * rather than one reconstructed here — a float round trip through six decimals
 * is how a sweep ends up asking for a cent more than exists and being refused.
 */
export function resolveWithdrawalAmount(available: string, requested?: string): string {
	const free = Number(available);
	if (!Number.isFinite(free) || free <= 0) {
		throw new AdminError(
			`Pacifica reports ${available} USDC free on this account, so there is no margin to withdraw. Margin backing an open position is not withdrawable — close the position first, or use the vault's close order.`,
			409,
		);
	}

	const typed = requested?.trim();
	if (!typed) return trimToUsdcPrecision(available.trim());

	if (!/^\d+(\.\d{1,6})?$/.test(typed)) {
		throw new AdminError(`"${typed}" is not an amount of USDC.`, 400);
	}
	const amount = Number(typed);
	if (amount <= 0) {
		throw new AdminError(
			"Withdraw an amount above zero, or leave the field blank to take it all.",
			400,
		);
	}
	if (amount > free) {
		throw new AdminError(
			`${typed} USDC is more than the ${available} USDC Pacifica will release. The rest is collateralising an open position.`,
			409,
		);
	}
	return typed;
}

/**
 * Pacifica quotes balances with more precision than USDC has.
 *
 * Truncated rather than rounded: rounding a seventh decimal up asks for a
 * ten-thousandth of a cent that does not exist, and the venue answers that with
 * a refusal rather than a smaller withdrawal.
 */
function trimToUsdcPrecision(amount: string): string {
	const [whole, fraction = ""] = amount.split(".");
	return fraction.length > 6 ? `${whole}.${fraction.slice(0, 6)}` : amount;
}

/**
 * Withdraw free margin from the agent's Pacifica account.
 *
 * The counterpart to the gas recovery route, and it exists for the same
 * situation: an agent that is off — redeployed, wound down, or stuck — leaves
 * depositor capital sitting at a venue account whose key is the MPC network's,
 * so nothing but this deployment can move it.
 *
 * Three things bound what it can do, and all three are deliberate:
 *
 *  - **It cannot choose a destination.** Pacifica settles a withdrawal to the
 *    account's own Solana address, which here is the agent's wallet. From there
 *    the money reaches depositors the way it always does — the next deployment
 *    picks it up, or a close order sweeps it through the vault's `agentReturn`.
 *    This adds no second path for depositor funds out of the protocol.
 *  - **It cannot exceed `available_to_withdraw`.** That is the venue's own free
 *    collateral, so this cannot raise the leverage on a live hedge, let alone
 *    liquidate one.
 *  - **It will not run under a live agent.** A running agent deploys and
 *    repatriates margin itself on every tick; pulling it out from underneath a
 *    tick in flight races its own accounting for no reason, given that turning
 *    the agent off is one click on the same page.
 */
export async function withdrawPacificaMargin(params: {
	vault: string;
	/** Decimal USDC. Omit to take everything the venue will release. */
	amount?: string;
}): Promise<PacificaMarginWithdrawal> {
	const agent = await resolveSolanaAgent(params.vault);

	if (agent.agentEnabled) {
		throw new AdminError(
			`The agent for ${agent.label} is still running, and it manages this margin itself on every tick — deploying it, and bringing it home when it unwinds. Stop the agent first if you mean to take it out by hand.`,
			409,
		);
	}

	const account = await clients.pacifica.accountInfo(agent.solana).catch(() => null);
	if (!account) {
		throw new AdminError(
			`Pacifica has no account for ${agent.solana}. Nothing has ever been deposited from this agent, so there is no margin to take out.`,
			409,
		);
	}

	const available = account.available_to_withdraw;
	const amount = resolveWithdrawalAmount(available, params.amount);

	// Signed by the account key through the MPC network, never by an agent API
	// key: Pacifica only honours `withdraw` from the account itself, which is
	// also what keeps a leaked agent key unable to move money.
	await clients.pacifica.requestWithdrawal(agent.signer, { account: agent.solana, amount });

	return {
		vault: agent.vault,
		account: agent.solana,
		destination: agent.solana,
		amount,
		availableBefore: available,
		summary: `Asked Pacifica to release ${amount} USDC, less its flat withdrawal fee, to ${agent.solana}. Pacifica settles on its own schedule — minutes, not seconds — and the money arrives as an incoming USDC transfer to that wallet. It is still depositor capital: it reaches depositors through the vault, either on the agent's next deployment or by a close order sweeping it home.`,
	};
}
