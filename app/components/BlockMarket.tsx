"use client";

/**
 * Block market — the SCENT-pair trade screen (Alex 2026-12-23).
 *
 * Replaces the price-ladder order book for SCENT/JPYC and SCENT/USDT only
 * (see `isBlockMarketPair`). Every open order is one card ("block"):
 *   - sellers on one side, cheapest first; buyers on the other, highest first
 *   - each block shows unit price, remaining quantity, remaining total,
 *     maker, age, time left, "best price" chip and a taken-so-far bar
 *   - clicking someone else's block opens the existing FillModal (partial
 *     fills, previewFee disclosure, ±30% deviation ack — all unchanged)
 *   - clicking your own block opens a manage dialog with the existing
 *     cancel controls (on-chain cancel / hide from board only)
 *   - "Post my block" opens the existing PlaceOrder form in a modal
 *     (crossing warning, ±30% deviation warning + hold-to-sign unchanged)
 *
 * Data, fillability filtering and price maths are the same as OrderBook:
 * this is a presentation change only — no contract, API or DB change.
 */

import { CancelButton } from "@/app/components/BottomTabs";
import { FillModal, type FillOrder } from "@/app/components/FillModal";
import { PlaceOrder, type ExpiryChoice } from "@/app/components/PlaceOrder";
import { formatTokenTotal } from "@/lib/format-amount";
import { formatPrice } from "@/lib/format-price";
import { useFillEvents } from "@/lib/hooks/useFillEvents";
import { classifyCancelRate, useMakerStats } from "@/lib/hooks/useMakerStats";
import { useOrderFillability } from "@/lib/hooks/useOrderFillability";
import { useTradeHistory } from "@/lib/hooks/useTradeHistory";
import { useTranslator } from "@/lib/locale-context";
import {
  deviationWarning,
  referencePrice,
  type DeviationWarning,
} from "@/lib/price-deviation";
import {
  TOKENS,
  displayDecimalsFor,
  symbolLabel,
  type Pair,
} from "@/lib/tokens";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { formatUnits, type Address } from "viem";
import { useAccount, useChainId } from "wagmi";

type ApiOrder = FillOrder;
type Side = "sell" | "buy";
type SortKey = "best" | "qty" | "new";
type T = ReturnType<typeof useTranslator>;

type Block = {
  apiOrder: ApiOrder;
  side: Side;
  /** Quote per 1 base, from the order's FULL amounts (constant under fills). */
  price: number;
  /** Base still takeable. */
  remaining: number;
  /** Quote value still resting, in the quote token's smallest unit. */
  remainingQuote: bigint;
  /** 0–100, share of the order already taken. */
  takenPct: number;
  createdAtMs: number;
  expiryMs: number;
  maker: Address;
};

const POLL_MS = 3000;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const EXPIRY_SECONDS: Record<ExpiryChoice, number> = {
  "1d": 86_400,
  "1w": 7 * 86_400,
  "1mo": 30 * 86_400,
  "1y": 365 * 86_400,
};
/** Placeholder order for the post-form preview card (never filled/sent). */
const PREVIEW_ORDER = {
  orderHash: "0x",
  pair: "",
  chainId: 0,
  status: "open",
  filledMakerAmount: "0",
  filledTakerAmount: "0",
  createdAt: 0,
  signature: "0x",
  order: {
    maker: ZERO_ADDRESS,
    makerToken: ZERO_ADDRESS,
    takerToken: ZERO_ADDRESS,
    makerAmount: "0",
    takerAmount: "0",
    expiry: "0",
    nonce: "0",
    salt: "0x",
    feeSide: ZERO_ADDRESS,
    feeBps: 0,
  },
} as const satisfies ApiOrder;

