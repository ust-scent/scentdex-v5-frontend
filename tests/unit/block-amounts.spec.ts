import { expect, test } from "@playwright/test";
import { formatUnits, parseUnits } from "viem";

import {
  fillFromTakerGive,
  proportionalTakerAmount,
  remainingTakerGive,
} from "../../lib/fill-math";
import { buildAmounts, buildAmountsByBaseQty, maxBaseForBudget } from "../../lib/order";
import { TOKENS } from "../../lib/tokens";

/**
 * Block market amount maths (Alex 2026-12-23: "1 SCENT を 100 円で 30 枚").
 * Both SCENT pairs: JPYC (18 decimals) and USDT (6 decimals).
 */

const CHAIN = 1;
const SCENT = TOKENS.find((t) => t.symbol === "SCENT")!;
const JPYC = TOKENS.find((t) => t.symbol === "JPYC")!;
const USDT = TOKENS.find((t) => t.symbol === "USDT")!;
const QUOTES = [JPYC, USDT];

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randDecimal(r: () => number, maxInt: number, maxFrac: number): string {
  const i = Math.floor(r() * maxInt);
  const fd = Math.floor(r() * (maxFrac + 1));
  let f = "";
  for (let k = 0; k < fd; k++) f += Math.floor(r() * 10);
  const s = fd ? `${i}.${f}` : String(i);
  return s === "0" || /^0\.0*$/.test(s) ? "1" : s;
}
function randBig(r: () => number, max: bigint): bigint {
  // uniform-ish in [1, max]
  if (max <= 1n) return max;
  const digits = max.toString().length;
  let s = "";
  for (let k = 0; k < digits; k++) s += Math.floor(r() * 10);
  return (BigInt(s) % max) + 1n;
}

test.describe("buildAmountsByBaseQty — post a block", () => {
  test("buy 30 SCENT @ 100 JPYC → exact amounts", () => {
    const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: JPYC, qty: "30", unitPrice: "100", chainId: CHAIN })!;
    expect(a.makerToken).toBe(JPYC.addresses[CHAIN]);
    expect(a.takerToken).toBe(SCENT.addresses[CHAIN]);
    expect(a.takerAmount).toBe(parseUnits("30", 18));
    expect(a.makerAmount).toBe(parseUnits("3000", 18));
  });

  test("buy on USDT (6 decimals): exact and half-up rounding", () => {
    const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: USDT, qty: "30", unitPrice: "0.123456", chainId: CHAIN })!;
    expect(a.takerAmount).toBe(parseUnits("30", 18));
    expect(a.makerAmount).toBe(3_703_680n); // 3.70368 USDT exactly
    // 1 × 0.0000015 = 1.5 micro-USDT → rounds half-up to 2
    expect(
      buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: USDT, qty: "1", unitPrice: "0.0000015", chainId: CHAIN })!.makerAmount,
    ).toBe(2n);
    // 0.4 micro-USDT rounds to 0 → refused (dust order)
    expect(
      buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: USDT, qty: "1", unitPrice: "0.0000004", chainId: CHAIN }),
    ).toBeNull();
  });

  test("inputs: commas accepted, bad values refused, no silent rounding of qty", () => {
    const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: JPYC, qty: "1,000", unitPrice: "1,200.5", chainId: CHAIN })!;
    expect(a.takerAmount).toBe(parseUnits("1000", 18));
    expect(a.makerAmount).toBe(parseUnits("1200500", 18));
    for (const [qty, unitPrice] of [["0", "100"], ["10", "0"], ["", "1"], ["1", "-2"], ["1e3", "1"], ["0.0000000000000000001", "1"]]) {
      expect(buildAmountsByBaseQty({ side: "buy", base: SCENT, quote: JPYC, qty, unitPrice, chainId: CHAIN })).toBeNull();
    }
  });

  test("sell side is exactly the classic builder", () => {
    for (const quote of QUOTES) {
      const args = { side: "sell" as const, base: SCENT, quote, unitPrice: "205.75", chainId: CHAIN };
      expect(buildAmountsByBaseQty({ ...args, qty: "250" })).toEqual(buildAmounts({ ...args, size: "250" }));
    }
  });

  test("random: buy cost is qty × price within half a quote unit", () => {
    const r = rng(42);
    for (const quote of QUOTES) {
      for (let i = 0; i < 2000; i++) {
        const qty = randDecimal(r, 100000, 6);
        const price = randDecimal(r, 1000, quote.decimals === 6 ? 6 : 8);
        const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote, qty, unitPrice: price, chainId: CHAIN });
        if (!a) continue;
        expect(a.takerAmount).toBe(parseUnits(qty, 18));
        // exact = qty × price × 10^qd, compared as 2×(maker×10^18 − exact×10^18) within ±10^18
        const exactScaled = parseUnits(qty, 18) * parseUnits(price, 18) * 10n ** BigInt(quote.decimals);
        const diff = a.makerAmount * 10n ** 36n - exactScaled;
        expect(2n * (diff < 0n ? -diff : diff) <= 10n ** 36n).toBe(true);
      }
    }
  });
});

