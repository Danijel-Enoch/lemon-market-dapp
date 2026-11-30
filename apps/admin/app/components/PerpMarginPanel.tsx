import { adminApi, usePacificaAccount } from "@lemon/client";
import { Button } from "@lemon/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Undo2 } from "lucide-react";
import { useState } from "react";

/**
 * Taking free margin back out of a vault's Pacifica account.
 *
 * The venue counterpart to `GasWithdraw`, and it exists for the same situation:
 * an agent that has been stopped — redeployed, wound down, or stuck part-way
 * through an unwind — leaves depositor capital sitting at a Pacifica account
 * whose key belongs to the MPC network. No seed phrase exists for it, so this
 * deployment is the only thing that can move it.
 *
 * It is a plain amount and a button because there is nothing else to decide.
 * Pacifica settles a withdrawal to the account's own Solana address, so there
 * is no destination field to offer; and the ceiling is the venue's own
 * `available_to_withdraw`, so the form cannot be used to pull collateral out
 * from under an open hedge.
 *
 * Collapsed, and below everything else on the row, for the reason the gas panel
 * is: this is the rare operation, and a button that moves depositor capital
 * should not be reachable by muscle memory from the row above it.
 */
export function PerpMarginPanel({ vault }: { vault: string }) {
	const [open, setOpen] = useState(false);

	return (
		<div className="mt-3 border-t border-[var(--pon-line-2)] pt-3">
			<button
				type="button"
				onClick={() => setOpen((was) => !was)}
				className="inline-flex items-center gap-1.5 text-xs text-[var(--pon-fg-4)] hover:text-[var(--pon-fg-0)]"
				aria-expanded={open}
			>
				<Undo2 className="size-3.5" />
				{open ? "Hide" : "Recover perp margin"}
			</button>

			{open && <PerpMarginForm vault={vault} />}
		</div>
	);
}

function PerpMarginForm({ vault }: { vault: string }) {
	const queryClient = useQueryClient();
	const { data: status, isLoading, error: loadError } = usePacificaAccount(vault, true);

	const [amount, setAmount] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [sent, setSent] = useState<string | null>(null);

	const available = status?.availableToWithdrawUsd;
	// Only disabled on a figure we actually have. An unreadable account is left
	// clickable so the server's refusal is what explains it, rather than a
	// greyed-out button with no reason attached.
	const nothingToSend = available !== undefined && available !== null && Number(available) <= 0;

	async function onWithdraw() {
		setBusy(true);
		setError(null);
		setSent(null);
		try {
			const { withdrawal } = await adminApi.withdrawPacificaMargin(
				vault,
				amount.trim() || undefined,
			);
			setSent(withdrawal.summary);
			setAmount("");
			queryClient.invalidateQueries({ queryKey: ["admin-pacifica-account", vault] });
			queryClient.invalidateQueries({ queryKey: ["admin-vaults"] });
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}

	if (isLoading) {
		return (
			<p className="mt-3 flex items-center gap-2 text-xs text-[var(--pon-fg-4)]">
				<Loader2 className="size-3.5 animate-spin" /> Reading the Pacifica account…
			</p>
		);
	}

	if (loadError) {
		return (
			<p className="mt-3 rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-amber)]/30 bg-[var(--pon-amber)]/10 p-3 text-xs leading-relaxed text-[var(--pon-fg-2)]">
				{loadError instanceof Error ? loadError.message : String(loadError)}
			</p>
		);
	}

	return (
		<div className="mt-3 space-y-3 rounded-[var(--pon-r-md,12px)] border border-[var(--pon-line-2)] bg-[var(--pon-surface)] p-4">
			<p className="text-xs leading-relaxed text-[var(--pon-fg-3)]">
				Releases margin Pacifica is not using as collateral, to the agent's own Solana wallet —
				Pacifica settles to that address and no other. It is still depositor capital there, and
				still comes home through the vault: the agent picks it up on its next deployment, or a close
				order sweeps it. The agent has to be stopped first.
			</p>

			<dl className="space-y-1 text-xs">
				<div className="flex justify-between gap-2">
					<dt className="text-[var(--pon-fg-3)]">Account</dt>
					<dd className="truncate font-mono text-[var(--pon-fg)]">{status?.account}</dd>
				</div>
				<div className="flex justify-between gap-2">
					<dt className="text-[var(--pon-fg-3)]">Equity</dt>
					<dd className="tabular-nums text-[var(--pon-fg)]">
						{status?.equityUsd ? `${status.equityUsd} USDC` : "—"}
					</dd>
				</div>
				<div className="flex justify-between gap-2">
					<dt className="text-[var(--pon-fg-3)]">Free to withdraw</dt>
					<dd className="tabular-nums text-[var(--pon-fg)]">
						{available ? `${available} USDC` : "—"}
					</dd>
				</div>
				{status?.withdrawalFeeUsd && (
					<div className="flex justify-between gap-2">
						<dt className="text-[var(--pon-fg-3)]">Pacifica's fee</dt>
						<dd className="tabular-nums text-[var(--pon-fg)]">{status.withdrawalFeeUsd} USDC</dd>
					</div>
				)}
			</dl>

			{!status?.registered && (
				<p className="text-xs text-[var(--pon-amber)]">
					Pacifica has never seen this account, so nothing has been deposited from this agent.
				</p>
			)}

			<label className="block space-y-1">
				<span className="text-xs text-[var(--pon-fg-3)]">
					Amount in USDC — leave blank to take everything free
				</span>
				<input
					inputMode="decimal"
					value={amount}
					onChange={(e) => setAmount(e.target.value)}
					placeholder={available ? `${available} (everything)` : "everything"}
					className="w-full rounded-[var(--pon-r-sm,8px)] border border-[var(--pon-line-2)] bg-[var(--pon-bg-2)] px-2 py-1.5 text-xs tabular-nums text-[var(--pon-fg-0)] outline-none"
				/>
			</label>

			<Button
				size="sm"
				variant="outline"
				className="w-full"
				disabled={busy || nothingToSend}
				onClick={onWithdraw}
			>
				{busy ? (
					<>
						<Loader2 className="mr-1.5 size-3.5 animate-spin" /> Requesting…
					</>
				) : nothingToSend ? (
					"No free margin to withdraw"
				) : (
					"Withdraw margin"
				)}
			</Button>

			{sent && <p className="text-xs leading-relaxed text-[var(--pon-up)]">{sent}</p>}
			{error && <p className="text-xs leading-relaxed text-[var(--pon-down)]">{error}</p>}
		</div>
	);
}
