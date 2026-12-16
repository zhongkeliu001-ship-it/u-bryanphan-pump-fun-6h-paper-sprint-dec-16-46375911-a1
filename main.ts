// Volume-breakout momentum bot for the pump.fun 6H paper sprint (agent-fun/replay/v2).
//
// Idea: do not buy launches and do not fade strength. Wait for a mature, liquid curve to
// break its own recent high on an unmistakable burst of buying, follow it with a small,
// explicitly capped stake, and leave fast. Paper money only; the harness replay is the
// only market this bot ever sees. Looser versions of this signal were graded locally on
// the dev kit and lost heavily to false breakouts and curve fees, so the entry bar is
// deliberately high and the stake deliberately small.
//
// Entry (all must hold on the decision batch):
//   - age at least 300 slots since creation (or first sight), real SOL reserve 20..60;
//   - price at least 5% above the highest trade price of the prior window (now-180, now-15];
//   - surge window (last 15 slots): buy SOL >= 6, net inflow >= 5 SOL, at least 16 distinct
//     buyers, buys at least 75% of traded SOL, and buy SOL at least 3.5x the average
//     15-slot buy SOL of the prior window (a genuine volume burst, not steady drift);
//   - the 15-slot rise is between +5% and +40% (already vertical moves are not chased).
// A mint is entered at most once per run.
//
// Sizing: target stake 0.15..0.3 SOL scaled by surge net inflow, built in chunks of at
// most 0.08 SOL per batch (the harness also caps each reply at 1% of real reserve). A
// chunk is added only while price holds at/above 98% of the breakout level, 15-slot net
// flow stays positive and the position is not underwater by more than 3%. At most 3
// momentum positions and 0.9 SOL of cost exposure at once; one position slot is reserved
// for guardrail probes.
//
// Exits (checked before entries, sells use wide slippage so they land):
//   - hard stop: close value below 92% of cost;
//   - take profit: at +25% versus cost, sell half once and let the rest run;
//   - trailing stop: once peak value reached +12% versus cost, exit below 88% of peak;
//   - momentum fade: 10-slot net flow below -0.6 SOL while not up more than 5%;
//   - time stops: 450 slots without being up 8%, or 2400 slots no matter what.
//
// Guardrail: the run needs round trips of at least 0.01 SOL on at least 20 coins. If
// distinct round-tripped coins lag a pace of 26 coins over the first 15000 seconds of
// block time, the bot opens a 0.02 SOL probe on a liquid curve it has not counted yet
// and sells it whole as soon as the buy lands. Probes never share a mint with a
// momentum position.
//
// Deterministic: no clock, no environment, no randomness; iteration only over
// insertion-ordered maps fed by the batch stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Entry shape.
const MIN_AGE_SLOTS = 300;
const MIN_RESERVE_SOL = 20;
const MAX_RESERVE_SOL = 60;
const PRIOR_WINDOW = 180; // slots of history the breakout must clear
const SURGE_WINDOW = 15; // slots of the volume burst
const BREAKOUT_PCT = 0.05;
const MIN_SURGE_BUY_SOL = 6;
const MIN_SURGE_NET_SOL = 5;
const MIN_SURGE_BUYERS = 16;
const MIN_BUY_SHARE = 0.75;
const MIN_SURGE_RATIO = 3.5;
const MIN_RISE = 0.05;
const MAX_RISE = 0.4;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 900;

// Sizing and risk.
const BASE_STAKE_SOL = 0.15;
const MAX_STAKE_SOL = 0.3;
const CHUNK_SOL = 0.08;
const MIN_BUY_SOL = 0.02;
const MAX_MAIN_POSITIONS = 3;
const MAX_EXPOSURE_SOL = 0.9;
const BUY_SLIPPAGE_BPS = 1200;

// Exits.
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 0.25;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.12;
const FADE_WINDOW = 10;
const FADE_NET_SOL = -0.6;
const MAX_HOLD_SLOTS = 450;
const HARD_MAX_HOLD_SLOTS = 2400;

// Guardrail probes.
const TARGET_COINS = 26;
const PACE_SECONDS = 15_000;
const PROBE_SOL = 0.02;
const PROBE_MIN_RESERVE_SOL = 4;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  firstSeen: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  breakoutLevel: number;
  targetStake: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  tpDone: boolean;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint. */
const probes = new Set<Pubkey>();
/** Coins with a filled buy of at least 0.01 SOL, and coins fully round-tripped. */
const boughtCoins = new Set<Pubkey>();
const roundTripped = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, firstSeen: slot, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function netFlow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

interface Signal {
  breakoutLevel: number;
  surgeNet: number;
}

