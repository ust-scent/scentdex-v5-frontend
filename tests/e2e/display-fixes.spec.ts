import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { SCENTDEX_V5_ADDRESS } from "../../lib/contracts";
import { ORDER_TYPES, buildDomain, randomSalt, type Order } from "../../lib/order";
import {
  PERMIT_SINGLE_TYPES,
  buildOrderPermit,
  buildPermit2Domain,
  serialisePermitSingle,
} from "../../lib/permit2";
import { TOKENS } from "../../lib/tokens";
import { blockExternalNetwork } from "./support/hermetic";

/**
 * Block market display fixes (Alex 2026-12-23, after the production check):
 *  1. "can't fill your own order" only for the connected maker — never
 *     when no wallet is connected
 *  2. the ±30% warning reads from the TAKER's side (buying cheap from a
 *     seller is not "selling under market")
 *  3. 390px: the sort / min-qty / hide-far row wraps (no sideways scroll);
 *     the fill modal closes on Esc like the post modal
 *  4. the fill modal always shows the 10% SCENT-side fee: who pays it and
 *     what the taker actually receives (estimate from the pair config
 *     while the on-chain previewFee is unavailable — here every RPC is
 *     blocked, so the estimate path is exercised)
 *
 * Runs on SCENT/USDT so it does not disturb block-market.spec.ts's
 * SCENT/JPYC counts (the in-memory book is shared across specs).
 * Screenshots: $SHOT_DIR (default test-results/display-fixes/).
 */

const MAKERS = [
  privateKeyToAccount(
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", // hardhat #3
  ),
  privateKeyToAccount(
    "0x47e179ec197488593b187f80a00eb0da91f1b9d0b5f8e5f5a7f5c1d3b0e0f3a1", // throwaway
  ),
];
const CHAIN = 1;
const DEX = SCENTDEX_V5_ADDRESS[CHAIN] as Address;
const SCENT = TOKENS.find((t) => t.symbol === "SCENT")!.addresses[CHAIN] as Address;
const USDT_TOKEN = TOKENS.find((t) => t.symbol === "USDT")!;
const USDT = USDT_TOKEN.addresses[CHAIN] as Address;
const SHOTS = process.env.SHOT_DIR ?? "test-results/display-fixes";

