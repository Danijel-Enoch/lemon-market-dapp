import {
	formatShares,
	formatUsd,
	type PendingWithdrawal,
	shareValueUsd,
	type Vault,
} from "@lemon/client";
import { lemonVaultAbi } from "@lemon/contracts";
import { Button, cn } from "@lemon/ui";
import { APP_CHAIN } from "@lemon/wallet";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
	useAccount,
	useReadContract,
	useReadContracts,
	useWaitForTransactionReceipt,
	useWriteContract,
} from "wagmi";

/**
 * Paying out a vault's redemption queue by hand.
 *
 * Normally nothing needs this: the agent calls `fulfillRedeem` on every tick
 * from `settleQueue`, and a depositor's claim button appears on the public app
 * as soon as the `RedeemFulfilled` event is indexed. The whole reason this
 * exists is the case where the agent is *not* running — a vault being wound
 * down. Then nobody calls `fulfillRedeem`, `claimableShares` stays zero, and
 * every depositor sees a queued withdrawal that never becomes claimable, with
 * the money already sitting in the vault.
 *
 * Signed by the operator's own wallet rather than the server. `fulfillRedeem`
 * accepts the agent *or* a guardian, and the admin wallet is granted
 * `GUARDIAN_ROLE` at initialisation — so the guardian path needs no new
 * server-side authority over depositor funds, and the transaction that pays
 * people out carries a human signature. It is the same reasoning that keeps
 * vault creation in the browser.
 *
 * **It cannot invent a payout.** The contract prices the exit itself from the
 * current share price; this names only which request and how many shares. Three
 * things it also cannot get around, each surfaced before the button rather than
 * as a revert after it:
 *
 *   - the per-request delay, which has no emergency bypass;
 *   - `freeAssets()` having to cover the request;
 *   - a stale NAV, unless the vault is in emergency exit.
 */
