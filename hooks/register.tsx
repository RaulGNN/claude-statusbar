import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  Register,
  SessionContextBreakdown,
  SessionRateLimit,
} from 'claude-code'

import type { AutoCompact, CacheTtl, CacheUsage, Git, Ttl } from '../types'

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
// Where auto-compaction runs, as /context has it
const autoCompact = atom({ plugin: 'statusbar', key: 'autoCompact' } as const, null)
// The model's name, and the effort of the main thread's last request
const modelName = atom({ plugin: 'statusbar', key: 'modelName' } as const, null)
const effort = atom({ plugin: 'statusbar', key: 'effort' } as const, null)
// The branch and whether anything is uncommitted; null outside a repository
const git = atom({ plugin: 'statusbar', key: 'git' } as const, null)
// The context's size at the end of each of the last turns, since the last compaction
const turnSizes = atom({ plugin: 'statusbar', key: 'turnSizes' } as const, [])
// The context's main parts, for the second row of a session's first turns
const parts = atom({ plugin: 'statusbar', key: 'parts' } as const, [])
// Ticks every second so the countdown redraws
const now = atom({ plugin: 'statusbar', key: 'now' } as const, 0)

function bar(fraction: number, cells = BAR) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * cells)
  // block elements: Ubuntu Mono has no ▰▱, and the fallback glyphs overlap each other
  return '█'.repeat(filled) + '░'.repeat(cells - filled)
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

// the last two folders of a deep path
function shortPath(path: string) {
  const parts = path.replace(HOME, '~').split('/')
  return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : parts.join('/')
}

// past three quarters of where auto-compaction runs (of the window, when it is off), then past nine tenths
function contextColor(used: number, limit: number) {
  return used >= limit * 0.9 ? 'error' : used >= limit * 0.75 ? 'warning' : 'permission'
}

// `git status --porcelain --branch`: the branch line, then one line per changed file;
// `git diff --shortstat HEAD`: the lines of the tracked ones
function parseGit(status: string, diff: string): Git {
  const [head = '', ...changes] = status.trimEnd().split('\n')
  const branch = head.replace(/^## (No commits yet on )?/, '').split('...')[0] ?? ''
  const count = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0)
  return {
    branch: branch === 'HEAD (no branch)' ? 'detached' : branch,
    isDirty: changes.length > 0,
    files: changes.length,
    added: count(diff, /(\d+) insertion/),
    removed: count(diff, /(\d+) deletion/),
    ahead: count(head, /\bahead (\d+)/),
    behind: count(head, /\bbehind (\d+)/),
  }
}

// how many more turns fit before auto-compaction, at the average growth of the last ones
function turnsLeft(sizes: readonly number[], threshold: number) {
  const first = sizes[0]
  const last = sizes[sizes.length - 1]
  if (first === undefined || last === undefined || sizes.length < 3) return null
  const growth = (last - first) / (sizes.length - 1)
  return growth > 0 ? Math.max(0, Math.floor((threshold - last) / growth)) : null
}

// the time until the 5-hour limit is spent at the window's average pace, when that comes before its
// reset; the first 20 minutes and the first 10% say too little about a pace
function runsOutIn(limit: SessionRateLimit | undefined, t: number) {
  if (limit?.resetsAt === undefined || limit.percentUsed < 10 || limit.percentUsed >= 100) return null
  const toReset = Date.parse(limit.resetsAt) - t
  const elapsed = 5 * 3_600_000 - toReset
  if (elapsed < 20 * 60_000) return null
  const toFull = ((100 - limit.percentUsed) * elapsed) / limit.percentUsed
  return toFull < toReset ? toFull : null
}

// the heaviest first, each with what else it says about itself
function table(rows: { name: string; tokens: number; note: string }[]) {
  const width = Math.max(...rows.map(row => row.name.length))
  return [...rows]
    .sort((a, b) => b.tokens - a.tokens)
    .map(row => `  ${row.name.padEnd(width)}  ${tokens(row.tokens).padStart(5)}  ${row.note}`)
}

function groupBy<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>()
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
  return [...groups]
}

const sum = (items: readonly { tokens: number }[]) => items.reduce((total, item) => total + item.tokens, 0)