export function BlockMarket({ pair }: { pair: Pair }) {
  const t = useTranslator();
  const chainId = useChainId();
  const { address: account } = useAccount();
  const lowerAccount = account?.toLowerCase();

  const [orders, setOrders] = useState<ApiOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);
  const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);

  const [selected, setSelected] = useState<ApiOrder | null>(null);
  const [ownSelected, setOwnSelected] = useState<Block | null>(null);
  const [postSide, setPostSide] = useState<Side | null>(null);

  const [sort, setSort] = useState<SortKey>("best");
  const [minQty, setMinQty] = useState("");
  const [hideFar, setHideFar] = useState(false);
  // Mobile only: which zone is visible. "sell" zone = people selling, i.e.
  // the zone you use when YOU want to buy.
  const [mobileZone, setMobileZone] = useState<Side>("sell");
  const [now, setNow] = useState(() => Date.now());

  const pairKey = `${pair.base}/${pair.quote}`;
  const baseLabel = symbolLabel(pair.base);
  const quoteLabel = symbolLabel(pair.quote);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    async function fetchOnce() {
      try {
        const params = new URLSearchParams({ pair: pairKey });
        const res = await fetch(`/api/orders?${params.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as { orders: ApiOrder[] };
        if (cancelled) return;
        setOrders(data.orders);
      } catch {
        // Transient network failure — keep the last board, retry next tick.
      } finally {
        if (!cancelled) {
          setLoading(false);
          timer = setTimeout(fetchOnce, POLL_MS);
        }
      }
    }
    fetchOnce();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pairKey, refreshTick]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);

  // Same rule as OrderBook: hide blocks whose maker can no longer pay
  // (balance / Permit2 allowance dropped), except the viewer's own.
  const fillability = useOrderFillability(orders);
  const fillableOrders = useMemo(
    () =>
      orders.filter((o) => {
        if (fillability.status[o.orderHash] !== "unfillable") return true;
        return Boolean(
          lowerAccount && o.order.maker.toLowerCase() === lowerAccount,
        );
      }),
    [orders, fillability.status, lowerAccount],
  );
  const ownUnfillable = useMemo(() => {
    if (!lowerAccount) return 0;
    return orders.filter(
      (o) =>
        o.order.maker.toLowerCase() === lowerAccount &&
        fillability.status[o.orderHash] === "unfillable",
    ).length;
  }, [orders, fillability.status, lowerAccount]);
  const othersHidden = Math.max(fillability.unfillableCount - ownUnfillable, 0);

  const blocks = useMemo(
    () => deriveBlocks(fillableOrders, pair, chainId),
    [fillableOrders, pair, chainId],
  );

  const isOwn = useCallback(
    (b: Block) =>
      Boolean(lowerAccount) && b.maker.toLowerCase() === lowerAccount,
    [lowerAccount],
  );

  // Best prices exclude the viewer's own blocks (same rule as deriveBestPrices:
  // your own liquidity is not "the market" for you).
  const { bestAsk, bestBid } = useMemo(() => {
    let ask: number | null = null;
    let bid: number | null = null;
    for (const b of blocks) {
      if (isOwn(b)) continue;
      if (b.side === "sell") ask = ask === null ? b.price : Math.min(ask, b.price);
      else bid = bid === null ? b.price : Math.max(bid, b.price);
    }
    return { bestAsk: ask, bestBid: bid };
  }, [blocks, isOwn]);

  const stats = useFillEvents(pair);
  const ref = referencePrice(stats.latestPrice, bestBid, bestAsk);

  const makers = useMemo(
    () => Array.from(new Set(blocks.map((b) => b.maker))),
    [blocks],
  );
  const { stats: makerStats } = useMakerStats(makers);

  const minQtyN = Number(minQty.replace(/[,\s]/g, ""));
  const zoneList = (side: Side) => {
    let list = blocks.filter((b) => b.side === side);
    if (Number.isFinite(minQtyN) && minQtyN > 0) {
      list = list.filter((b) => b.remaining >= minQtyN || isOwn(b));
    }
    if (hideFar && ref) {
      list = list.filter(
        (b) => isOwn(b) || deviationWarning(b.price, ref.price) === null,
      );
    }
    return [...list].sort((a, b) => {
      if (sort === "qty") return b.remaining - a.remaining;
      if (sort === "new") return b.createdAtMs - a.createdAtMs;
      return side === "sell" ? a.price - b.price : b.price - a.price;
    });
  };

  const quoteToken = TOKENS.find((tok) => tok.symbol === pair.quote);
  const quoteDecimals = quoteToken?.decimals ?? 18;
  const quoteFraction = displayDecimalsFor(pair.quote);

  const renderZone = (side: Side) => {
    const all = blocks.filter((b) => b.side === side);
    const list = zoneList(side);
    const totalQty = all.reduce((acc, b) => acc + b.remaining, 0);
    const isSell = side === "sell";
    return (
      <div
        className={`${mobileZone === side ? "" : "hidden"} md:block bg-bg-soft border border-line rounded-xl overflow-hidden`}
        data-testid={`zone-${side}`}
      >
        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-1 md:gap-3 px-4 py-3 border-b border-line">
          <div>
            <h2 className="text-[15px] font-medium flex items-center gap-2">
              <SidePill side={side} t={t} />
              {t(isSell ? "blockMarket.zone.sellTitle" : "blockMarket.zone.buyTitle").replace(
                "{base}",
                baseLabel,
              )}
            </h2>
            <p className="text-[12px] text-fg-faint mt-1">
              {t(isSell ? "blockMarket.zone.sellHint" : "blockMarket.zone.buyHint").replace(
                "{base}",
                baseLabel,
              )}
            </p>
          </div>
          <div className="text-[11px] text-fg-faint font-mono whitespace-nowrap md:pt-1">
            {t("blockMarket.zone.count")
              .replace("{n}", String(all.length))
              .replace("{qty}", fmtQty(totalQty))
              .replace("{base}", baseLabel)}
          </div>
        </div>
        {list.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-fg-faint">
            {loading ? (
              t("activeOffers.button.loading")
            ) : (
              <>
                <div>
                  {t(isSell ? "blockMarket.empty.sellers" : "blockMarket.empty.buyers")}
                </div>
                <div className="mt-1">{t("blockMarket.empty.cta")}</div>
              </>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2 md:gap-2.5 p-2.5 md:p-3.5">
            {list.map((b) => {
              const own = isOwn(b);
              const best =
                !own &&
                ((b.side === "sell" && b.price === bestAsk) ||
                  (b.side === "buy" && b.price === bestBid));
              const r = makerStats[b.maker.toLowerCase()]?.cancelRate;
              return (
                <BlockCard
                  key={b.apiOrder.orderHash}
                  block={b}
                  pair={pair}
                  own={own}
                  best={best}
                  deviation={ref ? deviationWarning(b.price, ref.price) : null}
                  cancelsOften={classifyCancelRate(r) !== "ok"}
                  totalText={formatTokenTotal(b.remainingQuote, quoteDecimals, quoteFraction)}
                  now={now}
                  t={t}
                  onClick={() => (own ? setOwnSelected(b) : setSelected(b.apiOrder))}
                />
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="pb-24 md:pb-6">
      {/* Market summary: the two prices a newcomer needs before picking. */}
      <div className="grid grid-cols-3 gap-px mx-3 sm:mx-6 mt-3 bg-line border border-line rounded-xl overflow-hidden">
        <SummaryCell
          label={t("blockMarket.stats.cheapestSeller")}
          value={bestAsk !== null ? formatPrice(bestAsk) : "—"}
          unit={quoteLabel}
          tone="sell"
        />
        <SummaryCell
          label={t("blockMarket.stats.highestBuyer")}
          value={bestBid !== null ? formatPrice(bestBid) : "—"}
          unit={quoteLabel}
          tone="buy"
        />
        <SummaryCell
          label={t("blockMarket.stats.blocks")}
          value={String(blocks.length)}
        />
      </div>

      {/* Toolbar: sort / filters / post. Wraps on every width so all three
          controls stay on screen at 390px (no sideways swipe; Alex
          2026-12-23). The post button is fixed-position on mobile. */}
      <div
        data-testid="block-toolbar"
        className="flex flex-wrap items-center gap-2 px-3 sm:px-6 pt-3"
      >
        <label className="flex shrink-0 items-center gap-2 h-9 px-2.5 rounded-lg border border-line bg-bg-soft text-[12px] text-fg-dim">
          {t("blockMarket.sort.label")}
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            className="bg-transparent outline-none text-[13px] text-fg"
          >
            <option className="bg-bg-elev" value="best">
              {t("blockMarket.sort.best")}
            </option>
            <option className="bg-bg-elev" value="qty">
              {t("blockMarket.sort.qty")}
            </option>
            <option className="bg-bg-elev" value="new">
              {t("blockMarket.sort.new")}
            </option>
          </select>
        </label>
        <label className="flex shrink-0 items-center gap-2 h-9 px-2.5 rounded-lg border border-line bg-bg-soft text-[12px] text-fg-dim whitespace-nowrap">
          {t("blockMarket.filter.minQty")}
          <input
            value={minQty}
            onChange={(e) => setMinQty(e.target.value)}
            inputMode="decimal"
            placeholder={t("blockMarket.filter.minQtyAny")}
            aria-label={t("blockMarket.filter.minQty")}
            className="w-14 md:w-20 bg-transparent outline-none font-mono text-[13px] text-fg placeholder:text-fg-faint"
          />
          {baseLabel}
        </label>
        <label className="flex shrink-0 items-center gap-2 h-9 px-2.5 rounded-lg border border-line bg-bg-soft text-[12px] text-fg-dim whitespace-nowrap cursor-pointer">
          <input
            type="checkbox"
            checked={hideFar}
            onChange={(e) => setHideFar(e.target.checked)}
            className="accent-amber-500"
          />
          {t("blockMarket.filter.hideFar")}
        </label>
        <div className="hidden md:block flex-1" />
        <button
          type="button"
          onClick={() => setPostSide(mobileZone === "buy" ? "sell" : "buy")}
          className="fixed right-4 bottom-5 z-40 h-[52px] px-5 rounded-full md:static md:h-10 md:rounded-[10px] md:px-[18px] shrink-0 bg-accent text-[#1a1205] font-semibold text-[14px] flex items-center gap-2 shadow-[0_10px_30px_rgba(0,0,0,.5),0_0_0_1px_rgba(245,158,11,.4)] md:shadow-[0_6px_24px_rgba(245,158,11,.18)] hover:brightness-110"
        >
          <span className="text-[18px] leading-none">＋</span>
          {t("blockMarket.post")}
        </button>
      </div>

      {/* Mobile: which side do you want? */}
      <div className="md:hidden flex mx-3 mt-3 p-1 rounded-xl border border-line bg-bg-soft">
        <button
          type="button"
          onClick={() => setMobileZone("sell")}
          className={`flex-1 py-2.5 rounded-[9px] text-[14px] ${
            mobileZone === "sell" ? "bg-buy-soft text-buy" : "text-fg-dim"
          }`}
        >
          {t("blockMarket.side.wantBuy").replace("{base}", baseLabel)}
        </button>
        <button
          type="button"
          onClick={() => setMobileZone("buy")}
          className={`flex-1 py-2.5 rounded-[9px] text-[14px] ${
            mobileZone === "buy" ? "bg-sell-soft text-sell" : "text-fg-dim"
          }`}
        >
          {t("blockMarket.side.wantSell").replace("{base}", baseLabel)}
        </button>
      </div>

      {/* The field */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-3 md:gap-4 px-3 sm:px-6 pt-3">
        {renderZone("sell")}
        {renderZone("buy")}
      </section>

      {othersHidden > 0 ? (
        <div
          className="mx-3 sm:mx-6 mt-2 text-[11px] text-fg-faint flex items-center gap-1.5"
          title={t("trade.orderBook.hiddenTooltip")}
        >
          <span aria-hidden="true">⚠</span>
          <span>
            {t("trade.orderBook.hidden")
              .replace("{count}", String(othersHidden))
              .replace("{orders}", othersHidden === 1 ? "order" : "orders")}
          </span>
        </div>
      ) : null}

      <RecentMatches pair={pair} />

      <FillModal
        open={selected !== null}
        order={selected}
        onClose={() => setSelected(null)}
        onFilled={refresh}
      />

      {ownSelected ? (
        <Dialog title={t("blockMarket.own.title")} onClose={() => setOwnSelected(null)}>
          <div className="flex justify-center py-1">
            <div className="w-[200px] pointer-events-none">
              <BlockCard
                block={ownSelected}
                pair={pair}
                own
                best={false}
                deviation={null}
                cancelsOften={false}
                totalText={formatTokenTotal(
                  ownSelected.remainingQuote,
                  quoteDecimals,
                  quoteFraction,
                )}
                now={now}
                t={t}
                onClick={() => undefined}
              />
            </div>
          </div>
          <p className="text-[12px] text-fg-dim leading-relaxed">
            {t("blockMarket.own.body").replace(
              "{exp}",
              new Date(ownSelected.expiryMs).toLocaleString(),
            )}
          </p>
          <CancelButton
            order={ownSelected.apiOrder}
            block
            onChanged={() => {
              setOwnSelected(null);
              refresh();
            }}
          />
        </Dialog>
      ) : null}

      {postSide ? (
        <Dialog title={t("blockMarket.post.title")} onClose={() => setPostSide(null)}>
          <PlaceOrder
            key={`${pairKey}-${postSide}`}
            pair={pair}
            initialSide={postSide}
            embedded
            qtyMode
            onPosted={refresh}
            renderPreview={(p) => (
              <div>
                <div className="text-[11px] uppercase tracking-[0.14em] text-fg-faint mb-2">
                  {t("blockMarket.post.previewTitle")}
                </div>
                <div className="flex justify-center" data-testid="post-preview">
                  <div className="w-[200px] pointer-events-none">
                    <BlockCard
                      block={{
                        apiOrder: PREVIEW_ORDER,
                        side: p.side,
                        price: p.price,
                        remaining: p.qty,
                        remainingQuote: p.quoteTotal,
                        takenPct: 0,
                        createdAtMs: now,
                        expiryMs: now + EXPIRY_SECONDS[p.expiry] * 1000,
                        maker: (account ?? ZERO_ADDRESS) as Address,
                      }}
                      pair={pair}
                      own
                      best={false}
                      deviation={null}
                      cancelsOften={false}
                      totalText={formatTokenTotal(p.quoteTotal, quoteDecimals, quoteFraction)}
                      now={now}
                      t={t}
                      onClick={() => undefined}
                    />
                  </div>
                </div>
              </div>
            )}
          />
        </Dialog>
      ) : null}
    </div>
  );
}

function SummaryCell({
  label,
  value,
  unit,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  tone?: Side;
}) {
  const colour = tone === "sell" ? "text-sell" : tone === "buy" ? "text-buy" : "text-fg";
  return (
    <div className="bg-bg-soft px-3 md:px-4 py-2.5">
      <div className="text-[10px] uppercase tracking-[0.1em] md:tracking-[0.14em] leading-snug text-fg-faint break-words">
        {label}
      </div>
      <div className={`mt-1 font-mono tnum text-[15px] md:text-[18px] ${colour}`}>
        {value}
        {unit ? <span className="ml-1 text-[11px] text-fg-faint">{unit}</span> : null}
      </div>
    </div>
  );
}

function SidePill({ side, t }: { side: Side; t: T }) {
  return (
    <span
      className={`text-[10px] tracking-[0.12em] font-semibold px-1.5 py-0.5 rounded-[5px] border ${
        side === "sell"
          ? "text-sell bg-sell-soft border-sell/30"
          : "text-buy bg-buy-soft border-buy/30"
      }`}
    >
      {t(side === "sell" ? "blockMarket.pill.selling" : "blockMarket.pill.buying")}
    </span>
  );
}

function BlockCard({
  block: b,
  pair,
  own,
  best,
  deviation,
  cancelsOften,
  totalText,
  now,
  t,
  onClick,
}: {
  block: Block;
  pair: Pair;
  own: boolean;
  best: boolean;
  deviation: DeviationWarning | null;
  cancelsOften: boolean;
  totalText: string;
  now: number;
  t: T;
  onClick: () => void;
}) {
  const isSell = b.side === "sell";
  const leftPct = Math.max(0, Math.min(100, 100 - b.takenPct));
  const base = symbolLabel(pair.base);
  const quote = symbolLabel(pair.quote);
  const tint = isSell
    ? "bg-[linear-gradient(160deg,rgba(248,113,113,.07),rgba(21,21,31,1)_55%)] hover:border-sell/45"
    : "bg-[linear-gradient(160deg,rgba(74,222,128,.07),rgba(21,21,31,1)_55%)] hover:border-buy/45";
  const border = best ? (isSell ? "border-sell/50" : "border-buy/50") : "border-line";

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="block-card"
      data-side={b.side}
      className={`relative flex flex-col text-left p-3 md:p-3.5 rounded-xl border ${border} ${
        own ? "border-dashed" : ""
      } ${deviation ? "opacity-80" : ""} ${tint} transition-[transform,border-color] hover:-translate-y-0.5 overflow-hidden min-w-0`}
    >
      <div className="flex items-center justify-between gap-1.5">
        <SidePill side={b.side} t={t} />
        <span className="text-[10px] text-fg-faint">{formatAge(now - b.createdAtMs, t)}</span>
      </div>
      <div className="mt-3 text-[11px] text-fg-faint">
        {t("blockMarket.card.unit").replace("{base}", base)}
      </div>
      <div className="mt-0.5 font-mono tnum text-[22px] md:text-[24px] font-medium leading-tight whitespace-nowrap">
        {formatPrice(b.price)}
        <span className="ml-1 text-[12px] text-fg-dim font-normal">{quote}</span>
      </div>
      {/* Label + value wrap onto two lines on a narrow (2-up mobile) card
          instead of truncating the number. */}
      <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-1.5 font-mono tnum text-[13px]">
        <span className="text-[11px] text-fg-faint font-sans">
          {t(isSell ? "blockMarket.card.selling" : "blockMarket.card.buying")}
        </span>
        <span className="ml-auto">
          {fmtQty(b.remaining)} {base}
        </span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-1.5 font-mono tnum text-[12px] text-fg-dim">
        <span className="text-[11px] text-fg-faint font-sans">{t("blockMarket.card.total")}</span>
        <span className="ml-auto">
          {totalText} {quote}
        </span>
      </div>
      <div className="mt-2 h-[3px] rounded bg-white/[0.06] overflow-hidden">
        <i
          className={`block h-full ${isSell ? "bg-sell" : "bg-buy"}`}
          style={{ width: `${leftPct}%` }}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-1 min-h-[18px]">
        {best ? (
          <Chip className="bg-accent-soft text-amber-300">{t("blockMarket.card.best")}</Chip>
        ) : null}
        {deviation ? (
          <Chip className="bg-amber-500/10 text-amber-400">
            {t("blockMarket.card.vsMarket")
              .replace("{sign}", deviation.above ? "+" : "−")
              .replace("{pct}", String(deviation.pct))}
          </Chip>
        ) : null}
        {cancelsOften ? (
          <Chip className="bg-sell/15 text-sell">{t("blockMarket.card.cancelsOften")}</Chip>
        ) : null}
        {b.takenPct >= 1 ? (
          <Chip className="bg-white/[0.05] text-fg-dim">
            {t("blockMarket.card.taken").replace("{pct}", String(Math.round(b.takenPct)))}
          </Chip>
        ) : null}
      </div>
      <div className="mt-auto pt-2.5 flex items-center justify-between gap-1.5">
        <span className="min-w-0 flex flex-col text-[10px] leading-snug text-fg-faint font-mono">
          <span className="truncate">
            {own ? t("blockMarket.card.you") : `${b.maker.slice(0, 6)}…${b.maker.slice(-4)}`}
          </span>
          <span className="truncate">
            {t("blockMarket.card.left").replace("{t}", formatLeft(b.expiryMs - now))}
          </span>
        </span>
        <span
          className={`shrink-0 text-[12px] font-semibold px-2.5 py-1.5 rounded-[7px] ${
            own
              ? "bg-white/[0.08] text-fg-dim"
              : isSell
              ? "bg-sell text-[#1b0606]"
              : "bg-buy text-[#04140a]"
          }`}
        >
          {own
            ? t("blockMarket.card.ctaYours")
            : t(isSell ? "blockMarket.card.ctaBuy" : "blockMarket.card.ctaSell")}
        </span>
      </div>
    </button>
  );
}

function Chip({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded whitespace-nowrap ${className}`}>
      {children}
    </span>
  );
}

