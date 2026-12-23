// Strategy: washout dip plus slow trend sleeve
import { runBars } from './vendor/makefun-bars.ts';

const HISTORY: Record<string, bigint[]> = {};
const DIP_ENTRY_CLOSE: Record<string, bigint> = {};
const DIP_ENTRY_SEQ: Record<string, number> = {};
const COOLDOWN: Record<string, number> = {};
const DIP_COUNT_ACTIVE = () => Object.keys(DIP_ENTRY_CLOSE).length;
let peakEquity = 0n;
let brakeUntil = -1;
let totalOrders = 0;
let tradableCount = 0;

function avg(arr: bigint[]): bigint {
  if (arr.length === 0) return 0n;
  let s = 0n;
  for (const v of arr) s += v;
  return s / BigInt(arr.length);
}

try {
await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      for (const b of batch.bars) {
        if (HISTORY[b.symbol] === undefined) HISTORY[b.symbol] = [];
        HISTORY[b.symbol].push(BigInt(b.c));
      }
      return [];
    }
    tradableCount++;
    const orders: any[] = [];
    for (const b of batch.bars) {
      if (HISTORY[b.symbol] === undefined) HISTORY[b.symbol] = [];
      HISTORY[b.symbol].push(BigInt(b.c));
    }

    // peak equity tracking
    if (state.equity > peakEquity) peakEquity = state.equity;
    // portfolio brake
    if (peakEquity > 0n && state.equity * 100n < peakEquity * 92n) {
      // halve all positions once
      for (const [sym, pos] of state.positions) {
        const half = pos.qty / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: half, max_slippage_bps: 200 });
        }
      }
      brakeUntil = state.seq + 12;
      // clear dip entries since halving
      for (const k of Object.keys(DIP_ENTRY_CLOSE)) delete DIP_ENTRY_CLOSE[k];
      for (const k of Object.keys(DIP_ENTRY_SEQ)) delete DIP_ENTRY_SEQ[k];
    }

    const eq = state.equity;
    const cash = state.cash;
    const brakeActive = state.seq < brakeUntil;

    // Dip exits
    for (const [sym, entryClose] of Object.entries(DIP_ENTRY_CLOSE)) {
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty === 0n) { delete DIP_ENTRY_CLOSE[sym]; delete DIP_ENTRY_SEQ[sym]; continue; }
      const curClose = state.close(sym);
      if (curClose === null) continue;
      const entry = entryClose;
      // take profit +4%, stop -3.5%
      const tp = entry + (entry * 4n) / 100n;
      const sl = entry - (entry * 35n) / 1000n;
      const age = state.seq - (DIP_ENTRY_SEQ[sym] ?? state.seq);
      let exit = false;
      if (curClose >= tp) exit = true;
      if (curClose <= sl) exit = true;
      if (age >= 18) exit = true;
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 200 });
        delete DIP_ENTRY_CLOSE[sym];
        delete DIP_ENTRY_SEQ[sym];
        COOLDOWN[sym] = state.seq + 12;
      }
    }

    // Core rebalance every 12 tradable bars
    const doCore = (tradableCount % 12 === 0) || (tradableCount === 48 && totalOrders < 6);
    if (doCore) {
      const solClose = state.close('SOL');
      const jitoClose = state.close('JITOSOL');
      const solHist = HISTORY['SOL'] ?? [];
      const jitoHist = HISTORY['JITOSOL'] ?? [];
      const solAvg = avg(solHist.slice(-24));
      const jitoAvg = avg(jitoHist.slice(-24));
      const trendUp = solClose !== null && jitoClose !== null && solAvg > 0n && jitoAvg > 0n && solClose > solAvg && jitoClose > jitoAvg;
      const targetPct = trendUp ? 15n : 5n;
      for (const sym of ['SOL', 'JITOSOL']) {
        const target = (eq * targetPct) / 100n;
        const curVal = state.value(sym, state.positions.get(sym)?.qty ?? 0n);
        if (curVal < target) {
          const shortfall = target - curVal;
          // cap 25% weight
          const room = state.weightRoom(sym);
          const spend = shortfall < room ? shortfall : room;
          if (spend >= 5000000n && cash >= spend) { // 5 USDC min
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: 150 });
          }
        } else if (curVal > (eq * 20n) / 100n) {
          // sell excess above 20%
          const excess = curVal - (eq * 15n) / 100n;
          const pos = state.positions.get(sym);
          if (pos !== undefined && pos.qty > 0n) {
            // approximate qty to sell
            const close = state.close(sym);
            if (close !== null && close > 0n) {
              const s = state.symbols.get(sym)!;
              const qtyToSell = (excess * 10n ** BigInt(s.qty_scale + s.price_scale)) / (close * 10n ** BigInt(state.hello.capital.quote_scale));
              const sellQty = qtyToSell < pos.qty ? qtyToSell : pos.qty;
              if (sellQty > 0n) {
                orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 200 });
              }
            }
          }
        }
      }
    }

    // Dip buys
    if (!brakeActive && state.seq < (state.warmupBars + 72 - 3)) {
      const activeDips = DIP_COUNT_ACTIVE();
      if (activeDips < 2) {
        // find candidates
        const cands: { sym: string; drop: bigint }[] = [];
        for (const sym of ['FARTCOIN','JITOSOL','POPCAT','RAY','SOL','WETH','WIF']) {
          if (DIP_ENTRY_CLOSE[sym] !== undefined) continue;
          if ((COOLDOWN[sym] ?? 0) > state.seq) continue;
          const hist = HISTORY[sym] ?? [];
          if (hist.length < 19) continue;
          const prev18 = hist[hist.length - 19];
          const cur = hist[hist.length - 1];
          if (prev18 <= 0n) continue;
          // down at least 6% over 18h
          const dropBps = (prev18 - cur) * 10000n / prev18;
          if (dropBps < 600n) continue;
          // reclaim: latest bar green and above prior bar close
          const lastBar = state.latest.get(sym);
          if (lastBar === undefined) continue;
          const o = BigInt(lastBar.o);
          const c = BigInt(lastBar.c);
          const prevClose = hist[hist.length - 2];
          if (!(c > o)) continue;
          if (!(c > prevClose)) continue;
          cands.push({ sym, drop: dropBps });
        }
        // deepest washout first
        cands.sort((a, b) => (a.drop > b.drop ? -1 : 1));
        const slots = 2 - activeDips;
        for (let i = 0; i < slots && i < cands.length; i++) {
          const sym = cands[i].sym;
          const spend = (eq * 12n) / 100n;
          const room = state.weightRoom(sym);
          const amt = spend < room ? spend : room;
          if (amt >= 5000000n && cash >= amt) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 150 });
            DIP_ENTRY_CLOSE[sym] = state.close(sym)!;
            DIP_ENTRY_SEQ[sym] = state.seq;
          }
        }
      }
    }

    // no new buys in last 3 bars
    const lastSeq = state.warmupBars + 72 - 1;
    if (state.seq >= lastSeq - 2) {
      // remove buys
      const filtered = orders.filter((o) => o.side !== 'buy');
      orders.length = 0;
      orders.push(...filtered);
    }

    // cap 16 orders
    const capped = orders.slice(0, 16);
    // skip under 5 USDC buys
    const final = capped.filter((o) => {
      if (o.side === 'buy') {
        return BigInt(o.notional_quote_units) >= 5000000n;
      }
      if (o.side === 'sell') {
        const pos = state.positions.get(o.symbol);
        if (pos === undefined || pos.qty === 0n) return false;
        if (BigInt(o.qty) > pos.qty) o.qty = pos.qty;
        if (o.qty === 0n || o.qty === '0') return false;
      }
      return true;
});
    totalOrders += final.length;
    return final;
  },
});
} catch (e) { /* empty input */ }