const PARTS: [label: string, ids: string[]][] = [
  ['msgs', ['messages']],
  ['system', ['system_prompt', 'system_tools']],
  ['skills', ['skills']],
  ['MCP', ['mcp_tools', 'mcp_instructions']],
  ['memory', ['memory_files']],
  ['agents', ['custom_agents']],
]

// the categories folded into a few labels, the empty ones left out
function summarize(categories: SessionContextBreakdown['categories']) {
  return PARTS.map(([label, ids]) => ({
    label,
    tokens: sum(categories.filter(c => c.id !== undefined && ids.includes(c.id))),
  })).filter(part => part.tokens > 0)
}

// what /ctx prints: the window by category, then skills by plugin, MCP tools by server and memory files
function contextReport(b: SessionContextBreakdown) {
  const share = (n: number) => `${Math.round((n / (b.totalTokens || 1)) * 100)}%`.padStart(4)
  const used = b.categories.filter(c => c.kind === 'used')
  const lines = [
    `Context in use: ~${tokens(b.totalTokens)} (local estimate)`,
    ...table(used.map(c => ({ name: c.name, tokens: c.tokens, note: share(c.tokens) }))),
  ]
  const skills = groupBy(b.skills?.skillFrontmatter ?? [], s => s.pluginName ?? s.source)
  if (skills.length > 0) {
    lines.push('', 'Skill listing, by plugin or source:')
    lines.push(
      ...table(skills.map(([name, list]) => ({ name, tokens: sum(list), note: `${list.length} skills` }))),
    )
  }
  const servers = groupBy(b.mcpTools ?? [], t => t.serverName)
  if (servers.length > 0) {
    lines.push('', 'MCP tools in the context, by server:')
    lines.push(
      ...table(
        servers.map(([name, list]) => {
          const loaded = list.filter(t => t.isLoaded)
          return { name, tokens: sum(loaded), note: `${loaded.length} of ${list.length} loaded` }
        }),
      ),
    )
  }
  const memory = b.memoryFiles ?? []
  if (memory.length > 0) {
    lines.push('', 'Memory files:')
    lines.push(...table(memory.map(m => ({ name: m.path.replace(HOME, '~'), tokens: m.tokens, note: '' }))))
  }
  return lines.map(line => line.trimEnd()).join('\n')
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

// 'summary' estimates locally and sends no request; too costly for the once-a-second redraw
async function refreshAutoCompact($: EngineInterface) {
  const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => undefined)
  const b = usage?.context.breakdown
  if (!b) return
  await update($, parts, () => summarize(b.categories ?? []))
  await update($, modelName, () => b.modelLabel ?? b.model ?? null)
  const seen: AutoCompact = { threshold: b.isAutoCompactEnabled ? (b.autoCompactThreshold ?? null) : null }
  await update($, autoCompact, () => seen)
}

