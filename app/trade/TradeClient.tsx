"use client";

import { ActiveOffers } from "@/app/components/ActiveOffers";
import { BlockMarket } from "@/app/components/BlockMarket";
import { BottomTabs } from "@/app/components/BottomTabs";
import { OnboardingBanner } from "@/app/components/OnboardingBanner";
import { OrderBook } from "@/app/components/OrderBook";
import { PairTabs, usePair } from "@/app/components/PairTabs";
import { PlaceOrder } from "@/app/components/PlaceOrder";
import { RecentTrades } from "@/app/components/RecentTrades";
import { StandingAllowanceBanner } from "@/app/components/StandingAllowanceBanner";
import { StatsBar } from "@/app/components/StatsBar";
import { LocaleProvider } from "@/lib/locale-context";
import { isBlockMarketPair } from "@/lib/tokens";
import { type SupportedLocale } from "@/lib/i18n";

export function TradeClient({ initialLocale }: { initialLocale: SupportedLocale }) {
  const [pair, setPair] = usePair();

  return (
    <LocaleProvider locale={initialLocale}>
      <div className="max-w-[1440px] mx-auto">
        <PairTabs active={pair} onChange={setPair} />
        <StatsBar pair={pair} />
        <StandingAllowanceBanner />
        <OnboardingBanner />

        {isBlockMarketPair(pair) ? (
          // SCENT pairs (Alex 2026-12-23): block market replaces the order
          // book, the side panel form, the trade column and Active Offers.
          <BlockMarket key={`${pair.base}/${pair.quote}`} pair={pair} />
        ) : (
          <>
            <div className="grid grid-cols-1 lg:grid-cols-[1.4fr_1fr_1fr] gap-3 px-3 sm:px-6 py-3 sm:py-4">
              <OrderBook pair={pair} />
              <PlaceOrder pair={pair} />
              <RecentTrades pair={pair} />
            </div>

            <ActiveOffers pair={pair} />
          </>
        )}

        <div className="px-3 sm:px-6 pb-6 sm:pb-8">
          <BottomTabs pair={pair} />
        </div>
      </div>
    </LocaleProvider>
  );
}
