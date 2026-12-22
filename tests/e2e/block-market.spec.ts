import { expect, test, type APIRequestContext } from "@playwright/test";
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
 * Block market (SCENT pairs, Alex 2026-12-23).
 *
 * Seeds real-signed SCENT/JPYC orders (throwaway hardhat keys, in-memory
 * book — see playwright.config.ts) on chain 1, then checks:
 *  - SCENT/JPYC renders sell / buy zones of cards (no order book heading)
 *  - sellers cheapest-first, buyers highest-first, best-price chip
 *  - a card opens the existing FillModal, with quick-size buttons
 *  - "Post my block" opens the existing PlaceOrder form in a modal
 *  - the 390px layout switches zones with the side switch
 *  - SDT/WETH keeps the classic order book
 *
 * Screenshots go to test-results/block-market/ for human review.
 */

const MAKERS = [
  privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", // hardhat #1
  ),
  privateKeyToAccount(
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", // hardhat #2
  ),
];
const CHAIN = 1;
const DEX = SCENTDEX_V5_ADDRESS[CHAIN] as Address;
const SCENT = TOKENS.find((t) => t.symbol === "SCENT")!.addresses[CHAIN] as Address;
const JPYC = TOKENS.find((t) => t.symbol === "JPYC")!.addresses[CHAIN] as Address;
const SHOTS = "test-results/block-market";

