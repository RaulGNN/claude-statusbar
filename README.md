# statusbar

A minimal band above the Claude Code prompt:

```
📁 ~/project(⎇ main*) │ Sonnet 5.5 · medium │ ctx ██░░░░░░░░ 220k/1M · auto 967k │ ⏱  ████████░░ 52:10 1h  read 200k · write 1.2k · new 2    5h ██░░░  34% reset  2h05
~11 turns to compact │ +120 -34 in 5 files │ ↑2 unpushed                                  7d █░░░░  12% reset  3d4h
```

- **📁** the session's directory (Claude orange), its last two folders when deeper
- **⎇** the git branch, yellow with `*` while anything is uncommitted (hidden outside a repository)
- **model · effort** the session's model and the last request's effort
- **ctx** context window used against the model's window, with a bar (lavender; yellow past 75% of the auto-compact threshold, red past 90%; of the window when auto-compact is off)
- **auto** the token count at which auto-compaction runs, or `off`
- **⏱** countdown to the prompt-cache expiry since the last main-thread request: green, yellow under 15 min, red under 5 min
- **read / write / new** the last request's tokens read from the cache, written to it, and sent uncached
- **5h / 7d** a Claude subscription's usage limits, flush right one above the other, with the time to each reset: green, yellow from 50%, red from 80% (hidden on an API key or cloud provider)

The second row shows only what applies:

- **msgs · system · skills · MCP** what takes up the context, until there is a turn estimate to show in its place
- **turns to compact** an estimate from the context's growth over the last turns (needs three; yellow from 8, red from 3)
- **5h limit out in** shown when the window's average pace would spend the 5-hour limit before it resets
- **+/- in files** uncommitted lines and files (untracked files count as files, not as lines)
- **↑ unpushed / ↓ behind** commits against the upstream branch, as of the last fetch

## /ctx

`/ctx` prints what takes up the context right now, heaviest first: each category, the skill listing by plugin, MCP tools by server (and how many are loaded) and the memory files. The figures are Claude Code's local estimate and send no request.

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
