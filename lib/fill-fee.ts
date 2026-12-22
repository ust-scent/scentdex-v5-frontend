/**
 * What the fill modal shows about the protocol fee (Alex 2026-12-23).
 *
 * Mirrors ScentDexV6._protocolFee / previewFee exactly:
 *   Case A — pair feeSide == order.makerToken (the MAKER sells the fee-side
 *            token, e.g. a SCENT sell block): fee = fillTaker × bps, in the
 *            takerToken, carved out of what the MAKER receives. The taker
 *            receives the full fillMaker and pays exactly fillTaker.
 *   Case B — pair feeSide == order.takerToken (the TAKER sells the fee-side
 *            token, e.g. selling SCENT into a buy block): fee = fillMaker ×
 *            bps, in the makerToken, carved out of what the TAKER receives.
 *
 * The exact on-chain value (previewFee) is used once it is available. Until
 * then — or when no RPC answers — the same formula runs on the order's own
 * signed feeSide / feeBps, which fillOrder requires to equal the live pair
 * config (FeeSideMismatch / FeeBpsMismatch), and the view is flagged as an
 * estimate. A previewFee of (0, address(0)) means "not fillable right now"
 * (paused / cancelled / expired / sized wrong), not "free": it also falls
 * back to the estimate so the receive line is never overstated.
 *
 * Pure bigint maths, no network.
 */

export type FillFeeView = {
  /** "onchain" = previewFee result; "estimate" = order fee fields. */
  source: "onchain" | "estimate";
  /**
   * Who bears the fee. "taker" → it reduces what the taker receives
   * (feeToken = makerToken). "maker" → it comes out of the maker's
   * proceeds (feeToken = takerToken); the taker's numbers are unchanged.
   */
  payer: "taker" | "maker" | "none";
  feeAmount: bigint;
  /** What the taker receives before the fee (= fillMaker). */
  grossReceive: bigint;
  /** What the taker actually receives. Never above the contract's payout. */
  netReceive: bigint;
};

const BPS = 10_000n;

export function fillFeeView(args: {
  fillMaker: bigint;
  fillTaker: bigint;
  makerToken: string;
  takerToken: string;
  /** The order's signed fee fields (= live pair config at fill time). */
  orderFeeSide: string;
  orderFeeBps: number;
  /** previewFee result when the read succeeded, else undefined. */
  preview?: readonly [bigint, string] | undefined;
}): FillFeeView {
  const maker = args.makerToken.toLowerCase();
  const taker = args.takerToken.toLowerCase();
  const gross = args.fillMaker;

  if (args.preview) {
    const [fee, token] = args.preview;
    const t = token.toLowerCase();
    if (fee > 0n && t === maker) {
      return {
        source: "onchain",
        payer: "taker",
        feeAmount: fee,
        grossReceive: gross,
        netReceive: gross > fee ? gross - fee : 0n,
      };
    }
    if (fee > 0n && t === taker) {
      return {
        source: "onchain",
        payer: "maker",
        feeAmount: fee,
        grossReceive: gross,
        netReceive: gross,
      };
    }
    // (0, address(0)): no fee figure from the chain — fall through.
  }

  const side = args.orderFeeSide.toLowerCase();
  const bps = BigInt(args.orderFeeBps);
  if (bps > 0n && side === maker) {
    return {
      source: "estimate",
      payer: "maker",
      feeAmount: (args.fillTaker * bps) / BPS,
      grossReceive: gross,
      netReceive: gross,
    };
  }
  if (bps > 0n && side === taker) {
    const fee = (gross * bps) / BPS;
    return {
      source: "estimate",
      payer: "taker",
      feeAmount: fee,
      grossReceive: gross,
      netReceive: gross - fee,
    };
  }
  return {
    source: "estimate",
    payer: "none",
    feeAmount: 0n,
    grossReceive: gross,
    netReceive: gross,
  };
}
