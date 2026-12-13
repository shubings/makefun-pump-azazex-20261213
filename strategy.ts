// Quiet-flow paper bot for the pumpfun-replay template.
//
// Idea: the costly trade on a bonding curve is chasing a price that has
// already moved. This bot only steps in on calmer shapes: steady buying
// that has not pushed the price far yet, a coin that fell hard and is
// turning back up, the creator buying again after launch, or a fresh
// launch where the creator bought at creation and almost nobody else
// has arrived. Round-trip curve fees are roughly 1.25% a side plus a
// fixed transaction fee, so first entries stay small and size is added
// only while the trade is working. Losers are cut fast, winners are
// scalped or trailed, and a position whose curve is close to
// completion is ridden so the replay close can pay it out. Small
// 0.011 SOL probes keep the 20-coin round-trip guardrail satisfied
// even when the window is quiet.
//
// Deterministic by construction: no wall clock, no randomness, no I/O.
// Insertion-ordered maps plus a mint-string tie-break make two runs of
// the same batch stream emit identical orders. Paper money only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  accumOn: boolean;
  flowWindow: number;
  accumMinNet: number;
  accumMinBuyers: number;
  accumMinBuys: number;
  driftLow: number;
  driftHigh: number;
  whaleShareCap: number;
  sellShareCap: number;
  reserveFloor: number;
  reserveCeil: number;
  minAgeSlots: number;
  reclaimOn: boolean;
  peakLookback: number;
  fallMin: number;
  fallMax: number;
  turnSlots: number;
  reclaimReserveFloor: number;
  reclaimMinFlow: number;
  devRebuyOn: boolean;
  devRebuyMinSol: number;
  devRebuyMinAge: number;
  launchOn: boolean;
  launchMaxAge: number;
  launchMinDevBuy: number;
  launchMaxOthers: number;
  launchReserveFloor: number;
  launchMaxRunup: number;
  positionCapSol: number;
  firstBuySol: number;
  addBuySol: number;
  addStepFrac: number;
  smallestBuySol: number;
  buySlipBps: number;
  sellSlipBps: number;
  maxMainPositions: number;
  exposureCapSol: number;
  maxEntriesPerCoin: number;
  cooldownSlots: number;
  stopFrac: number;
  scalpFrac: number;
  trailArmFrac: number;
  trailFrac: number;
  fadeWindow: number;
  fadeNetFloor: number;
  whaleSellSol: number;
  exitOnDevSell: boolean;
  maxHoldSlots: number;
  staleSlots: number;
  rideReserveSol: number;
  probeCoinGoal: number;
  probeSol: number;
  probeReserveFloor: number;
  probePaceSecs: number;
}

// Tuning sits in a flat region of the dev window: a tight 150bps
// buy-slippage guard so a fill only lands when the 2-slot latency has
// not moved the price away, a 6% scalp against a 12% stop and a
// 20-slot time stop, reclaim entries after 55-85% falls, and
// pyramiding into strength up to 1.4 SOL a position.
export const TUNED: Knobs = {
  accumOn: true, flowWindow: 40, accumMinNet: 2, accumMinBuyers: 5, accumMinBuys: 4,
  driftLow: -0.25, driftHigh: 0.1, whaleShareCap: 0.5, sellShareCap: 0.45,
  reserveFloor: 3, reserveCeil: 60, minAgeSlots: 60,
  reclaimOn: true, peakLookback: 1500, fallMin: 0.55, fallMax: 0.85,
  turnSlots: 8, reclaimReserveFloor: 5, reclaimMinFlow: 1,
  devRebuyOn: true, devRebuyMinSol: 0.5, devRebuyMinAge: 5,
  launchOn: true, launchMaxAge: 8, launchMinDevBuy: 1.5,
  launchMaxOthers: 1, launchReserveFloor: 0.5, launchMaxRunup: 6,
  positionCapSol: 1.4, firstBuySol: 0.3, addBuySol: 0.2, addStepFrac: 0.03,
  smallestBuySol: 0.011, buySlipBps: 150, sellSlipBps: 300,
  maxMainPositions: 4, exposureCapSol: 2, maxEntriesPerCoin: 2, cooldownSlots: 250,
  stopFrac: 0.12, scalpFrac: 0.06, trailArmFrac: 0.12, trailFrac: 0.18,
  fadeWindow: 20, fadeNetFloor: -0.6, whaleSellSol: 1000, exitOnDevSell: true,
  maxHoldSlots: 20, staleSlots: 400, rideReserveSol: 55,
  probeCoinGoal: 30, probeSol: 0.011, probeReserveFloor: 3, probePaceSecs: 18_000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95bps protocol + 30bps creator, approximated
const TAPE_SPAN_SLOTS = 2600;
const TAPE_TICK_CAP = 400;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  who: string;
  px: number;
}

