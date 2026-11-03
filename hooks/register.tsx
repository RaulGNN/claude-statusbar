import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { CacheUsage } from '../types'

// Prompt-cache TTL of this account's requests (1h; use 5 * 60_000 for 5m)
const CACHE_TTL_MS = 60 * 60_000
const HOME = /^\/home\/[^/]+/
const BAR = 10

// When the main thread last sent a request (each one reads and refreshes the cache)
const lastRequestAt = atom({ plugin: 'statusbar', key: 'lastRequestAt' } as const, null)
// What the main thread's last response read from, wrote to and sent past the cache
const cacheUsage = atom({ plugin: 'statusbar', key: 'cacheUsage' } as const, null)
// Ticks every second so the countdown redraws
const now = atom({ plugin: 'statusbar', key: 'now' } as const, 0)

function bar(fraction: number) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * BAR)
  return '▰'.repeat(filled) + '▱'.repeat(BAR - filled)
}

function mmss(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// 2 · 1.2k · 220k · 1M
function tokens(n: number) {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${+(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${+(n / 1_000_000).toFixed(1)}M`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // The band replaces the status line entry of 0.1.0
    $.ui.status(undefined)
    const t0 = await $.clock.now()
    await update($, now, () => t0)
    $.clock.every(1000, () => void $.clock.now().then(t => update($, now, () => t)))
    return started
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const t = await $.clock.now()
    await update($, lastRequestAt, () => t)
    const result = yield* next(e)
    const u = result.usage
    if (u !== null) {
      const seen: CacheUsage = {
        read: u.cache_read_input_tokens,
        write: u.cache_creation_input_tokens,
        fresh: u.input_tokens,
      }
      await update($, cacheUsage, () => seen)
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [cwd, usage, sentAt, cache, t] = await Promise.all([
      $.session.cwd(),
      $.session.usage(),
      read($, lastRequestAt),
      read($, cacheUsage),
      read($, now),
    ])
    const { Box, Text } = $.ui.resolve(e)

    const { tokens: used, window, percent } = usage.context
    const left = sentAt === null ? null : Math.max(0, sentAt + CACHE_TTL_MS - t)
    const cacheColor =
      left === null ? 'subtle' : left < 5 * 60_000 ? 'error' : left < 15 * 60_000 ? 'warning' : 'success'
    const sep = <Text color="subtle"> │ </Text>

    return (
      <Box>
        <Text color="suggestion" wrap="truncate-start">📁 {cwd.replace(HOME, '~')}</Text>
        {sep}
        <Text color={(percent ?? 0) > 80 ? 'error' : 'merged'}>
          ctx {bar((percent ?? 0) / 100)} {used === undefined ? '—' : tokens(used)}
          <Text color="subtle">/{tokens(window)}</Text>
        </Text>
        {sep}
        <Text color={cacheColor}>
          ⏱ {left === null ? `${bar(0)} —` : left === 0 ? `${bar(0)} expired` : `${bar(left / CACHE_TTL_MS)} ${mmss(left)}`}
        </Text>
        {cache !== null && (
          <Text>
            {'  '}
            <Text color="subtle">read </Text>{tokens(cache.read)}
            <Text color="subtle"> · write </Text>{tokens(cache.write)}
            <Text color="subtle"> · new </Text>{tokens(cache.fresh)}
          </Text>
        )}
      </Box>
    )
  })
}
