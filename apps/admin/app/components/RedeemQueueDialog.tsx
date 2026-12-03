import {
	formatShares,
	formatUsd,
	type PendingWithdrawal,
	shareValueUsd,
	type Vault,
} from "@lemon/client";
import { lemonVaultAbi } from "@lemon/contracts";
import { usdcFor } from "@lemon/core";
import { Button, cn } from "@lemon/ui";
import { APP_CHAIN } from "@lemon/wallet";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { erc20Abi } from "viem";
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
	/** An address looked up by hand, when the indexer's list does not have it. */
	const [lookup, setLookup] = useState<`0x${string}` | null>(null);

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
									It also blocks <code>agentWithdraw</code>, so no capital can go back out to the
									agent while it is on — returning capital still works, so the vault becomes
									one-way. For a wind-down that is the point. A guardian can switch it off again.
									Starting the agent instead would clear the staleness on its own, if you would
									rather pay out at a fresh price.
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

				<RedeemDelay vault={vault.address} chainId={chainId} busy={busy} />

				<h3 className="mt-6 text-sm font-medium text-[var(--pon-fg-0)]">
					{queue.length === 0
						? "Nothing queued, according to the indexer"
						: `${queue.length} request${queue.length === 1 ? "" : "s"} waiting`}
				</h3>

				{/* The list is the indexer's view, and an indexer that is behind shows an
				    empty queue for a vault that has requests in it. So an address can be
				    typed instead: the row it opens reads the contract, which is the only
				    thing that decides whether a payout goes through. */}
				<Lookup onPick={setLookup} value={lookup} />

				{lookup && (
					<ul className="mt-2 space-y-2">
						<QueueRow
							key={`lookup-${lookup}`}
							row={{ controller: lookup, fulfillBy: 0 } as PendingWithdrawal}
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
					</ul>
				)}

				{queue.length === 0 ? (
					<p className="mt-2 text-sm text-[var(--pon-fg-3)]">
						The indexer reports no shares pending redemption here. If you know a depositor has one,
						look their address up above — the contract is the authority, not this list. Assets can
						only leave against shares someone has queued; there is no sweep. To take your own
						capital out, request a withdrawal on the public app, wait out the delay, then price it
						here.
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
	const fulfillBy = onChain?.[5] === undefined ? row.fulfillBy : Number(onChain[5]);

	// Zero means no request has ever been made, not a deadline in 1970.
	const overdue = fulfillBy > 0 && fulfillBy < now;
	const notYetEligible = pendingShares !== undefined && pendingShares > 0n && now < eligibleAt;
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

	const payable =
		pendingShares === undefined || wanted === undefined || freeAssets === undefined
			? pendingShares
			: payableShares(pendingShares, wanted, freeAssets);

	const disabled =
		blocked ||
		busy ||
		notYetEligible ||
		nothingPending ||
		payable === undefined ||
		// Nothing in the vault at all: there is no fraction to pay.
		payable === 0n;

	return (
		<li className="rounded-[var(--pon-r-md,12px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<p className="truncate font-mono text-xs text-[var(--pon-fg-0)]">{row.controller}</p>
					<p className="mt-1 text-xs text-[var(--pon-fg-3)]">
						{pendingShares === undefined
							? "Reading the contract…"
							: `${formatShares(pendingShares)} shares pending${wanted === undefined ? "" : ` · worth ${formatUsd(wanted)}`}`}
						{overdue && <span className="ml-1.5 text-[var(--pon-down)]">· past its deadline</span>}
					</p>
					{notYetEligible && (
						<p className="mt-1 text-xs text-[var(--pon-amber)]">
							Not eligible until {new Date(eligibleAt * 1000).toLocaleString()}. The delay has no
							emergency bypass — the contract reverts before it.
						</p>
					)}
					{nothingPending && (
						<p className="mt-1 text-xs text-[var(--pon-fg-4)]">
							{fulfillBy === 0
								? "This address has never requested a withdrawal from this vault."
								: "Already priced. The depositor can claim it; nothing left to do here."}
						</p>
					)}
					{short &&
						freeAssets !== undefined &&
						wanted !== undefined &&
						pendingShares !== undefined && (
							<CoverShortfall
								vault={vault}
								chainId={chainId}
								shortfall={wanted - freeAssets}
								busy={busy}
							/>
						)}
					{short && freeAssets !== undefined && wanted !== undefined && (
						<p className="mt-1 text-xs text-[var(--pon-amber)]">
							The vault holds {formatUsd(freeAssets)} against this request's {formatUsd(wanted)} —{" "}
							{formatUsd(wanted - freeAssets)} short.{" "}
							{freeAssets === 0n
								? "There is nothing to pay out of yet. Bring the capital home first, under Close positions → Return funds to vault."
								: "Pricing it now pays that much and leaves the remainder queued, or bring the rest home first under Close positions → Return funds to vault."}
						</p>
					)}
				</div>

				<Button
					size="sm"
					variant="outline"
					disabled={disabled}
					onClick={() => payable !== undefined && onFulfil(row.controller, payable)}
				>
					{busy && acting === row.controller ? (
						<>
							<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Confirming…
						</>
					) : nothingPending ? (
						"Priced"
					) : short ? (
						"Price what it covers"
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

/**
 * Look a depositor up by address.
 *
 * Here because the queue list is the indexer's and the payout is the chain's.
 * An indexer a few blocks behind — or one that has stopped, which is the state
 * that hid the depositor's claim button in the first place — shows an empty
 * queue for a vault that has requests sitting in it. Typing the address reads
 * `redeemStateOf` directly, so the operator is never locked out of paying
 * someone by a service that has nothing to do with the contract.
 */
function Lookup({
	value,
	onPick,
}: {
	value: `0x${string}` | null;
	/** The row below does the contract read; this only validates and hands over an address. */
	onPick: (address: `0x${string}` | null) => void;
}) {
	const { address: connected } = useAccount();
	const [input, setInput] = useState("");

	const typed = input.trim();
	const valid = /^0x[a-fA-F0-9]{40}$/.test(typed);

	return (
		<div className="mt-2 rounded-[var(--pon-r-md,12px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-4">
			<label className="block space-y-1">
				<span className="text-xs text-[var(--pon-fg-3)]">
					Look up a depositor's request on-chain
				</span>
				<div className="flex gap-2">
					<input
						value={input}
						onChange={(e) => setInput(e.target.value)}
						placeholder="0x…"
						spellCheck={false}
						className="min-w-0 flex-1 rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-line-2)] bg-[var(--pon-bg-2)] px-2 py-1.5 font-mono text-xs text-[var(--pon-fg-0)] outline-none"
					/>
					<Button
						size="sm"
						variant="outline"
						disabled={!valid}
						onClick={() => onPick(typed as `0x${string}`)}
					>
						Look up
					</Button>
				</div>
			</label>

			<div className="mt-2 flex flex-wrap items-center gap-3">
				{connected && (
					<button
						type="button"
						onClick={() => {
							setInput(connected);
							onPick(connected);
						}}
						className="text-xs text-[var(--pon-fg-4)] underline hover:text-[var(--pon-lime)]"
					>
						Use my address
					</button>
				)}
				{value && (
					<button
						type="button"
						onClick={() => {
							setInput("");
							onPick(null);
						}}
						className="text-xs text-[var(--pon-fg-4)] underline hover:text-[var(--pon-lime)]"
					>
						Clear
					</button>
				)}
				{typed !== "" && !valid && (
					<span className="text-xs text-[var(--pon-down)]">That is not an address.</span>
				)}
			</div>
		</div>
	);
}

/**
 * Shares to actually ask for, scaled to what the vault can pay.
 *
 * The same arithmetic the agent's `settleQueue` uses, and here for the same
 * reason: asking for the whole request when the vault is short reverts with
 * `InsufficientFreeAssets` and pays nobody. A partial fulfilment prices and
 * burns the fraction that is covered and leaves the remainder queued, so a
 * depositor gets most of their money now and the rest when more comes home.
 *
 * Floor division, which is what makes it safe: the assets the contract then
 * computes for these shares are at most `freeAssets`, never a wei over.
 */
export function payableShares(
	pendingShares: bigint,
	wantedAssets: bigint,
	freeAssets: bigint,
): bigint {
	if (wantedAssets <= freeAssets) return pendingShares;
	// A request worth nothing cannot be scaled against its value.
	if (wantedAssets === 0n) return 0n;
	return (pendingShares * freeAssets) / wantedAssets;
}

/** Seconds in a day. The contract stores the delay in seconds; operators think in days. */
const DAY = 86_400;

/**
 * Shortening the wait before a request can be priced.
 *
 * Worth a control rather than a block explorer for one reason: `setLimits`
 * takes the whole twelve-field struct, not a patch. Hand-building it is how a
 * vault ends up with its management fee, its deployment ceiling and — worst —
 * its `maxNavStaleness` silently set to zero, which leaves it permanently
 * stale and unable to price anything at all. So this reads the current struct
 * and writes it back with exactly one field changed, by name rather than by
 * position.
 *
 * The change reaches requests that are already queued. `fulfillRedeem` derives
 * eligibility as `requestedAt + minRedeemDelay` when it is called, against the
 * *current* limits — so lowering the delay makes anything older than the new
 * value immediately payable, with no re-request and no restarted clock.
 *
 * One day is the floor and the contract enforces it. Zero would let whoever
 * moved the share price convert the result to cash in the same block, which is
 * the whole reason the queue exists.
 */
function RedeemDelay({
	vault,
	chainId,
	busy: parentBusy,
}: {
	vault: `0x${string}`;
	chainId: number;
	/** Another write from this dialog is in flight; they share one wallet. */
	busy: boolean;
}) {
	const { address: connected, isConnected } = useAccount();
	const [days, setDays] = useState("1");

	const { data: limits, refetch } = useReadContract({
		abi: lemonVaultAbi,
		address: vault,
		chainId,
		functionName: "limits",
	});

	const { data: adminRole } = useReadContract({
		abi: lemonVaultAbi,
		address: vault,
		chainId,
		functionName: "DEFAULT_ADMIN_ROLE",
	});

	const { data: isAdmin } = useReadContract({
		abi: lemonVaultAbi,
		address: vault,
		chainId,
		functionName: "hasRole",
		args: adminRole && connected ? [adminRole, connected] : undefined,
		query: { enabled: Boolean(adminRole && connected) },
	});

	const { writeContract, data: hash, isPending, error, reset } = useWriteContract();
	const { isLoading: isConfirming, isSuccess } = useWaitForTransactionReceipt({ hash });

	useEffect(() => {
		if (isSuccess) refetch();
	}, [isSuccess, refetch]);

	const currentSeconds = limits?.[2];
	const maxSeconds = limits?.[3];
	const busy = isPending || isConfirming || parentBusy;

	const wanted = Number(days.trim());
	const valid = Number.isInteger(wanted) && wanted >= 1 && wanted <= 30;
	// The contract rejects a minimum above the deadline it is measured against.
	const aboveMax = valid && maxSeconds !== undefined && wanted * DAY > Number(maxSeconds);
	const unchanged =
		valid && currentSeconds !== undefined && wanted * DAY === Number(currentSeconds);

	function apply() {
		if (!limits || !valid) return;
		reset();
		// Rebuilt by name from the current struct, so the eleven fields this is
		// not changing cannot be reordered or dropped.
		writeContract({
			abi: lemonVaultAbi,
			address: vault,
			chainId,
			functionName: "setLimits",
			args: [
				{
					managementFeeBps: limits[0],
					performanceFeeBps: limits[1],
					minRedeemDelay: wanted * DAY,
					maxRedeemDelay: limits[3],
					maxDeployedBps: limits[4],
					maxNavDeviationBps: limits[5],
					maxNavEpochDeviationBps: limits[6],
					navEpochDuration: limits[7],
					minNavReportInterval: limits[8],
					maxNavStaleness: limits[9],
					agentWithdrawWindowCap: limits[10],
					agentWithdrawWindow: limits[11],
				},
			],
		});
	}

	return (
		<div className="mt-4 rounded-[var(--pon-r-md,12px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-4">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<p className="text-sm font-medium text-[var(--pon-fg-0)]">Minimum wait before pricing</p>
				<p className="text-xs tabular-nums text-[var(--pon-fg-2)]">
					{currentSeconds === undefined
						? "—"
						: `${(Number(currentSeconds) / DAY).toFixed(currentSeconds % DAY === 0 ? 0 : 2)} day${Number(currentSeconds) === DAY ? "" : "s"} today`}
				</p>
			</div>

			<p className="mt-1 text-xs leading-relaxed text-[var(--pon-fg-3)]">
				Applies to requests already queued, not just new ones — the contract works out eligibility
				when the exit is priced, against whatever this says then. Lowering it can make a waiting
				request payable immediately. One day is the floor and cannot go lower.
			</p>

			<div className="mt-3 flex items-end gap-2">
				<label className="block flex-1 space-y-1">
					<span className="text-xs text-[var(--pon-fg-3)]">Days</span>
					<input
						inputMode="numeric"
						value={days}
						onChange={(e) => setDays(e.target.value)}
						className="w-full rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-line-2)] bg-[var(--pon-bg-2)] px-2 py-1.5 text-xs tabular-nums text-[var(--pon-fg-0)] outline-none"
					/>
				</label>
				<Button
					size="sm"
					variant="outline"
					disabled={busy || !valid || aboveMax || unchanged || !isConnected || isAdmin === false}
					onClick={apply}
				>
					{busy && isPending ? (
						<>
							<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Confirming…
						</>
					) : unchanged ? (
						"Already set"
					) : (
						`Set to ${valid ? wanted : "…"} day${wanted === 1 ? "" : "s"}`
					)}
				</Button>
			</div>

			{!valid && days.trim() !== "" && (
				<p className="mt-2 text-xs text-[var(--pon-down)]">
					A whole number of days between 1 and 30.
				</p>
			)}
			{aboveMax && maxSeconds !== undefined && (
				<p className="mt-2 text-xs text-[var(--pon-down)]">
					That is longer than this vault's {Number(maxSeconds) / DAY}-day payout deadline, which the
					contract will not accept.
				</p>
			)}
			{isConnected && isAdmin === false && (
				<p className="mt-2 text-xs leading-relaxed text-[var(--pon-fg-3)]">
					{connected} does not hold this vault's admin role, so only the deploying admin can change
					this. Pricing an exit needs the guardian role instead, which is separate.
				</p>
			)}
			{error && (
				<p className="mt-2 break-words text-xs text-[var(--pon-down)]">
					{error.message.split("\n")[0]}
				</p>
			)}
			{isSuccess && (
				<p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--pon-up)]">
					<Check className="size-3.5" /> Updated. Any request older than the new wait can be priced
					now.
				</p>
			)}
		</div>
	);
}

/**
 * Closing a shortfall out of the operator's own pocket.
 *
 * The gap is `deployedAssets` scaled by this request's share of the supply:
 * the vault counts capital the agent is holding as its own, and `fulfillRedeem`
 * can only pay from USDC actually in the contract. When that capital is simply
 * gone — spent on gas, venue fees and slippage during the unwind — there is no
 * honest way to make the numbers meet by repricing.
 *
 * `reportNav` cannot do it. Writing `deployedAssets` down to zero is a 100%
 * move and the per-report bound is `MAX_NAV_DEVIATION_BPS`, a hard 20% constant
 * that `setLimits` cannot raise. Each report may cut a fifth, so the figure
 * approaches zero geometrically and never arrives.
 *
 * `donate` cannot do it either, and that one is a trap worth naming: it raises
 * idle assets *and* total assets, so it lifts what the request is worth by the
 * same gesture it lifts what the vault can pay. Against a sole holder the gap
 * does not move at all.
 *
 * `agentReturn` is the one call that closes it exactly. It moves value from
 * deployed to idle rather than adding any: total assets and the share price are
 * untouched, so the request keeps costing what it cost, while `freeAssets`
 * rises by the amount sent. It is callable by anyone — the contract says so on
 * purpose, so a rotated agent key cannot strand the money — which is why an
 * operator can settle it from their own wallet.
 *
 * Without it the covered fraction is paid and the remainder stays queued
 * against a vault that can never cover it.
 */
function CoverShortfall({
	vault,
	chainId,
	shortfall,
	busy: parentBusy,
}: {
	vault: `0x${string}`;
	chainId: number;
	/** USDC base units the request is short by. */
	shortfall: bigint;
	busy: boolean;
}) {
	const { address: connected, isConnected } = useAccount();
	const usdc = usdcFor(chainId);

	const { data: allowance, refetch: refetchAllowance } = useReadContract({
		abi: erc20Abi,
		address: usdc,
		chainId,
		functionName: "allowance",
		args: connected ? [connected, vault] : undefined,
		query: { enabled: Boolean(connected) },
	});

	const { data: balance } = useReadContract({
		abi: erc20Abi,
		address: usdc,
		chainId,
		functionName: "balanceOf",
		args: connected ? [connected] : undefined,
		query: { enabled: Boolean(connected) },
	});

	const { writeContract, data: hash, isPending, error, reset } = useWriteContract();
	const { isLoading: isConfirming, isSuccess } = useWaitForTransactionReceipt({ hash });

	useEffect(() => {
		if (isSuccess) refetchAllowance();
	}, [isSuccess, refetchAllowance]);

	const busy = isPending || isConfirming || parentBusy;
	// Approved for exactly the shortfall, not infinitely: this is a one-off
	// settlement, and an open-ended allowance on an operator's own wallet is a
	// standing risk for no convenience anyone needs twice.
	const needsApproval = (allowance ?? 0n) < shortfall;
	const tooPoor = balance !== undefined && balance < shortfall;

	function approve() {
		reset();
		writeContract({
			abi: erc20Abi,
			address: usdc,
			chainId,
			functionName: "approve",
			args: [vault, shortfall],
		});
	}

	function cover() {
		reset();
		writeContract({
			abi: lemonVaultAbi,
			address: vault,
			chainId,
			functionName: "agentReturn",
			args: [shortfall],
		});
	}

	return (
		<div className="mt-2 rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-line-2)] p-3">
			<p className="text-xs leading-relaxed text-[var(--pon-fg-3)]">
				If that {formatUsd(shortfall)} was spent on fees and slippage rather than still sitting with
				the agent, no reprice can recover it — the contract caps a valuation change at 20% a report,
				so the shortfall cannot be written off. Paying it in from your own wallet closes the gap
				exactly and lets the whole request be priced, leaving nothing stranded.
			</p>

			<Button
				size="sm"
				variant="outline"
				className="mt-2 w-full"
				disabled={busy || !isConnected || tooPoor}
				onClick={needsApproval ? approve : cover}
			>
				{busy ? (
					<>
						<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Confirming…
					</>
				) : needsApproval ? (
					`Approve ${formatUsd(shortfall)} USDC`
				) : (
					`Pay in ${formatUsd(shortfall)} and close the gap`
				)}
			</Button>

			{tooPoor && balance !== undefined && (
				<p className="mt-2 text-xs text-[var(--pon-amber)]">
					That wallet holds {formatUsd(balance)} USDC on this chain, which is less than the
					shortfall.
				</p>
			)}
			{error && (
				<p className="mt-2 break-words text-xs text-[var(--pon-down)]">
					{error.message.split("\n")[0]}
				</p>
			)}
			{isSuccess && !needsApproval && (
				<p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--pon-up)]">
					<Check className="size-3.5" /> Paid in. Re-read the row and the whole request should price
					now.
				</p>
			)}
		</div>
	);
}