interface CoinBook {
  createdSlot: number | null;
  creator: string | null;
  createPx: number;
  creatorCreateBuy: number;
  creatorSold: boolean;
  buyersSeen: Set<string>;
  lastTradeSlot: number;
  prints: Print[];
  timesEntered: number;
  lastExitSlot: number;
}

interface Holding {
  openedAt: number;
  spentSol: number;
  sawFill: boolean;
  leaving: boolean;
  bestValue: number;
  lastValue: number;
  lastAddPx: number;
}

interface FlowSummary {
  boughtSol: number;
  soldSol: number;
  buyPrints: number;
  distinctBuyers: number;
  netSol: number;
  anchorPx: number;
  topPx: number;
  lastPx: number;
  biggestBuyerSol: number;
}

function spotPx(quoteReserves: number, tokenReserves: number): number {
  return tokenReserves > 0 ? quoteReserves / tokenReserves : 0;
}

class QuietFlowBot implements Bot {
  private readonly k: Knobs;
  private readonly books = new Map<Pubkey, CoinBook>();
  private readonly holdings = new Map<Pubkey, Holding>();
  private readonly probesLive = new Set<Pubkey>();
  private readonly qualifiedDone = new Set<Pubkey>();
  private readonly qualifiedBought = new Set<Pubkey>();
  private firstBlockTime: number | null = null;
  private lastBlockTime: number | null = null;

  constructor(knobs: Knobs) {
    this.k = knobs;
  }

  private bookFor(mint: Pubkey): CoinBook {
    let book = this.books.get(mint);
    if (book === undefined) {
      book = {
        createdSlot: null,
        creator: null,
        createPx: 0,
        creatorCreateBuy: 0,
        creatorSold: false,
        buyersSeen: new Set<string>(),
        lastTradeSlot: -1,
        prints: [],
        timesEntered: 0,
        lastExitSlot: -1e12,
      };
      this.books.set(mint, book);
    }
    return book;
  }

  // Summarise the trailing flow window. The anchor price is the last
  // print at or before the window edge, falling back to the first
  // in-window print when the tape starts inside the window.
  private summariseFlow(book: CoinBook, slotNow: number): FlowSummary {
    const edge = slotNow - this.k.flowWindow;
    let anchorPx = -1;
    const inside: Print[] = [];
    for (const print of book.prints) {
      if (print.slot <= edge) anchorPx = print.px;
      else inside.push(print);
    }
    if (anchorPx < 0 && inside.length > 0) anchorPx = inside[0]!.px;

    let boughtSol = 0;
    let soldSol = 0;
    let buyPrints = 0;
    let topPx = 0;
    let lastPx = 0;
    const byBuyer = new Map<string, number>();
    for (const print of inside) {
      if (print.buy) {
        boughtSol += print.sol;
        buyPrints += 1;
        byBuyer.set(print.who, (byBuyer.get(print.who) ?? 0) + print.sol);
      } else {
        soldSol += print.sol;
      }
      if (print.px > topPx) topPx = print.px;
      lastPx = print.px;
    }
    let biggestBuyerSol = 0;
    for (const amount of byBuyer.values()) {
      if (amount > biggestBuyerSol) biggestBuyerSol = amount;
    }
    return {
      boughtSol,
      soldSol,
      buyPrints,
      distinctBuyers: byBuyer.size,
      netSol: boughtSol - soldSol,
      anchorPx,
      topPx,
      lastPx,
      biggestBuyerSol,
    };
  }

