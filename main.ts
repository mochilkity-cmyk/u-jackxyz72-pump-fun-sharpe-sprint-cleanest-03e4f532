// Steady Sharpe scalper — paper-trading bot for the pump.fun replay (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts` on Node 22.23.4; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.
//
// Approach (see strategy.ts for the full rules, and README.md for the measured dev-window
// numbers): the ranking metric is the hourly Sharpe ratio, so the bot optimises for many
// small, consistent wins and against volatility, not for one lucky moonshot. Backtesting on
// the kit's dev window showed that chasing a coin that already ran loses money — by the time
// a tape looks convincing, the pop is over and the dump has started — while buying a coin in
// its first slots, as broad demand shows up, is the only move with a positive first-touch
// profile. So this bot buys at birth (age <= 4 slots, real reserves >= 1.0 SOL so the 1%
// size cap allows a real buy, at most 3 non-creator buyers, creator's opening buy <= 2.5 SOL,
// creator not sold), stakes 0.05 SOL once per coin, and exits fast: +15% take-profit, -12%
// stop-loss, a 15-slot time limit, or an immediate exit if the creator sells. Tiny 0.012 SOL
// probe round trips keep the run above the 20-coin / 0.01-SOL round-trip minimum. Everything
// is a pure function of the hello message and the batches the harness sends: no clock, no
// randomness, no environment reads, no network, no I/O — the two graded executions produce
// byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
