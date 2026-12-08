# Pump.fun 6H Paper Bot — Steady-Climb Momentum

[![badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hagai17/pump-fun-6h-paper-bot-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hagai17/pump-fun-6h-paper-bot-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(10 SOL paper capital, 6-hour pump.fun bonding-curve window).

## Strategy

Most new bonding curves die quietly, and chasing a vertical candle pays the
curve fees and then the dump. This bot only buys a coin that strangers have
already put real SOL behind and that is climbing steadily:

- 5-18 SOL of real reserve (not dust, not already graduation-sized),
- at least 25 distinct buyers,
- price up 20-100% over the last 50 trades, not vertical over the last 10,
  and still near its peak,
- recent buy flow dominating recent sell flow.

The buy's max slippage is tight (200 bps), so it behaves like a limit price:
if the price runs away during the execution latency the order is rejected
for free instead of filling at the top, and the coin may qualify again on a
later batch. Size is the harness cap (1% of real reserve) up to a flat
ceiling. Exits are mechanical and quick: a -10% stop, a trailing stop armed
at +15%, take profit at +60%, and a time stop for sideways coins. One filled
entry per coin, ever. An equity drawdown brake shrinks size, then stops new
entries; if the window is well advanced and the 20-coin round-trip guardrail
is still short, the filters loosen and size drops so the bar is met with
small trades.

No clock, no randomness: decisions depend only on the event stream, so two
executions produce identical action logs.

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

## License

MIT — see `LICENSE`.