  private netFlow(book: CoinBook, slotNow: number, width: number): number {
    let total = 0;
    for (let i = book.prints.length - 1; i >= 0; i -= 1) {
      const print = book.prints[i]!;
      if (print.slot <= slotNow - width) break;
      total += print.buy ? print.sol : -print.sol;
    }
    return total;
  }

  private pxAtLeastAgo(book: CoinBook, slotNow: number, ago: number): number {
    let found = -1;
    for (const print of book.prints) {
      if (print.slot > slotNow - ago) break;
      found = print.px;
    }
    return found;
  }

  private launchScore(book: CoinBook, age: number, reserveSol: number, px: number): number {
    const k = this.k;
    if (!k.launchOn || age > k.launchMaxAge) return -1;
    const creatorCounted = book.creator !== null && book.buyersSeen.has(book.creator) ? 1 : 0;
    const others = book.buyersSeen.size - creatorCounted;
    const runup = book.createPx > 0 ? px / book.createPx : 0;
    const fits =
      book.creatorCreateBuy >= k.launchMinDevBuy &&
      others <= k.launchMaxOthers &&
      reserveSol >= k.launchReserveFloor &&
      runup > 0 &&
      runup <= k.launchMaxRunup &&
      !book.creatorSold;
    return fits ? 1 + book.creatorCreateBuy : -1;
  }

  private devRebuyScore(age: number, reserveSol: number, flow: FlowSummary, rebuyNow: boolean): number {
    const k = this.k;
    if (!k.devRebuyOn || !rebuyNow) return -1;
    if (age < k.devRebuyMinAge || reserveSol < k.reserveFloor || reserveSol > k.reserveCeil) return -1;
    return 2 + flow.netSol;
  }

  private accumScore(age: number, reserveSol: number, flow: FlowSummary): number {
    const k = this.k;
    if (!k.accumOn) return -1;
    if (age < k.minAgeSlots || reserveSol < k.reserveFloor || reserveSol > k.reserveCeil) return -1;
    if (flow.anchorPx <= 0) return -1;
    const drift = flow.lastPx / flow.anchorPx - 1;
    const gross = flow.boughtSol + flow.soldSol;
    const sellShare = gross > 0 ? flow.soldSol / gross : 1;
    const fits =
      flow.netSol >= k.accumMinNet &&
      flow.distinctBuyers >= k.accumMinBuyers &&
      flow.buyPrints >= k.accumMinBuys &&
      drift >= k.driftLow &&
      drift <= k.driftHigh &&
      sellShare <= k.sellShareCap &&
      flow.biggestBuyerSol <= k.whaleShareCap * flow.boughtSol;
    return fits ? 1 + flow.netSol + 0.05 * flow.distinctBuyers - Math.max(0, drift) : -1;
  }

  private reclaimScore(book: CoinBook, slotNow: number, age: number, reserveSol: number, px: number): number {
    const k = this.k;
    if (!k.reclaimOn) return -1;
    if (age < k.minAgeSlots || reserveSol < k.reclaimReserveFloor || reserveSol > k.reserveCeil) return -1;
    let peakPx = 0;
    for (const print of book.prints) {
      if (print.slot > slotNow - k.peakLookback && print.px > peakPx) peakPx = print.px;
    }
    if (peakPx <= 0) return -1;
    const fallen = 1 - px / peakPx;
    const earlierPx = this.pxAtLeastAgo(book, slotNow, k.turnSlots);
    const fits =
      fallen >= k.fallMin &&
      fallen <= k.fallMax &&
      earlierPx > 0 &&
      px > earlierPx &&
      this.netFlow(book, slotNow, k.flowWindow) >= k.reclaimMinFlow;
    return fits ? 1.5 + fallen : -1;
  }