export function RedeemQueueDialog({
	vault,
	queue,
	onClose,
}: {
	vault: Vault;
	/** Every request against this vault with shares still pending. */
	queue: PendingWithdrawal[];
	onClose: () => void;
}) {
	const { address: connected, isConnected } = useAccount();
	const queryClient = useQueryClient();

	// The vault's chain, not the wallet's. `chainId` is optional on rows served
	// by an API built before multi-chain, and those are Base — the same fallback
	// the rest of the app uses.
	const chainId = vault.chainId ?? APP_CHAIN.id;

	// On-chain rather than from the indexer, deliberately. The indexer is what
	// made the claim button invisible in the first place, and an operator paying
	// people out needs the contract's own answer about what it will allow.
	const { data: role } = useReadContract({
		abi: lemonVaultAbi,
		address: vault.address,
		chainId,
		functionName: "GUARDIAN_ROLE",
	});

	// No separate loading flag: every figure below renders "—" until it arrives,
	// which is the same information without a second state to keep in step.
	const { data: state, refetch: refetchState } = useReadContracts({
		contracts: [
			{ abi: lemonVaultAbi, address: vault.address, chainId, functionName: "navIsStale" },
			{ abi: lemonVaultAbi, address: vault.address, chainId, functionName: "freeAssets" },
			{ abi: lemonVaultAbi, address: vault.address, chainId, functionName: "emergencyExit" },
			{ abi: lemonVaultAbi, address: vault.address, chainId, functionName: "pricePerShare" },
		],
	});

	const { data: isGuardian } = useReadContract({
		abi: lemonVaultAbi,
		address: vault.address,
		chainId,
		functionName: "hasRole",
		args: role && connected ? [role, connected] : undefined,
		query: { enabled: Boolean(role && connected) },
	});

	const navStale = state?.[0]?.result as boolean | undefined;
	const freeAssets = state?.[1]?.result as bigint | undefined;
	const emergencyExit = state?.[2]?.result as boolean | undefined;
	const pricePerShare = state?.[3]?.result as bigint | undefined;

	// The one combination the contract refuses outright. A stale NAV is the
	// ordinary state of a vault whose agent has been stopped, which is exactly
	// the situation this dialog is for — so it is a prerequisite to clear, not
	// an error to report.
	const blockedByStaleNav = navStale === true && emergencyExit === false;

	const { writeContract, data: hash, isPending, error: writeError, reset } = useWriteContract();
	const { isLoading: isConfirming, isSuccess } = useWaitForTransactionReceipt({ hash });
	const [acting, setActing] = useState<string | null>(null);

	// Re-read the contract and the queue once a transaction lands, so a paid row
	// stops offering to be paid again.
	useEffect(() => {
		if (!isSuccess) return;
		refetchState();
		queryClient.invalidateQueries({ queryKey: ["admin-vaults"] });
		setActing(null);
	}, [isSuccess, refetchState, queryClient]);

	const busy = isPending || isConfirming;
	const label = vault.ticker ?? vault.symbol;

	function enableEmergencyExit() {
		reset();
		setActing("emergency");
		writeContract({
			abi: lemonVaultAbi,
			address: vault.address,
			chainId,
			functionName: "setEmergencyExit",
			args: [true],
		});
	}

	function fulfil(controller: `0x${string}`, shares: bigint) {
		reset();
		setActing(controller);
		writeContract({
			abi: lemonVaultAbi,
			address: vault.address,
			chainId,
			functionName: "fulfillRedeem",
			args: [controller, shares],
		});
	}

	const now = Math.floor(Date.now() / 1000);

	return (
		<div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center">
			<div
				role="dialog"
				aria-modal="true"
				aria-label={`Pay out redemptions for ${label}`}
				className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-[var(--pon-r-lg,16px)] border border-[var(--pon-line)] bg-[var(--pon-bg-1)] p-6"
			>
				<h2 className="text-lg font-medium text-[var(--pon-fg-0)]">
					Pay out redemptions · {label}
				</h2>
				<p className="mt-2 text-sm text-[var(--pon-fg-2)]">
					Prices each queued request against the vault's current share price and sets its USDC
					aside. The depositor then claims it themselves on the public app — fulfilling does not
					send them anything, it makes their claim button work.
				</p>
				<p className="mt-2 text-sm text-[var(--pon-fg-3)]">
					Signed by your connected wallet as the vault's guardian, not by the server. The amount is
					the contract's own calculation; nothing here can name a payout.
				</p>

				<dl className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
					<Fact
						label="Free to pay out"
						value={freeAssets === undefined ? "—" : formatUsd(freeAssets.toString())}
					/>
					<Fact
						label="Share price"
						value={pricePerShare === undefined ? "—" : formatUsd(pricePerShare.toString())}
					/>
					<Fact
						label="NAV"
						value={navStale === undefined ? "—" : navStale ? "Stale" : "Fresh"}
						tone={navStale ? "warning" : "neutral"}
					/>
					<Fact
						label="Emergency exit"
						value={emergencyExit === undefined ? "—" : emergencyExit ? "On" : "Off"}
					/>
				</dl>

				{!isConnected && <Note tone="warning">Connect the guardian wallet to pay anyone out.</Note>}

				{isConnected && isGuardian === false && (
					<Note tone="danger">
						{connected} does not hold this vault's GUARDIAN_ROLE, so the contract will reject these
						transactions. The guardian is the wallet named at deployment — usually the deploying
						admin.
					</Note>
				)}

				{blockedByStaleNav && (
					<div className="mt-4 rounded-[var(--pon-r-md,12px)] border border-[var(--pon-amber)] bg-[var(--pon-lime-dim)] p-4">
						<div className="flex gap-3">
							<AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--pon-amber)]" />
							<div className="text-sm">
								<p className="font-medium text-[var(--pon-fg-0)]">
									The NAV is stale, so the contract will not price a redemption
								</p>
								<p className="mt-1 text-[var(--pon-fg-2)]">
									Expected for a vault whose agent has been stopped — no agent means no NAV report.
									A guardian can still pay out, but only with emergency exit on: that is the switch
									that says a stale price beats funds that cannot leave.
								</p>
								<p className="mt-1 text-[var(--pon-fg-3)]">
									It also permanently blocks <code>agentWithdraw</code>, so no capital can go back
									out to the agent. For a wind-down that is the point. Starting the agent again
									would clear the staleness instead, if you would rather pay out at a fresh price.
								</p>
							</div>
						</div>
						<Button
							size="sm"
							variant="outline"
							className="mt-3 w-full"
							disabled={busy || !isConnected || isGuardian === false}
							onClick={enableEmergencyExit}
						>
							{busy && acting === "emergency" ? (
								<>
									<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Confirming…
								</>
							) : (
								"Turn on emergency exit"
							)}
						</Button>
					</div>
				)}

				<h3 className="mt-6 text-sm font-medium text-[var(--pon-fg-0)]">
					{queue.length === 0
						? "Nothing queued"
						: `${queue.length} request${queue.length === 1 ? "" : "s"} waiting`}
				</h3>

				{queue.length === 0 ? (
					<p className="mt-2 text-sm text-[var(--pon-fg-3)]">
						No depositor has shares pending redemption. Assets can only leave this vault against
						shares someone has queued — there is no sweep. To take your own capital out, request a
						withdrawal on the public app, wait out the delay, then come back here to price it.
					</p>
				) : (
					<ul className="mt-2 space-y-2">
						{queue.map((row) => (
							<QueueRow
								key={row.controller}
								row={row}
								now={now}
								vault={vault.address}
								chainId={chainId}
								freeAssets={freeAssets}
								pricePerShare={pricePerShare}
								blocked={blockedByStaleNav || !isConnected || isGuardian === false}
								busy={busy}
								acting={acting}
								onFulfil={fulfil}
							/>
						))}
					</ul>
				)}

				{writeError && <Note tone="danger">{writeError.message.split("\n")[0]}</Note>}
				{isSuccess && (
					<p className="mt-3 flex items-center gap-1.5 text-xs text-[var(--pon-up)]">
						<Check className="size-3.5" /> Confirmed. The depositor's claim button appears once the
						indexer picks up the event.
					</p>
				)}

				<div className="mt-6 flex justify-end">
					<Button variant="outline" size="sm" onClick={onClose}>
						Done
					</Button>
				</div>
			</div>
		</div>
	);
}