test.describe("maxBaseForBudget — % buttons of the buy form", () => {
  test("1000 JPYC at 300 → 3.333… SCENT, floored", () => {
    const q = maxBaseForBudget(parseUnits("1000", 18), "300", 18, 18);
    expect(q).toBe(3333333333333333333n);
  });

  test("random: the derived cost never exceeds the budget", () => {
    const r = rng(7);
    for (const quote of QUOTES) {
      for (let i = 0; i < 2000; i++) {
        const budget = randBig(r, 10n ** BigInt(quote.decimals + 6));
        const price = randDecimal(r, 2000, quote.decimals === 6 ? 6 : 8);
        const qty = maxBaseForBudget(budget, price, 18, quote.decimals);
        if (qty === 0n) continue;
        const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote, qty: formatUnits(qty, 18), unitPrice: price, chainId: CHAIN });
        if (!a) continue;
        expect(a.makerAmount <= budget).toBe(true);
      }
    }
  });
});

test.describe("fillFromTakerGive — selling SCENT into a buy block", () => {
  const order = (quote: typeof JPYC, qty: string, price: string) => {
    const a = buildAmountsByBaseQty({ side: "buy", base: SCENT, quote, qty, unitPrice: price, chainId: CHAIN })!;
    return { makerAmount: a.makerAmount, takerAmount: a.takerAmount, filledMaker: 0n, filledTaker: 0n };
  };

  test("sell 10 of 30 SCENT into a 100 JPYC block → 1000 JPYC, pays exactly 10", () => {
    const o = order(JPYC, "30", "100");
    const f = fillFromTakerGive(o, parseUnits("10", 18));
    expect(f.error).toBeNull();
    expect(f.fillMaker).toBe(parseUnits("1000", 18));
    expect(f.fillTaker).toBe(parseUnits("10", 18));
  });

  test("All = remaining taker quota → full fill, no dust", () => {
    const o = order(USDT, "7", "0.333333");
    const max = remainingTakerGive(o);
    expect(max).toBe(parseUnits("7", 18));
    const f = fillFromTakerGive(o, max);
    expect(f.fillMaker).toBe(o.makerAmount);
    expect(f.fillTaker).toBe(o.takerAmount);
  });

  test("range and dust", () => {
    const o = order(USDT, "3", "0.5");
    expect(fillFromTakerGive(o, 0n).error).toBe("range");
    expect(fillFromTakerGive(o, remainingTakerGive(o) + 1n).error).toBe("range");
    // 1 wei of SCENT buys 0 micro-USDT → too small (never pays for nothing)
    expect(fillFromTakerGive(o, 1n).error).toBe("tooSmall");
  });

  test("just below the remainder never triggers the final-fill charge", () => {
    const o = order(USDT, "3", "0.333333"); // maker 999999, taker 3e18
    const give = remainingTakerGive(o) - 1n;
    const f = fillFromTakerGive(o, give);
    expect(f.error).toBeNull();
    expect(f.fillMaker! < o.makerAmount).toBe(true);
    expect(f.fillTaker! <= give).toBe(true);
  });

  test("random partial fills, both pairs: invariants hold and the block drains exactly", () => {
    const r = rng(2026);
    for (const quote of QUOTES) {
      for (let n = 0; n < 300; n++) {
        const o = order(quote, randDecimal(r, 5000, 4), randDecimal(r, 1000, quote.decimals === 6 ? 6 : 6));
        if (!o.makerAmount) continue;
        let steps = 0;
        while (o.filledMaker < o.makerAmount && steps < 40) {
          steps++;
          const max = remainingTakerGive(o);
          const remainingMaker = o.makerAmount - o.filledMaker;
          const give = steps === 40 || r() < 0.2 ? max : randBig(r, max);
          const f = fillFromTakerGive(o, give);
          if (f.error === "tooSmall") continue;
          expect(f.error).toBeNull();
          const fm = f.fillMaker!;
          const ft = f.fillTaker!;
          expect(ft <= give).toBe(true); // never pays more than typed
          expect(fm <= remainingMaker).toBe(true); // never more than the block holds
          expect(ft).toBe(proportionalTakerAmount(fm, o.makerAmount, o.takerAmount, o.filledMaker, o.filledTaker));
          if (give === max) {
            expect(fm).toBe(remainingMaker);
            expect(ft).toBe(max);
          } else {
            // partial: never more quote than the block's price allows
            expect(fm * o.takerAmount <= give * o.makerAmount).toBe(true);
            expect(fm < remainingMaker).toBe(true);
          }
          o.filledMaker += fm;
          o.filledTaker += ft;
        }
        expect(o.filledMaker).toBe(o.makerAmount);
        expect(o.filledTaker <= o.takerAmount).toBe(true);
      }
    }
  });
});
