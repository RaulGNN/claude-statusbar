import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { CacheTtl, CacheUsage, Ttl } from '../types'

const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
// Requests are timed from their start: slack keeps a hit just inside 5 minutes from proving 1 hour
const SLACK_MS = 10_000
const HOME = /^\/home\/[^/]+/
const BAR = 10
// Light grey for labels and units: readable on a dark background, quieter than the values
const LABEL = '#b4b4b4'

// When the main thread last sent a request (each one reads and refreshes the cache)
const lastRequestAt = atom({ plugin: 'statusbar', key: 'lastRequestAt' } as const, null)
// What the main thread's last response read from, wrote to and sent past the cache
const cacheUsage = atom({ plugin: 'statusbar', key: 'cacheUsage' } as const, null)
// The cache lifetime and what it was decided from
const cacheTtl = atom({ plugin: 'statusbar', key: 'cacheTtl' } as const, { ttl: '5m', source: 'default' })
// Ticks every second so the countdown redraws
const now = atom({ plugin: 'statusbar', key: 'now' } as const, 0)

function bar(fraction: number, cells = BAR) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * cells)
  return '▰'.repeat(filled) + '▱'.repeat(cells - filled)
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

const LIMIT_LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d' }
// shorter than the context and cache bars, so two limits fit beside them
const LIMIT_BAR = 5

// green below half the window, yellow from 50%, red from 80%
function limitColor(percent: number) {
  return percent >= 80 ? 'error' : percent >= 50 ? 'warning' : 'success'
}

