# stocks-race-24h-20261202-0400
[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/waz5211/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/waz5211/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Patient Tide is a slow session bot for the make.fun tokenized-stocks race: it scales into NVDAX, QQQX, SPYX and TSLAX in eight tranches over the first six hours of the window, gates its late tranches on a 144-bar EMA trend filter, cuts any position 150 bps under its cost (with a 120-bar re-buy cooldown) and an equity circuit breaker at 400 bps under peak, then scales out across 20:00–21:00 UTC so it is flat overnight.

## Run it

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout and needs nothing but Node 22:

```
node main.ts
```

Grade it locally against the dev window with the kit CLI (from the unpacked kit directory):

```
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