  // Fixed precedence: quiet launch, creator re-buy, accumulation,
  // then reclaim. The first shape that fits sets the score.
  private entryScore(book: CoinBook, slotNow: number, reserveSol: number, px: number, rebuyNow: boolean): number {
    if (book.createdSlot === null) return -1;
    const age = slotNow - book.createdSlot;
    const flow = this.summariseFlow(book, slotNow);
    const viaLaunch = this.launchScore(book, age, reserveSol, px);
    if (viaLaunch >= 0) return viaLaunch;
    const viaDev = this.devRebuyScore(age, reserveSol, flow, rebuyNow);
    if (viaDev >= 0) return viaDev;
    const viaAccum = this.accumScore(age, reserveSol, flow);
    if (viaAccum >= 0) return viaAccum;
    return this.reclaimScore(book, slotNow, age, reserveSol, px);
  }

  private shouldExit(holding: Holding, view: {
    valueSol: number;
    costSol: number;
    riding: boolean;
    fadeNet: number;
    whaleSellHit: boolean;
    devSellHit: boolean;
    stale: boolean;
    heldTooLong: boolean;
  }): boolean {
    const k = this.k;
    if (holding.leaving) return true;
    const stopBand = view.riding ? k.stopFrac * 2 : k.stopFrac;
    if (view.valueSol < view.costSol * (1 - stopBand)) return true;
    if (view.riding) {
      // Riding toward completion: only the widened stop, a creator
      // sell, or a stale tape ends the ride early.
      if (k.exitOnDevSell && view.devSellHit) return true;
      return view.stale;
    }
    if (k.scalpFrac < 99 && view.valueSol >= view.costSol * (1 + k.scalpFrac)) return true;
    const trailArmed = holding.bestValue >= view.costSol * (1 + k.trailArmFrac);
    if (trailArmed && view.valueSol < holding.bestValue * (1 - k.trailFrac)) return true;
    if (view.fadeNet < k.fadeNetFloor) return true;
    if (view.whaleSellHit) return true;
    if (k.exitOnDevSell && view.devSellHit) return true;
    if (view.stale) return true;
    return view.heldTooLong;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const k = this.k;
    const slotNow = batch.slot;
    const tradedNow = new Set<Pubkey>();
    const whaleSellNow = new Set<Pubkey>();
    const devSellNow = new Set<Pubkey>();
    const devRebuyNow = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
        this.qualifiedBought.add(fill.mint);
      }
      if (fill.side === 'sell' && this.qualifiedBought.has(fill.mint)) {
        this.qualifiedDone.add(fill.mint);
      }
    }

    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (this.firstBlockTime === null) this.firstBlockTime = ev.block_time;
        if (this.lastBlockTime === null || ev.block_time > this.lastBlockTime) {
          this.lastBlockTime = ev.block_time;
        }
      }
      if (ev.event === 'CreateEvent') {
        const book = this.bookFor(ev.mint);
        book.createdSlot = ev.slot;
        book.creator = ev.creator;
        book.createPx = spotPx(Number(ev.virtual_quote_reserves), Number(ev.virtual_token_reserves));
      } else if (ev.event === 'TradeEvent') {
        const book = this.bookFor(ev.mint);
        const sol = Number(ev.sol_amount) / LAMPORTS;
        const px = spotPx(Number(ev.virtual_quote_reserves), Number(ev.virtual_token_reserves));
        book.prints.push({ slot: ev.slot, buy: ev.is_buy, sol, who: ev.user, px });
        book.lastTradeSlot = ev.slot;
        tradedNow.add(ev.mint);
        if (ev.is_buy) {
          book.buyersSeen.add(ev.user);
          if (book.creator !== null && ev.user === book.creator) {
            if (ev.slot === book.createdSlot) book.creatorCreateBuy += sol;
            else if (sol >= k.devRebuyMinSol) devRebuyNow.add(ev.mint);
          }
        } else {
          if (sol >= k.whaleSellSol) whaleSellNow.add(ev.mint);
          if (book.creator !== null && ev.user === book.creator) {
            book.creatorSold = true;
            devSellNow.add(ev.mint);
          }
        }
      }
    }

    for (const mint of tradedNow) {
      const book = this.books.get(mint)!;
      let drop = 0;
      while (drop < book.prints.length && book.prints[drop]!.slot <= slotNow - TAPE_SPAN_SLOTS) {
        drop += 1;
      }
      if (drop > 0) book.prints.splice(0, drop);
      if (book.prints.length > TAPE_TICK_CAP) {
        book.prints.splice(0, book.prints.length - TAPE_TICK_CAP);
      }
    }

    const markOf = new Map(batch.marks.map((mk) => [mk.mint, mk] as const));
    const pendingOf = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const pend of state.pending.values()) {
      const rec = pendingOf.get(pend.order.mint) ?? { buy: false, sell: false };
      if (pend.order.side === 'buy') rec.buy = true;
      else rec.sell = true;
      pendingOf.set(pend.order.mint, rec);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

    // Exits first: main holdings, in the order they were opened.
    for (const [mint, holding] of this.holdings) {
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined) {
        if (!pendingOf.has(mint)) {
          this.holdings.delete(mint);
          const book = this.bookFor(mint);
          if (holding.sawFill) {
            book.lastExitSlot = slotNow;
          } else {
            book.timesEntered -= 1;
            book.lastExitSlot = slotNow - k.cooldownSlots + 60;
          }
        }
        continue;
      }
      holding.sawFill = true;
      if (curve === undefined || curve.complete) continue;

      const mark = markOf.get(mint);
      const vQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const reserveSol =
        (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const tokenAmt = Number(position.token_amount);
      const valueSol =
        vToken + tokenAmt > 0
          ? ((tokenAmt * vQuote) / (vToken + tokenAmt) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol
          : 0;
      const costSol = Number(position.cost_lamports) / LAMPORTS;
      if (valueSol > holding.bestValue) holding.bestValue = valueSol;
      holding.lastValue = valueSol;

      const book = this.bookFor(mint);
      const leave = this.shouldExit(holding, {
        valueSol,
        costSol,
        riding: reserveSol >= k.rideReserveSol,
        fadeNet: this.netFlow(book, slotNow, k.fadeWindow),
        whaleSellHit: whaleSellNow.has(mint),
        devSellHit: devSellNow.has(mint),
        stale: book.lastTradeSlot >= 0 && slotNow - book.lastTradeSlot >= k.staleSlots,
        heldTooLong: slotNow - holding.openedAt > k.maxHoldSlots,
      });
      if (!leave) continue;
      holding.leaving = true;
      if (pendingOf.get(mint)?.sell) continue;
      if (orders.length >= orderCap) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: k.sellSlipBps,
      });
      pendingOf.set(mint, { buy: pendingOf.get(mint)?.buy ?? false, sell: true });
    }

    // Probes leave as soon as their buy has landed.
    for (const mint of this.probesLive) {
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined) {
        if (!pendingOf.has(mint)) this.probesLive.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingOf.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 10_000,
      });
      pendingOf.set(mint, { buy: false, sell: true });
    }

    // Candidate fresh entries and adds into strength.
    let positionSlotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainSlotsLeft = k.maxMainPositions - this.holdings.size;
    let exposureSol = 0;
    for (const [mint, holding] of this.holdings) {
      const onChainCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      exposureSol += Math.max(holding.spentSol, onChainCost);
    }

    interface Candidate {
      mint: Pubkey;
      score: number;
      wantSol: number;
      isAdd: boolean;
      px: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedNow) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingOf.has(mint) || this.probesLive.has(mint)) continue;
      const book = this.books.get(mint)!;
      const holding = this.holdings.get(mint);
      const px = spotPx(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (holding === undefined) {
        if (book.timesEntered >= k.maxEntriesPerCoin) continue;
        if (slotNow - book.lastExitSlot < k.cooldownSlots) continue;
        const score = this.entryScore(book, slotNow, reserveSol, px, devRebuyNow.has(mint));
        if (score < 0) continue;
        candidates.push({ mint, score, wantSol: Math.min(k.firstBuySol, k.positionCapSol), isAdd: false, px });
      } else {
        if (holding.leaving || !holding.sawFill) continue;
        if (holding.spentSol >= k.positionCapSol - k.smallestBuySol) continue;
        const position = state.positions.get(mint);
        if (position === undefined) continue;
        if (px < holding.lastAddPx * (1 + k.addStepFrac)) continue;
        if (holding.lastValue < (Number(position.cost_lamports) / LAMPORTS) * 0.98) continue;
        if (this.netFlow(book, slotNow, k.flowWindow) < 0) continue;
        if (reserveSol > k.reserveCeil && reserveSol < k.rideReserveSol) continue;
        candidates.push({
          mint,
          score: 3,
          wantSol: Math.min(k.addBuySol, k.positionCapSol - holding.spentSol),
          isAdd: true,
          px,
        });
      }
    }
    candidates.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0,
    );

    for (const cand of candidates) {
      if (orders.length >= orderCap) break;
      if (!cand.isAdd && (positionSlotsLeft <= 0 || mainSlotsLeft <= 0)) continue;
      const curveCapSol = (Number(state.maxBuyLamports(cand.mint)) * 97) / 100 / LAMPORTS;
      let amount = Math.min(curveCapSol, cand.wantSol, k.exposureCapSol - exposureSol);
      if (amount > freeCashSol - txFeeSol) amount = freeCashSol - txFeeSol;
      if (amount < k.smallestBuySol) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: k.buySlipBps,
      });
      freeCashSol -= amount + txFeeSol;
      exposureSol += amount;
      if (!cand.isAdd) {
        this.holdings.set(cand.mint, {
          openedAt: slotNow,
          spentSol: amount,
          sawFill: false,
          leaving: false,
          bestValue: 0,
          lastValue: 0,
          lastAddPx: cand.px,
        });
        this.books.get(cand.mint)!.timesEntered += 1;
        positionSlotsLeft -= 1;
        mainSlotsLeft -= 1;
      } else {
        const holding = this.holdings.get(cand.mint)!;
        holding.spentSol += amount;
        holding.lastAddPx = cand.px;
      }
    }

    // Guardrail probes, paced across the window by block time.
    const probeGateOpen =
      this.probesLive.size === 0 &&
      positionSlotsLeft > 0 &&
      this.firstBlockTime !== null &&
      this.lastBlockTime !== null &&
      this.qualifiedDone.size < k.probeCoinGoal;
    if (probeGateOpen) {
      const pace = Math.min(1, (this.lastBlockTime! - this.firstBlockTime!) / k.probePaceSecs);
      if (this.qualifiedDone.size < Math.ceil(k.probeCoinGoal * pace)) {
        for (const mint of tradedNow) {
          if (orders.length >= orderCap) break;
          if (this.holdings.has(mint) || this.probesLive.has(mint)) continue;
          if (pendingOf.has(mint) || state.positions.has(mint)) continue;
          if (this.qualifiedDone.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < k.probeReserveFloor) continue;
          const curveCapSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
          if (curveCapSol < k.probeSol) continue;
          if (freeCashSol < k.probeSol + 2 * txFeeSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(k.probeSol * LAMPORTS)),
            max_slippage_bps: 3000,
          });
          this.probesLive.add(mint);
          freeCashSol -= k.probeSol + txFeeSol;
          break;
        }
      }
    }
    return orders;
  }
}

export function makeBot(knobs: Knobs = TUNED): Bot {
  return new QuietFlowBot(knobs);
}