// 2h05 under a day, 3d4h past it
function untilReset(ms: number) {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 24 * 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
  return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`
}

type Sample = { at: number; model: string; read: number; write: number; fresh: number }
type Config = { force5m?: string; ttlVar?: string; enable1h?: string; setting?: Ttl }

const asTtl = (v: unknown): Ttl | undefined => (v === '5m' || v === '1h' ? v : undefined)
const isOn = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'

// What Claude Code reads to pick the TTL: the environment and the promptCacheTtl setting
async function readConfig($: EngineInterface): Promise<Config> {
  const none = () => undefined
  const [force5m, ttlVar, enable1h, home, cwd] = await Promise.all([
    $.env.get('FORCE_PROMPT_CACHING_5M').catch(none),
    $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(none),
    $.env.get('ENABLE_PROMPT_CACHING_1H').catch(none),
    $.env.get('HOME').catch(none),
    $.session.cwd().catch(none),
  ])
  // local over project over user, as Claude Code merges them
  const files = [
    cwd && `${cwd}/.claude/settings.local.json`,
    cwd && `${cwd}/.claude/settings.json`,
    home && `${home}/.claude/settings.json`,
  ]
  for (const file of files) {
    if (!file) continue
    try {
      const setting = asTtl(JSON.parse(await $.fs.read(file)).promptCacheTtl)
      if (setting) return { force5m, ttlVar, enable1h, setting }
    } catch {
      // missing or unreadable: the next file
    }
  }
  return { force5m, ttlVar, enable1h }
}

// Claude Code's order: FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl
// setting, ENABLE_PROMPT_CACHING_1H, then the account: 1h on a subscription within its plan usage,
// 5m on usage credits, an API key or a cloud provider
function decideTtl(config: Config, limits: readonly SessionRateLimit[]): CacheTtl {
  if (isOn(config.force5m)) return { ttl: '5m', source: 'FORCE_PROMPT_CACHING_5M' }
  const fromVar = asTtl(config.ttlVar)
  if (fromVar) return { ttl: fromVar, source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' }
  if (config.setting) return { ttl: config.setting, source: 'promptCacheTtl setting' }
  if (isOn(config.enable1h)) return { ttl: '1h', source: 'ENABLE_PROMPT_CACHING_1H' }
  const plan = limits.filter(w => w.kind === 'five_hour' || w.kind === 'seven_day')
  if (plan.length === 0) return { ttl: '5m', source: 'API key or cloud provider' }
  if (plan.some(w => w.percentUsed >= 100)) return { ttl: '5m', source: 'usage credits' }
  return { ttl: '1h', source: 'subscription' }
}

// What request timing proves: a hit more than 5 minutes after the previous request means 1h;
// a miss 5 minutes to an hour later on the same model and a prompt that did not shrink means 5m
function observeTtl(prev: Sample | undefined, cur: Sample, known: Ttl | undefined): Ttl | undefined {
  if (!prev || prev.read + prev.write === 0 || cur.model !== prev.model) return known
  const gap = cur.at - prev.at
  const before = prev.read + prev.write + prev.fresh
  if (gap <= TTL_MS['5m'] + SLACK_MS) return known
  if (cur.read >= before * 0.5) return '1h'
  // a miss after a proven 1h is more likely a changed prefix than a lapse
  if (known === '1h') return known
  const lapsed = cur.write > 0 && cur.read + cur.write + cur.fresh >= before * 0.7 && gap < TTL_MS['1h'] + SLACK_MS
  return lapsed ? '5m' : known
}

let config: Config = {}
// The main thread's last response, and the lifetime request timing has proven
let prev: Sample | undefined
let observed: Ttl | undefined

async function refreshTtl($: EngineInterface) {
  const usage = await $.session.usage().catch(() => undefined)
  const decided = decideTtl(config, usage?.rateLimits ?? [])
  // no rate-limit windows before the first response says nothing about the account yet
  if (decided.source === 'API key or cloud provider' && prev === undefined) return
  const ttl: CacheTtl = observed
    ? { ttl: observed, source: `request timing; ${decided.source} said ${decided.ttl}` }
    : decided
  await update($, cacheTtl, () => ttl)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // The band replaces the status line entry of 0.1.0
    $.ui.status(undefined)
    const t0 = await $.clock.now()
    await update($, now, () => t0)
    $.clock.every(1000, () => void $.clock.now().then(t => update($, now, () => t)))
    config = await readConfig($)
    await refreshTtl($)
    return started
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const t = await $.clock.now()
    await update($, lastRequestAt, () => t)
    const result = yield* next(e)
    const u = result.usage
    if (u !== null) {
      const cur: Sample = {
        at: t,
        model: u.model || e.model,
        read: u.cache_read_input_tokens,
        write: u.cache_creation_input_tokens,
        fresh: u.input_tokens,
      }
      observed = observeTtl(prev, cur, observed)
      prev = cur
      const seen: CacheUsage = { read: cur.read, write: cur.write, fresh: cur.fresh }
      await update($, cacheUsage, () => seen)
      // the account can change mid-session: a subscription past its plan usage moves to usage credits
      await refreshTtl($)
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [cwd, usage, sentAt, cache, { ttl }, t] = await Promise.all([
      $.session.cwd(),
      $.session.usage(),
      read($, lastRequestAt),
      read($, cacheUsage),
      read($, cacheTtl),
      read($, now),
    ])
    const lifetime = TTL_MS[ttl]
    const { Box, Text } = $.ui.resolve(e)

    const { tokens: used, window, percent } = usage.context
    const left = sentAt === null ? null : Math.max(0, sentAt + lifetime - t)
    // yellow under a quarter of the lifetime, red under a twelfth (15 and 5 minutes of 1h)
    const cacheColor =
      left === null ? 'inactive' : left < lifetime / 12 ? 'error' : left < lifetime / 4 ? 'warning' : 'success'
    const sep = <Text color="inactive"> │ </Text>
    // the subscription's plan windows; empty on an API key or a cloud provider
    const limits = usage.rateLimits.filter(w => w.kind in LIMIT_LABEL)

    return (
      <Box justifyContent="space-between">
        <Box flexShrink={1}>
          <Text color="claude" wrap="truncate-start">
            📁 {cwd.replace(HOME, '~')}
          </Text>
          {sep}
          <Text color={(percent ?? 0) > 80 ? 'error' : 'permission'}>
            ctx {bar((percent ?? 0) / 100)} {used === undefined ? '—' : tokens(used)}
            <Text color={LABEL}>/{tokens(window)}</Text>
          </Text>
          {sep}
          <Text color={cacheColor}>
            ⏱{' '}
            {left === null ? `${bar(0)} —` : left === 0 ? `${bar(0)} expired` : `${bar(left / lifetime)} ${mmss(left)}`}
            <Text color={LABEL}> {ttl}</Text>
          </Text>
          {cache !== null && (
            <Text>
              {'  '}
              <Text color={LABEL}>read </Text>
              {tokens(cache.read)}
              <Text color={LABEL}> · write </Text>
              {tokens(cache.write)}
              <Text color={LABEL}> · new </Text>
              {tokens(cache.fresh)}
            </Text>
          )}
        </Box>
        {limits.length > 0 && (
          // one row per window, flush right; padded so the columns line up
          <Box flexDirection="column" alignItems="flex-end" flexShrink={0} marginLeft={2}>
            {limits.map(w => (
              <Text key={w.kind}>
                <Text color={LABEL}>{LIMIT_LABEL[w.kind] ?? w.kind} </Text>
                <Text color={limitColor(w.percentUsed)}>
                  {bar(w.percentUsed / 100, LIMIT_BAR)} {`${Math.round(w.percentUsed)}%`.padStart(4)}
                </Text>
                {w.resetsAt !== undefined && (
                  <Text color={LABEL}> reset {untilReset(Date.parse(w.resetsAt) - t).padStart(5)}</Text>
                )}
              </Text>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
