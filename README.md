# statusbar

A minimal band above the Claude Code prompt:

```
📁 ~/project │ ctx ▰▰▱▱▱▱▱▱▱▱ 220k/1M │ ⏱ ▰▰▰▰▰▰▰▰▱▱ 52:10  read 200k · write 1.2k · new 2
```

- **📁** the session's directory (blue)
- **ctx** context window used against the model's window, with a bar (purple, red above 80%)
- **⏱** countdown to the prompt-cache expiry since the last main-thread request: green, yellow under 15 min, red under 5 min
- **read / write / new** the last request's tokens read from the cache, written to it, and sent uncached

Colors follow the Claude Code theme, so it works in light and dark themes.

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

The countdown assumes a 1-hour cache TTL (Claude subscriptions). On an API key or cloud provider the TTL is usually 5 minutes: change `CACHE_TTL_MS` at the top of `hooks/register.tsx` to `5 * 60_000`.