function RecentMatches({ pair }: { pair: Pair }) {
  const t = useTranslator();
  const { trades, loading } = useTradeHistory(pair, 12);
  const base = symbolLabel(pair.base);
  return (
    <section className="mx-3 sm:mx-6 mt-4 bg-bg-soft border border-line rounded-xl">
      <div className="flex justify-between items-center px-4 py-3 border-b border-line text-[11px] uppercase tracking-[0.16em] text-fg-faint">
        <span>{t("blockMarket.recent.title")}</span>
        <span className="font-mono tracking-normal">
          {base} / {symbolLabel(pair.quote)}
        </span>
      </div>
      {trades.length === 0 ? (
        <div className="px-4 py-4 text-[12px] text-fg-faint">
          {loading ? t("trade.recentTrades.loading") : t("blockMarket.recent.empty")}
        </div>
      ) : (
        <div className="flex gap-2 px-4 py-3 overflow-x-auto">
          {trades.map((tr) => (
            <div
              key={tr.key}
              className="shrink-0 text-[12px] border border-line rounded-lg px-2.5 py-2 bg-bg-elev"
            >
              <span
                className={`text-[9px] tracking-[0.12em] font-semibold px-1.5 py-0.5 rounded border ${
                  tr.side === "buy"
                    ? "text-buy bg-buy-soft border-buy/30"
                    : "text-sell bg-sell-soft border-sell/30"
                }`}
              >
                {t(tr.side === "buy" ? "blockMarket.recent.bought" : "blockMarket.recent.sold")}
              </span>
              <span className="ml-1.5 font-mono tnum text-[13px]">
                {fmtQty(tr.baseAmount)} {base} @ {formatPrice(tr.price)}
              </span>
              <span className="ml-1.5 text-fg-faint">{formatAge(tr.ageSec * 1000, t)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useTranslator();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // No backdrop-filter on the scrim: it would become the containing block
  // for PlaceOrder's own fixed SignConfirmModal nested inside.
  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/60 md:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full md:max-w-[480px] max-h-[92vh] overflow-y-auto overflow-x-hidden bg-bg-soft border border-line rounded-t-2xl md:rounded-2xl"
      >
        <div className="sticky top-0 z-[1] flex items-center justify-between px-5 py-4 border-b border-line bg-bg-soft">
          <h2 className="text-[14px] font-medium uppercase tracking-[0.14em]">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-fg-faint hover:text-fg text-[22px] leading-none"
            aria-label={t("blockMarket.close")}
          >
            ×
          </button>
        </div>
        <div className="p-5 flex flex-col gap-4 text-[13px]">{children}</div>
      </div>
    </div>
  );
}

function deriveBlocks(orders: ApiOrder[], pair: Pair, chainId: number): Block[] {
  const baseToken = TOKENS.find((tok) => tok.symbol === pair.base);
  const quoteToken = TOKENS.find((tok) => tok.symbol === pair.quote);
  if (!baseToken || !quoteToken) return [];
  const baseAddr = (baseToken.addresses[chainId] ?? "").toLowerCase();
  const quoteAddr = (quoteToken.addresses[chainId] ?? "").toLowerCase();
  const out: Block[] = [];

  for (const o of orders) {
    if (o.status !== "open" && o.status !== "partially-filled") continue;
    const mt = o.order.makerToken.toLowerCase();
    const tt = o.order.takerToken.toLowerCase();
    const makerAmount = BigInt(o.order.makerAmount);
    const takerAmount = BigInt(o.order.takerAmount);
    if (makerAmount === 0n || takerAmount === 0n) continue;

    // Side derivation identical to OrderBook.deriveBook.
    let isSell: boolean;
    if (baseAddr && mt === baseAddr && tt === quoteAddr) isSell = true;
    else if (baseAddr && mt === quoteAddr && tt === baseAddr) isSell = false;
    else if (!baseAddr && !quoteAddr) isSell = o.order.feeSide.toLowerCase() === mt;
    else continue;

    const filledMaker = BigInt(o.filledMakerAmount ?? "0");
    const remainingMaker = makerAmount > filledMaker ? makerAmount - filledMaker : 0n;
    if (remainingMaker === 0n) continue;

    let price: number;
    let remaining: number;
    if (isSell) {
      const fullBase = Number(formatUnits(makerAmount, baseToken.decimals));
      price = Number(formatUnits(takerAmount, quoteToken.decimals)) / fullBase;
      remaining = Number(formatUnits(remainingMaker, baseToken.decimals));
    } else {
      const fullBase = Number(formatUnits(takerAmount, baseToken.decimals));
      price = Number(formatUnits(makerAmount, quoteToken.decimals)) / fullBase;
      const remainingBase = (takerAmount * remainingMaker) / makerAmount;
      remaining = Number(formatUnits(remainingBase, baseToken.decimals));
    }
    if (!Number.isFinite(price) || price <= 0) continue;

    // Quote still resting (bigint, floors — never overstates), as OrderBook.
    const remainingQuote = isSell
      ? (takerAmount * remainingMaker) / makerAmount
      : remainingMaker;
    const takenPct = Number((filledMaker * 10000n) / makerAmount) / 100;

    out.push({
      apiOrder: o,
      side: isSell ? "sell" : "buy",
      price,
      remaining,
      remainingQuote,
      takenPct,
      createdAtMs: o.createdAt * 1000,
      expiryMs: Number(o.order.expiry) * 1000,
      maker: o.order.maker,
    });
  }
  return out;
}

function fmtQty(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatAge(ms: number, t: T): string {
  const seconds = Math.floor(Math.max(ms, 0) / 1000);
  if (seconds < 60) return t("activeOffers.label.ago_just_now");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("activeOffers.label.ago_minutes").replace("{n}", String(minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("activeOffers.label.ago_hours").replace("{n}", String(hours));
  return t("activeOffers.label.ago_days").replace("{n}", String(Math.floor(hours / 24)));
}

/** Compact time-left: 45m / 23h / 6d / 11mo. */
function formatLeft(ms: number): string {
  const min = Math.floor(Math.max(ms, 0) / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 60) return `${d}d`;
  return `${Math.floor(d / 30)}mo`;
}