async function postScentUsdt(
  request: APIRequestContext,
  makerIdx: number,
  side: "sell" | "buy",
  scent: string,
  usdtTotal: string,
) {
  const maker = MAKERS[makerIdx];
  const scentWei = parseUnits(scent, 18);
  const usdtWei = parseUnits(usdtTotal, USDT_TOKEN.decimals);
  const isSell = side === "sell";
  const order: Order = {
    maker: maker.address,
    makerToken: isSell ? SCENT : USDT,
    takerToken: isSell ? USDT : SCENT,
    makerAmount: isSell ? scentWei : usdtWei,
    takerAmount: isSell ? usdtWei : scentWei,
    expiry: BigInt(Math.floor(Date.now() / 1000) + 6 * 24 * 3600),
    nonce: BigInt(Date.now()),
    salt: randomSalt(),
    feeSide: SCENT,
    feeBps: 1000,
  };
  const signature: Hex = await maker.signTypedData({
    domain: buildDomain(CHAIN, DEX),
    types: ORDER_TYPES,
    primaryType: "Order",
    message: order as unknown as Record<string, unknown>,
  } as Parameters<typeof maker.signTypedData>[0]);
  const permitSingle = buildOrderPermit({
    ownerNonce: 0,
    makerToken: order.makerToken,
    makerAmount: order.makerAmount,
    expiry: order.expiry,
    dex: DEX,
  });
  const permitSignature = await maker.signTypedData({
    domain: buildPermit2Domain(CHAIN),
    types: PERMIT_SINGLE_TYPES,
    primaryType: "PermitSingle",
    message: permitSingle as unknown as Record<string, unknown>,
  } as Parameters<typeof maker.signTypedData>[0]);

  const res = await request.post("/api/orders", {
    data: {
      order: {
        maker: order.maker,
        makerToken: order.makerToken,
        takerToken: order.takerToken,
        makerAmount: order.makerAmount.toString(),
        takerAmount: order.takerAmount.toString(),
        expiry: order.expiry.toString(),
        nonce: order.nonce.toString(),
        salt: order.salt,
        feeSide: order.feeSide,
        feeBps: order.feeBps,
      },
      signature,
      pair: "SCENT/USDT",
      chainId: CHAIN,
      permitSingle: serialisePermitSingle(permitSingle),
      permitSignature,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
}

/** Fill modal root (the FillModal overlay). */
function fillModal(page: Page) {
  return page.getByRole("dialog", { name: "注文を約定する" });
}

test.describe.serial("block market display fixes", () => {
  test.beforeAll(async ({ request }) => {
    // Sells: 1 SCENT = 1.00 USDT (100 SCENT) and 1 SCENT = 0.10 USDT
    // (1000 SCENT, 90% below the 1.00 reference). Buys: 0.95 and 5.00.
    await postScentUsdt(request, 0, "sell", "100", "100");
    await postScentUsdt(request, 1, "sell", "1000", "100");
    await postScentUsdt(request, 1, "buy", "50", "47.5");
    await postScentUsdt(request, 0, "buy", "10", "50");
  });

  test.beforeEach(async ({ context }) => {
    await blockExternalNetwork(context);
  });

  test("fill modal without a wallet: no own-order note, taker-side warning, fee shown, Esc closes", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto("/trade?pair=SCENT-USDT");
    const sellZone = page.getByTestId("zone-sell");
    await expect(sellZone.getByTestId("block-card")).toHaveCount(2);

    // Cheapest sell block (0.10 USDT, ~90% under the reference): BUYING it.
    await sellZone.getByTestId("block-card").first().click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}/1-sell-block-no-wallet.png` });
    const modal = fillModal(page);
    await expect(modal).toBeVisible();

    // #1: no wallet → no "can't fill your own order".
    await expect(modal.getByText("自分の注文は約定できません")).toHaveCount(0);
    // #2: buying far below the reference is not "selling under market".
    await expect(modal.getByText(/安く売る/)).toHaveCount(0);
    await expect(modal.getByText(/意図した値段か確認/)).toBeVisible();
    // Confirm checkbox behaviour unchanged.
    await expect(modal.getByText("価格が基準価格から大きく離れていることを理解した上で続行します。")).toBeVisible();
    // #4: the 10% SCENT-side fee is shown. Buying from a seller, the fee
    // comes out of the SELLER's USDT (contract Case A) — the taker's SCENT
    // receive is the full amount, and the line says so.
    await expect(modal.getByTestId("fill-fee-row")).toContainText("10 USDT");
    await expect(modal.getByTestId("fill-fee-row")).toContainText("目安");
    await expect(modal.getByText(/売り手の受取（USDT）から差し引かれます/)).toBeVisible();
    await expect(modal.getByTestId("fill-receive")).toContainText("1,000 SCENT");

    // #3: Esc closes the fill modal.
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    // Expensive buy block (5.00 USDT, far ABOVE the reference): SELLING
    // into it is a good deal — warning must not say "paying over market".
    const buyZone = page.getByTestId("zone-buy");
    await buyZone.getByTestId("block-card").first().click();
    await expect(modal).toBeVisible();
    await expect(modal.getByText(/高く買う/)).toHaveCount(0);
    await expect(modal.getByText(/意図した値段か確認/)).toBeVisible();
    // Selling SCENT: the taker pays the fee out of the USDT received.
    // 10 SCENT × 5 = 50 USDT gross, fee 5, receive 45 (estimate).
    await expect(modal.getByTestId("fill-receive-gross")).toContainText("50 USDT");
    await expect(modal.getByTestId("fill-fee-row")).toContainText("5 USDT");
    await expect(modal.getByTestId("fill-receive")).toContainText("45 USDT");
    await expect(modal.getByText("自分の注文は約定できません")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/2-buy-block-no-wallet.png` });
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });

  test("390px: the filter row wraps without sideways scrolling", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/trade?pair=SCENT-USDT");
    await expect(page.getByTestId("zone-sell").getByTestId("block-card")).toHaveCount(2);
    await page.screenshot({ path: `${SHOTS}/3-390-toolbar.png` });

    const toolbar = page.getByTestId("block-toolbar");
    const { scrollWidth, clientWidth } = await toolbar.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    // All three controls fully inside the viewport.
    for (const ctl of [
      page.getByLabel("並び順"),
      page.getByLabel("最低枚数"),
      page.getByText("相場から±30%以上を隠す"),
    ]) {
      const box = await ctl.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    // And the page itself never scrolls sideways.
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(docOverflow).toBeLessThanOrEqual(0);
  });
});
