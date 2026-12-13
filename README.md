# pump-replay-momentum

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kijanginova88/pump-replay-momentum/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kijanginova88/pump-replay-momentum/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A two-sleeve paper-trading bot for the pumpfun-replay/v2 harness, built from analysis of the kit's dev window: most coins bleed, a few run to completion, and fees punish churn. The late sleeve buys coins already holding >=25 SOL real reserve, up 2.5-12x from launch and still near their peak, with stakes capped at 0.35 SOL; the early sleeve takes tiny 0.05 SOL positions in young coins that just gathered >=2 SOL from several buyers, at most 2 at a time. Entries are paced to one per sleeve per ~21 minutes. Exits are mechanical: a -10% hard stop-loss, a trailing stop armed at +35% that sells on a 25% fall from peak, stale-position time stops, and banking at 4x. One round trip per coin, deterministic, no network, paper money only.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=thr15azb&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