async function refreshGit($: EngineInterface) {
  // --no-optional-locks: a background look must not take the index lock from a git command in progress
  const run = (...args: string[]) =>
    $.process.run(['git', '--no-optional-locks', ...args], { timeoutMs: 3000 }).catch(() => undefined)
  const [status, diff] = await Promise.all([run('status', '--porcelain', '--branch'), run('diff', '--shortstat', 'HEAD')])
  // a repository with no commit yet has no HEAD to compare with
  const seen = status?.exitCode === 0 ? parseGit(status.stdout, diff?.exitCode === 0 ? diff.stdout : '') : null
  await update($, git, () => seen)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // The band replaces the status line entry of 0.1.0
    $.ui.status(undefined)
    // a name already taken must not take the band down with it
    await $.command
      .register({ name: 'ctx', description: 'What takes up the context: categories, skills, MCP servers' })
      .catch(() => undefined)
    const t0 = await $.clock.now()
    await update($, now, () => t0)
    $.clock.every(1000, () => void $.clock.now().then(t => update($, now, () => t)))
    config = await readConfig($)
    await refreshTtl($)
    await refreshAutoCompact($)
    await refreshGit($)
    // commits and checkouts made outside the session
    $.clock.every(10_000, () => void refreshGit($))
    return started
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const t = await $.clock.now()
    await update($, lastRequestAt, () => t)
    await update($, effort, () => e.effort ?? null)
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
      // the model, and with it the threshold, can change mid-session
      await refreshAutoCompact($)
      await refreshGit($)
    }
    return result
  })

  on('command.run', { command: 'ctx' }, async $ => {
    const breakdown = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
    return { text: breakdown ? contextReport(breakdown) : 'No context breakdown in this session yet.' }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) {
      const size = (await $.session.usage()).context.tokens
      if (size !== undefined) {
        // a smaller context was compacted or cleared: the growth starts over
        await update($, turnSizes, sizes => (size < (sizes.at(-1) ?? 0) ? [size] : [...sizes, size].slice(-6)))
      }
    }
    return done
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [cwd, usage, sentAt, cache, { ttl }, compact, model, level, repo, sizes, context, t] = await Promise.all([
      $.session.cwd(),
      $.session.usage(),
      read($, lastRequestAt),
      read($, cacheUsage),
      read($, cacheTtl),
      read($, autoCompact),
      read($, modelName),
      read($, effort),
      read($, git),
      read($, turnSizes),
      read($, parts),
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

    // the second row, beside the 7d limit: only what there is something to say about
    const turns = compact?.threshold ? turnsLeft(sizes, compact.threshold) : null
    const outIn = runsOutIn(limits.find(w => w.kind === 'five_hour'), t)
    const notes = [
      // until there are turns enough to estimate from
      sizes.length < 3 && context.length > 0 && (
        <Text>
          {context.map((part, i) => (
            <Text key={part.label}>
              <Text color={LABEL}>
                {i > 0 ? ' · ' : ''}
                {part.label}{' '}
              </Text>
              {tokens(part.tokens)}
            </Text>
          ))}
        </Text>
      ),
      turns !== null && (
        <Text color={turns <= 3 ? 'error' : turns <= 8 ? 'warning' : LABEL}>
          ~{turns} {turns === 1 ? 'turn' : 'turns'} to compact
        </Text>
      ),
      outIn !== null && <Text color="warning">5h limit out in ~{untilReset(outIn)}</Text>,
      !!repo?.files && (
        <Text>
          <Text color="success">+{repo.added}</Text> <Text color="error">-{repo.removed}</Text>
          <Text color={LABEL}>
            {' '}
            in {repo.files} {repo.files === 1 ? 'file' : 'files'}
          </Text>
        </Text>
      ),
      !!repo?.ahead && <Text color="warning">↑{repo.ahead} unpushed</Text>,
      !!repo?.behind && <Text color="warning">↓{repo.behind} behind</Text>,
    ].filter(note => note !== false)

    return (
      <Box justifyContent="space-between">
        <Box flexDirection="column" flexShrink={1}>
          <Box>
            <Text color="claude" wrap="truncate-start">
              📁 {shortPath(cwd)}
            </Text>
            {repo !== null && (
              <Text color={repo.isDirty ? 'warning' : 'success'} wrap="truncate">
                <Text color={LABEL}>(⎇ </Text>
                {repo.branch}
                {repo.isDirty ? '*' : ''}
                <Text color={LABEL}>)</Text>
              </Text>
            )}
            {model !== null && (
              <Box flexShrink={0}>
                {sep}
                <Text>
                  {model}
                  {level !== null && <Text color={LABEL}> · {level}</Text>}
                </Text>
              </Box>
            )}
            {sep}
            <Text color={contextColor(used ?? 0, compact?.threshold ?? window)} wrap="truncate">
              ctx {bar((percent ?? 0) / 100)} {used === undefined ? '—' : tokens(used)}
              <Text color={LABEL}>/{tokens(window)}</Text>
              {compact !== null && (
                <Text color={LABEL}> · auto {compact.threshold === null ? 'off' : tokens(compact.threshold)}</Text>
              )}
            </Text>
            {sep}
            <Text color={cacheColor} wrap="truncate">
              ⏱{'  '}
              {left === null ? `${bar(0)} —` : left === 0 ? `${bar(0)} expired` : `${bar(left / lifetime)} ${mmss(left)}`}
              <Text color={LABEL}> {ttl}</Text>
            </Text>
            {cache !== null && (
              <Text wrap="truncate">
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
          {notes.length > 0 && (
            <Box>
              <Text wrap="truncate">
                {notes.map((note, i) => (
                  <Text key={String(i)}>
                    {i > 0 && sep}
                    {note}
                  </Text>
                ))}
              </Text>
            </Box>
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
