/**
 * Fill-size maths shared by FillModal and its unit tests.
 *
 * All values are token base units (wei-style bigint). Nothing here touches
 * the network.
 */

/** Wei-exact mirror of ScentDexV6._proportionalTakerAmount (r6). */
export function proportionalTakerAmount(
  fillMaker: bigint,
  makerAmount: bigint,
  takerAmount: bigint,
  filledMaker: bigint,
  filledTaker: bigint,
): bigint {
  const remainingTakerQuota =
    takerAmount > filledTaker ? takerAmount - filledTaker : 0n;
  if (filledMaker + fillMaker === makerAmount) return remainingTakerQuota;
  const rawCeil = (fillMaker * takerAmount + makerAmount - 1n) / makerAmount;
  return rawCeil > remainingTakerQuota ? remainingTakerQuota : rawCeil;
}

export type FillAmounts = {
  /** fillMakerAmount for fillOrder(): what the taker receives. */
  fillMaker: bigint | null;
  /** What the contract will pull from the taker. */
  fillTaker: bigint | null;
  error: "range" | "tooSmall" | null;
};

type OrderAmounts = {
  makerAmount: bigint;
  takerAmount: bigint;
  filledMaker: bigint;
  filledTaker: bigint;
};

/**
 * Most the taker can GIVE on this order right now: the exact final-fill
 * payment (takerAmount − filledTaker). This is the "All" amount when the
 * fill size is entered in the taker's own token.
 */
export function remainingTakerGive(o: OrderAmounts): bigint {
  return o.takerAmount > o.filledTaker ? o.takerAmount - o.filledTaker : 0n;
}

/**
 * Block market, filling a BUY block (Alex 2026-12-23): the taker types how
 * much BASE (SCENT) they want to sell — the order's takerToken — and we
 * derive the contract's fillMakerAmount (quote the taker receives).
 *
 * Guarantees (unit-tested):
 *   - fillTaker ≤ give        — the taker never pays more SCENT than typed
 *   - fillMaker ≤ remaining   — never more than the block still holds
 *   - fillMaker × takerAmount ≤ give × makerAmount
 *                             — never more quote than the block's price
 *                               allows for what was given
 *   - give == remainingTakerGive → a full fill (fillMaker = remaining), so
 *     "All" never leaves dust behind
 */
export function fillFromTakerGive(o: OrderAmounts, give: bigint): FillAmounts {
  const { makerAmount, takerAmount, filledMaker, filledTaker } = o;
  const none = { fillMaker: null, fillTaker: null };
  if (makerAmount === 0n || takerAmount === 0n) return { ...none, error: null };
  const remainingMaker = makerAmount > filledMaker ? makerAmount - filledMaker : 0n;
  if (remainingMaker === 0n) return { ...none, error: null };
  const maxGive = remainingTakerGive(o);
  if (give <= 0n || give > maxGive) return { ...none, error: "range" };

  let fillMaker: bigint;
  if (give === maxGive) {
    fillMaker = remainingMaker;
  } else {
    fillMaker = (give * makerAmount) / takerAmount; // floor
    // Reaching the full remainder would switch the contract to the
    // final-fill branch and charge the whole remaining quota (> give).
    if (fillMaker >= remainingMaker) fillMaker = remainingMaker - 1n;
  }
  if (fillMaker <= 0n) return { ...none, error: "tooSmall" };

  const fillTaker = proportionalTakerAmount(
    fillMaker,
    makerAmount,
    takerAmount,
    filledMaker,
    filledTaker,
  );
  if (fillTaker === 0n || fillTaker > give) return { ...none, error: "tooSmall" };
  return { fillMaker, fillTaker, error: null };
}
