import { expect, test } from "@playwright/test";
import { parseUnits } from "viem";

import { fillFeeView } from "../../lib/fill-fee";
import { deviationWarning, takerDeviationKind } from "../../lib/price-deviation";

/**
 * Fill modal fee disclosure + taker-side deviation wording
 * (Alex 2026-12-23 display fixes).
 */

const SCENT = "0x3034bc30afd4ef8fdf13e3a5a3e095169239a425";
const JPYC = "0xe7c3d8c9a439fede00d2600032d5db0be71c3c29";
const ZERO = "0x0000000000000000000000000000000000000000";

test.describe("fillFeeView", () => {
  // Sell block: maker sells 50,000 SCENT for 32,500 JPYC (0.65), feeSide SCENT.
  const sellBlock = {
    fillMaker: parseUnits("50000", 18),
    fillTaker: parseUnits("32500", 18),
    makerToken: SCENT,
    takerToken: JPYC,
    orderFeeSide: SCENT,
    orderFeeBps: 1000,
  };

  test("Case A estimate: seller pays 10% of the JPYC, taker gets all SCENT", () => {
    const v = fillFeeView(sellBlock);
    expect(v.source).toBe("estimate");
    expect(v.payer).toBe("maker");
    expect(v.feeAmount).toBe(parseUnits("3250", 18));
    expect(v.netReceive).toBe(sellBlock.fillMaker);
  });

  test("Case A on-chain: matches mainnet previewFee for the live 0.65 block", () => {
    // Read 2026-12-23 from ScentDexV6 0x9962…6D16 (public RPC, no wallet):
    // previewFee(order, 50,000e18) = (3,250e18, JPYC).
    const v = fillFeeView({
      ...sellBlock,
      preview: [parseUnits("3250", 18), "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29"],
    });
    expect(v.source).toBe("onchain");
    expect(v.payer).toBe("maker");
    expect(v.feeAmount).toBe(parseUnits("3250", 18));
    expect(v.netReceive).toBe(sellBlock.fillMaker);
  });

  // Buy block: maker gives 3,000 JPYC for 30 SCENT (100), feeSide SCENT.
  const buyBlock = {
    fillMaker: parseUnits("3000", 18),
    fillTaker: parseUnits("30", 18),
    makerToken: JPYC,
    takerToken: SCENT,
    orderFeeSide: SCENT,
    orderFeeBps: 1000,
  };

  test("Case B estimate: taker selling SCENT receives 90% of the JPYC", () => {
    const v = fillFeeView(buyBlock);
    expect(v.source).toBe("estimate");
    expect(v.payer).toBe("taker");
    expect(v.feeAmount).toBe(parseUnits("300", 18));
    expect(v.netReceive).toBe(parseUnits("2700", 18));
  });

  test("Case B on-chain value wins over the estimate", () => {
    const v = fillFeeView({ ...buyBlock, preview: [parseUnits("300", 18), JPYC] });
    expect(v.source).toBe("onchain");
    expect(v.payer).toBe("taker");
    expect(v.netReceive).toBe(parseUnits("2700", 18));
  });

  test("previewFee (0, 0x0) = not fillable → estimate, never the gross", () => {
    const v = fillFeeView({ ...buyBlock, preview: [0n, ZERO] });
    expect(v.source).toBe("estimate");
    expect(v.netReceive).toBe(parseUnits("2700", 18));
  });

  test("net receive never exceeds gross, for random sizes", () => {
    for (let i = 1n; i < 500n; i += 7n) {
      const v = fillFeeView({ ...buyBlock, fillMaker: i * 12345n, fillTaker: i });
      expect(v.netReceive <= v.grossReceive).toBe(true);
      expect(v.netReceive + v.feeAmount).toBe(v.grossReceive);
    }
  });

  test("zero-fee pair shows no fee", () => {
    const v = fillFeeView({ ...sellBlock, orderFeeBps: 0 });
    expect(v.payer).toBe("none");
    expect(v.netReceive).toBe(sellBlock.fillMaker);
  });
});

test.describe("takerDeviationKind", () => {
  const ref = 100;
  test("buying from a seller far below market is not 'selling under market'", () => {
    expect(takerDeviationKind(true, deviationWarning(40, ref)!)).toBe("farFromRef");
  });
  test("buying above market = overpaying", () => {
    expect(takerDeviationKind(true, deviationWarning(200, ref)!)).toBe("buyAbove");
  });
  test("selling into a buyer below market = underselling", () => {
    expect(takerDeviationKind(false, deviationWarning(40, ref)!)).toBe("sellBelow");
  });
  test("selling into a buyer far above market asks to check", () => {
    expect(takerDeviationKind(false, deviationWarning(200, ref)!)).toBe("farFromRef");
  });
});
