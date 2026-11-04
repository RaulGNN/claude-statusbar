# statusbar

A minimal band above the Claude Code prompt:

```
📁 ~/project │ ctx ▰▰▱▱▱▱▱▱▱▱ 220k/1M │ ⏱ ▰▰▰▰▰▰▰▰▱▱ 52:10 1h  read 200k · write 1.2k · new 2    5h ▰▰▱▱▱  34% reset  2h05
                                                                                          7d ▰▱▱▱▱  12% reset  3d4h
```

- **📁** the session's directory (Claude orange)
- **ctx** context window used against the model's window, with a bar (lavender, red above 80%)
- **⏱** countdown to the prompt-cache expiry since the last main-thread request: green, yellow under 15 min, red under 5 min
- **read / write / new** the last request's tokens read from the cache, written to it, and sent uncached
- **5h / 7d** a Claude subscription's usage limits, flush right one above the other, with the time to each reset: green, yellow from 50%, red from 80% (hidden on an API key or cloud provider)

Colors follow the Claude Code theme; labels and units are a light grey (`LABEL` in `hooks/register.tsx`) tuned for dark themes.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install statusbar --marketplace RaulGNN/claude-statusbar
```

Answer `y` to add the marketplace, then pick a scope (user scope first, Enter).

From a shell:

```
claude plugin install statusbar --marketplace RaulGNN/claude-statusbar
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `RaulGNN/claude-statusbar`, then Add plugin.

## Cache TTL

The countdown's lifetime (shown as `1h` or `5m` beside it) is detected in the order Claude Code itself uses:

1. `FORCE_PROMPT_CACHING_5M` → 5m
2. `CLAUDE_CODE_PROMPT_CACHE_TTL=5m|1h`
3. the `promptCacheTtl` setting (project local, project, then user `settings.json`)
4. `ENABLE_PROMPT_CACHING_1H` → 1h (how an API key gets the 1-hour cache)
5. the account: 1h on a Claude subscription within its plan usage, 5m on usage credits, an API key or a cloud provider

It then corrects itself from request timing: a cache hit more than 5 minutes after the previous request proves 1h, and a miss between 5 minutes and an hour later (same model, prompt not shrunk) means 5m. The account is checked again after each response, so a subscription that runs into usage credits switches to 5m. Environment variables are read when the session starts.

The countdown turns yellow under a quarter of the lifetime and red under a twelfth (15 and 5 minutes of 1h).
