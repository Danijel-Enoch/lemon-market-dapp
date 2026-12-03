import { describe, expect, it } from "bun:test";
import { payableShares } from "./RedeemQueueDialog";

const USDC = 1_000_000n;
const SHARE = 1_000_000_000_000_000_000n;

/**
 * Scaling a redemption down to what the vault can actually pay.
 *
 * The one piece of arithmetic in this dialog, and it decides how many shares
 * get burned against how much USDC. Too high and the contract reverts and
 * nobody is paid; too high *and accepted* would be worse still, so the only
 * acceptable error direction is down.
 */
describe("payableShares", () => {
	it("asks for the whole request when the vault covers it", () => {
		expect(payableShares(35n * SHARE, 34n * USDC, 100n * USDC)).toBe(35n * SHARE);
		// Exactly covered is still covered — this is the boundary that decides
		// whether a full payout is attempted or needlessly split in two.
		expect(payableShares(35n * SHARE, 34n * USDC, 34n * USDC)).toBe(35n * SHARE);
	});

	it("scales to the covered fraction when the vault is short", () => {
		// Half the money, half the shares.
		expect(payableShares(100n * SHARE, 200n * USDC, 100n * USDC)).toBe(50n * SHARE);
		expect(payableShares(35n * SHARE, 100n * USDC, 25n * USDC)).toBe((35n * SHARE) / 4n);
	});

	it("never scales to more than the vault holds", () => {
		// The property that matters: the assets these shares are worth must land
		// at or under `freeAssets`, or the contract reverts and nobody is paid.
		const pending = 35_000_100_000_000_000_000n; // 35.0001 shares
		const wanted = 34_740_000n; // $34.74
		for (const free of [0n, 1n, 1_000n, 34_000_000n, 34_739_999n]) {
			const shares = payableShares(pending, wanted, free);
			expect((shares * wanted) / pending).toBeLessThanOrEqual(free);
		}
	});

	it("pays nothing out of an empty vault, and does not divide by zero", () => {
		expect(payableShares(35n * SHARE, 34n * USDC, 0n)).toBe(0n);
		expect(payableShares(35n * SHARE, 0n, 0n)).toBe(35n * SHARE);
	});
});
