import { describe, expect, it } from "bun:test";
import { resolveWithdrawalAmount } from "./pacifica-account";

/**
 * The amount a margin withdrawal asks Pacifica for.
 *
 * The rest of the service is RPC round trips and an MPC signature, but this is
 * arithmetic on an operator's typed string against the venue's own ceiling —
 * and getting it wrong means either asking for collateral that is backing a
 * live hedge, or losing precision off a sweep and leaving dust behind at an
 * account nothing else can reach.
 */
describe("resolveWithdrawalAmount", () => {
	it("passes the venue's own figure through untouched for a sweep", () => {
		// Not re-derived through a float: "123.456789" has to come back exactly,
		// or a sweep asks for a hundredth of a cent more than exists.
		expect(resolveWithdrawalAmount("123.456789")).toBe("123.456789");
		expect(resolveWithdrawalAmount("123.456789", "")).toBe("123.456789");
		expect(resolveWithdrawalAmount("123.456789", "   ")).toBe("123.456789");
	});

	it("truncates a sweep to USDC precision rather than rounding it up", () => {
		// A seventh decimal rounded up is a ten-thousandth of a cent that does not
		// exist, and the venue refuses the whole withdrawal over it.
		expect(resolveWithdrawalAmount("10.1234567")).toBe("10.123456");
		expect(resolveWithdrawalAmount("10.9999999")).toBe("10.999999");
		expect(resolveWithdrawalAmount("10")).toBe("10");
	});

	it("accepts an amount at or below what the venue will release", () => {
		expect(resolveWithdrawalAmount("100", "25.5")).toBe("25.5");
		expect(resolveWithdrawalAmount("100", " 100 ")).toBe("100");
		expect(resolveWithdrawalAmount("100", "0.000001")).toBe("0.000001");
	});

	it("refuses more than the venue will release", () => {
		// The excess is collateralising an open position, so this is the check
		// that stops the console raising leverage on a live hedge.
		expect(() => resolveWithdrawalAmount("100", "100.000001")).toThrow(/more than/);
		expect(() => resolveWithdrawalAmount("100", "1000")).toThrow(/more than/);
	});

	it("refuses an account with nothing free", () => {
		for (const available of ["0", "0.0", "-5", "", "null"]) {
			expect(() => resolveWithdrawalAmount(available)).toThrow();
			expect(() => resolveWithdrawalAmount(available, "10")).toThrow();
		}
	});

	it("refuses anything that is not a plain USDC decimal", () => {
		for (const bad of ["-1", "1e2", "abc", "1,5", ".", "0.1234567", "1."]) {
			expect(() => resolveWithdrawalAmount("100", bad)).toThrow();
		}
	});
});