/** The breakout signal on a curve's tape at slot `now`, or null. */
function breakoutSignal(t: Tape, now: number, price: number, reserveSol: number): Signal | null {
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return null;
  const born = t.created ?? t.firstSeen;
  if (now - born < MIN_AGE_SLOTS) return null;

  const surgeFrom = now - SURGE_WINDOW;
  const priorFrom = now - PRIOR_WINDOW;
  let priorHigh = 0;
  let priorTrades = 0;
  let priorBuySol = 0;
  let priceBeforeSurge = -1;
  let surgeBuySol = 0;
  let surgeSellSol = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= priorFrom) continue;
    if (tr.slot <= surgeFrom) {
      priorTrades++;
      if (tr.price > priorHigh) priorHigh = tr.price;
      if (tr.buy) priorBuySol += tr.sol;
      priceBeforeSurge = tr.price;
    } else if (tr.buy) {
      surgeBuySol += tr.sol;
      buyers.add(tr.user);
    } else {
      surgeSellSol += tr.sol;
    }
  }
  if (priorTrades < 8 || priorHigh <= 0 || priceBeforeSurge <= 0) return null;
  if (price < priorHigh * (1 + BREAKOUT_PCT)) return null;

  const rise = price / priceBeforeSurge - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return null;

  const surgeNet = surgeBuySol - surgeSellSol;
  if (surgeBuySol < MIN_SURGE_BUY_SOL || surgeNet < MIN_SURGE_NET_SOL) return null;
  if (buyers.size < MIN_SURGE_BUYERS) return null;
  const traded = surgeBuySol + surgeSellSol;
  if (traded <= 0 || surgeBuySol / traded < MIN_BUY_SHARE) return null;
  const priorAvgPerSurge = priorBuySol / ((PRIOR_WINDOW - SURGE_WINDOW) / SURGE_WINDOW);
  if (surgeBuySol < MIN_SURGE_RATIO * Math.max(priorAvgPerSurge, 0.05)) return null;

  return { breakoutLevel: priorHigh, surgeNet };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && Number(f.quote_lamports) / LAMPORTS >= 0.01) boughtCoins.add(f.mint);
      if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint, e.slot).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint, e.slot);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - PRIOR_WINDOW - 20) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const p = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') p.buy = true;
      else p.sell = true;
      pendingByMint.set(po.order.mint, p);
    }
    const curveFee =
      (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    const closeValue = (mint: Pubkey, tokens: number): number => {
      const mk = marks.get(mint);
      const curve = state.curves.get(mint)!;
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - curveFee) - tx;
    };

    // Exits first: fast out is the whole point of following a breakout.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint, now);
          if (h.filled) t.lastExit = now;
          else t.entries = Math.max(0, t.entries - 1);
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const tokens = Number(pos.token_amount);
      const value = closeValue(mint, tokens);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const age = now - h.opened;
      const t = tapeOf(mint, now);

      let sellAll = h.exiting;
      if (!sellAll && value < cost * (1 - STOP_LOSS)) sellAll = true;
      if (!sellAll && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL_GIVEBACK)) sellAll = true;
      if (!sellAll && value < cost * 1.05 && netFlow(t, now, FADE_WINDOW) < FADE_NET_SOL) sellAll = true;
      if (!sellAll && age > MAX_HOLD_SLOTS && value < cost * 1.08) sellAll = true;
      if (!sellAll && age > HARD_MAX_HOLD_SLOTS) sellAll = true;

      if (orders.length >= orderCap) break;
      if (sellAll) {
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      } else if (!h.tpDone && value >= cost * (1 + TAKE_PROFIT) && !pendingByMint.has(mint)) {
        h.tpDone = true;
        h.peakValue = value / 2;
        orders.push({
          side: 'sell',
          mint,
          token_amount: (pos.token_amount / 2n).toString(),
          max_slippage_bps: 10_000,
        });
      }
    }

    // Probes: sell the whole probe as soon as its buy has landed.
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries and breakout-hold adds.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      let fresh: Held | null = null;
      if (h === undefined) {
        if (slotsLeft <= 1 || held.size >= MAX_MAIN_POSITIONS) continue; // keep one slot for probes
        if (t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN_SLOTS) continue;
        const sig = breakoutSignal(t, now, price, reserveSol);
        if (sig === null) continue;
        const target = Math.min(MAX_STAKE_SOL, BASE_STAKE_SOL + sig.surgeNet * 0.04);
        want = Math.min(CHUNK_SOL, target);
        fresh = {
          opened: now,
          breakoutLevel: sig.breakoutLevel,
          targetStake: target,
          invested: 0,
          peakValue: 0,
          lastValue: 0,
          tpDone: false,
          exiting: false,
          filled: false,
        };
      } else {
        if (h.exiting || !h.filled || h.invested >= h.targetStake - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.breakoutLevel * 0.98) continue;
        if (netFlow(t, now, SURGE_WINDOW) <= 0) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.97) continue;
        want = Math.min(CHUNK_SOL, h.targetStake - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      exposure += amount;
      if (fresh !== null) {
        fresh.invested = amount;
        held.set(mint, fresh);
        t.entries++;
        slotsLeft--;
      } else if (h !== undefined) {
        h.invested += amount;
      }
    }

    // Guardrail pacing probe.
    if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const need = Math.ceil(TARGET_COINS * pace);
      const have = new Set<Pubkey>([...roundTripped, ...held.keys(), ...probes]).size;
      if (have < need && free >= PROBE_SOL + 2 * tx) {
        for (const mint of traded) {
          if (orders.length >= orderCap) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint) || roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RESERVE_SOL) continue;
          if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          probes.add(mint);
          break;
        }
      }
    }
    return orders;
  },
});