async function postScentJpyc(
  request: APIRequestContext,
  makerIdx: number,
  side: "sell" | "buy",
  scent: string,
  unitPrice: number,
) {
  const maker = MAKERS[makerIdx];
  const scentWei = parseUnits(scent, 18);
  const jpycWei = parseUnits(String(Number(scent) * unitPrice), 18);
  const isSell = side === "sell";
  const order: Order = {
    maker: maker.address,
    makerToken: isSell ? SCENT : JPYC,
    takerToken: isSell ? JPYC : SCENT,
    makerAmount: isSell ? scentWei : jpycWei,
    takerAmount: isSell ? jpycWei : scentWei,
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
      pair: "SCENT/JPYC",
      chainId: CHAIN,
      permitSingle: serialisePermitSingle(permitSingle),
      permitSignature,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
}

test.describe.serial("block market", () => {
  test.beforeAll(async ({ request }) => {
    await postScentJpyc(request, 0, "sell", "1000", 200);
    await postScentJpyc(request, 1, "sell", "250", 205);
    await postScentJpyc(request, 0, "sell", "20", 500);
    await postScentJpyc(request, 1, "buy", "40", 195);
    await postScentJpyc(request, 0, "buy", "300", 190);
    await postScentJpyc(request, 1, "buy", "10", 180);
  });

  test.beforeEach(async ({ context }) => {
    await blockExternalNetwork(context);
  });

  test("SCENT/JPYC shows blocks instead of the order book (desktop)", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto("/trade?pair=SCENT-JPYC");

    const sellZone = page.getByTestId("zone-sell");
    const buyZone = page.getByTestId("zone-buy");
    await expect(sellZone.getByTestId("block-card")).toHaveCount(3);
    await expect(buyZone.getByTestId("block-card")).toHaveCount(3);
    await expect(page.getByRole("heading", { name: "板情報" })).toHaveCount(0);

    // Sellers cheapest first, buyers highest first.
    const sellText = await sellZone.getByTestId("block-card").allInnerTexts();
    expect(sellText[0]).toContain("200");
    expect(sellText[2]).toContain("500");
    const buyText = await buyZone.getByTestId("block-card").allInnerTexts();
    expect(buyText[0]).toContain("195");
    expect(buyText[2]).toContain("180");
    await expect(sellZone.getByText("★ 一番いい値段")).toHaveCount(1);
    await expect(buyZone.getByText("★ 一番いい値段")).toHaveCount(1);

    await page.screenshot({ path: `${SHOTS}/scent-jpyc-desktop.png`, fullPage: true });

    // Filter: need at least 100 SCENT → sellers 1000 & 250 remain.
    await page.getByLabel("最低枚数").fill("100");
    await expect(sellZone.getByTestId("block-card")).toHaveCount(2);
    await page.getByLabel("最低枚数").fill("");

    // Card → existing FillModal with quick sizes.
    await sellZone.getByTestId("block-card").first().click();
    // Sell block → "何枚買う？" in SCENT.
    await expect(page.getByLabel("何枚買う？")).toHaveValue("1000");
    await expect(page.getByText("1 SCENT = 200 JPYC")).toBeVisible();
    await page.getByRole("button", { name: "50%" }).click();
    await expect(page.getByLabel("何枚買う？")).toHaveValue("500");
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-fill-modal.png` });
    await page.getByLabel("close").click();

    // Buy block (40 SCENT @ 195) → "何枚売る？" in SCENT, JPYC received.
    await buyZone.getByTestId("block-card").first().click();
    const sellQty = page.getByLabel("何枚売る？");
    await expect(sellQty).toHaveValue("40");
    await expect(page.getByText("1 SCENT = 195 JPYC")).toBeVisible();
    await page.getByRole("button", { name: "25%" }).click();
    await expect(sellQty).toHaveValue("10");
    await expect(page.getByText("1,950 JPYC")).toBeVisible(); // received
    await expect(page.locator("div.fixed").getByText("10 SCENT", { exact: true })).toBeVisible(); // paid
    await sellQty.fill("41");
    await expect(page.getByText(/0 より大きく 40 SCENT 以下の枚数/)).toBeVisible();
    await sellQty.fill("12.5");
    await expect(page.getByText("2,437.5 JPYC")).toBeVisible();
    await expect(page.getByText("残りは場に残ります")).toBeVisible();
    await expect(page.getByText(/板/)).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-fill-buy-block.png` });
    await page.getByLabel("close").click();

    // Post my block → buy side is "price + how many SCENT", with preview.
    await page.getByRole("button", { name: /自分のブロックを出す/ }).click();
    const dialog = page.getByRole("dialog", { name: "自分のブロックを出す" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "SCENT を買う" }).click();
    await expect(dialog.getByText("SCENT を何枚買いたい？")).toBeVisible();
    const inputs = dialog.locator("input[inputmode='decimal']");
    await inputs.nth(0).fill("30");
    await inputs.nth(1).fill("100");
    const preview = dialog.getByTestId("post-preview");
    await expect(preview).toContainText("30 SCENT");
    await expect(preview).toContainText("3,000 JPYC");
    await expect(preview).toContainText("買いたい枚数");
    await expect(dialog.getByText("全部約定したときの支払額")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-post-modal.png` });
    // Crossing warning talks about the field, not the order book.
    await inputs.nth(1).fill("250");
    await expect(dialog.getByText(/場で一番安い売り手/)).toBeVisible();
    await expect(page.getByText(/板/)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "自分のブロックを出す" })).toHaveCount(0);
  });

  test("SCENT/JPYC at 390px switches zones", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/trade?pair=SCENT-JPYC");
    await expect(page.getByTestId("zone-sell").getByTestId("block-card")).toHaveCount(3);
    await expect(page.getByTestId("zone-buy")).toBeHidden();
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-390-buy-side.png`, fullPage: true });
    await page.getByRole("button", { name: "SCENT を売りたい" }).click();
    await expect(page.getByTestId("zone-sell")).toBeHidden();
    await expect(page.getByTestId("zone-buy").getByTestId("block-card")).toHaveCount(3);
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-390-sell-side.png`, fullPage: true });
    // After the cookie banner is answered, the floating post button shows.
    await page.getByRole("button", { name: "必須のみ" }).dispatchEvent("click");
    const post = page.getByRole("button", { name: /自分のブロックを出す/ });
    await expect(post).toBeInViewport();
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-390-viewport.png` });
    await page.getByTestId("zone-buy").getByTestId("block-card").first().click();
    await expect(page.getByLabel("何枚売る？")).toHaveValue("40");
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-390-fill-modal.png` });
    await page.getByLabel("close").click();
    await post.click();
    await expect(page.getByRole("dialog", { name: "自分のブロックを出す" })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/scent-jpyc-390-post-modal.png` });
  });

  test("SCENT/USDT is a block market too (empty state)", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/trade?pair=SCENT-USDT");
    await expect(page.getByTestId("zone-sell")).toBeVisible();
    await expect(page.getByText("条件に合う売り手はいません。")).toBeVisible();
    await expect(page.getByRole("heading", { name: "板情報" })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/scent-usdt-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${SHOTS}/scent-usdt-390.png`, fullPage: true });
  });

  test("SDT/WETH keeps the classic order book", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/trade?pair=SDT-WETH");
    await expect(page.getByRole("heading", { name: "板情報" })).toBeVisible();
    await expect(page.getByTestId("zone-sell")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/sdt-weth-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${SHOTS}/sdt-weth-390.png`, fullPage: true });
  });
});