/**
 * One queued request, with the reason it cannot be paid when it cannot.
 *
 * The contract's own figure for pending shares is read here rather than taken
 * from the indexer row: this is the number that goes into the transaction, and
 * an indexer a few blocks behind would have it pay out shares that are no
 * longer pending.
 */
function QueueRow({
	row,
	now,
	vault,
	chainId,
	freeAssets,
	pricePerShare,
	blocked,
	busy,
	acting,
	onFulfil,
}: {
	row: PendingWithdrawal;
	now: number;
	vault: `0x${string}`;
	chainId: number;
	freeAssets: bigint | undefined;
	pricePerShare: bigint | undefined;
	blocked: boolean;
	busy: boolean;
	acting: string | null;
	onFulfil: (controller: `0x${string}`, shares: bigint) => void;
}) {
	const { data: onChain } = useReadContract({
		abi: lemonVaultAbi,
		address: vault,
		chainId,
		functionName: "redeemStateOf",
		args: [row.controller],
	});

	// [pendingShares, claimableShares, claimableAssets, requestedAt, eligibleAt, fulfillBy]
	const pendingShares = onChain?.[0];
	const eligibleAt = onChain?.[4] === undefined ? row.eligibleAt : Number(onChain[4]);

	const notYetEligible = now < eligibleAt;
	const nothingPending = pendingShares === 0n;
	// What the request is worth, so a shortfall is named before the click rather
	// than arriving as an `InsufficientFreeAssets` revert. Through the shared
	// helper because shares are 1e18 and assets 1e6 — formatting a share count as
	// USDC overstates the payout by a factor of a trillion.
	const wanted =
		pendingShares === undefined || pricePerShare === undefined
			? undefined
			: shareValueUsd(pendingShares, pricePerShare);
	const short = freeAssets !== undefined && wanted !== undefined && wanted > freeAssets;

	const disabled =
		blocked || busy || notYetEligible || nothingPending || pendingShares === undefined;

	return (
		<li className="rounded-[var(--pon-r-md,12px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<p className="truncate font-mono text-xs text-[var(--pon-fg-0)]">{row.controller}</p>
					<p className="mt-1 text-xs text-[var(--pon-fg-3)]">
						{pendingShares === undefined
							? "Reading the contract…"
							: `${formatShares(pendingShares)} shares pending${wanted === undefined ? "" : ` · worth ${formatUsd(wanted)}`}`}
						{row.fulfillBy < now && (
							<span className="ml-1.5 text-[var(--pon-down)]">· past its deadline</span>
						)}
					</p>
					{notYetEligible && (
						<p className="mt-1 text-xs text-[var(--pon-amber)]">
							Not eligible until {new Date(eligibleAt * 1000).toLocaleString()}. The delay has no
							emergency bypass — the contract reverts before it.
						</p>
					)}
					{nothingPending && (
						<p className="mt-1 text-xs text-[var(--pon-fg-4)]">
							Already priced. The depositor can claim it; nothing left to do here.
						</p>
					)}
					{short && (
						<p className="mt-1 text-xs text-[var(--pon-amber)]">
							The vault holds less than this request wants, so it can only be paid in part. Bring
							the rest home first.
						</p>
					)}
				</div>

				<Button
					size="sm"
					variant="outline"
					disabled={disabled}
					onClick={() => pendingShares !== undefined && onFulfil(row.controller, pendingShares)}
				>
					{busy && acting === row.controller ? (
						<>
							<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Confirming…
						</>
					) : nothingPending ? (
						"Priced"
					) : (
						"Price this exit"
					)}
				</Button>
			</div>
		</li>
	);
}

function Fact({
	label,
	value,
	tone,
}: {
	label: string;
	value: string;
	tone?: "warning" | "neutral";
}) {
	return (
		<div className="rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-3">
			<dt className="text-[var(--pon-fg-4)]">{label}</dt>
			<dd
				className={cn(
					"mt-0.5 tabular-nums",
					tone === "warning" ? "text-[var(--pon-amber)]" : "text-[var(--pon-fg-0)]",
				)}
			>
				{value}
			</dd>
		</div>
	);
}

function Note({ tone, children }: { tone: "warning" | "danger"; children: React.ReactNode }) {
	return (
		<p
			className={cn(
				"mt-4 break-words rounded-[var(--pon-r-sm,8px)] border p-3 text-xs leading-relaxed",
				tone === "danger"
					? "border-[var(--pon-down)]/40 text-[var(--pon-fg-2)]"
					: "border-[var(--pon-amber)] text-[var(--pon-fg-2)]",
			)}
		>
			{children}
		</p>
	);
}
