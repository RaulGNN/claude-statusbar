export type LastRequestAt = number | null
export type CacheUsage = { read: number; write: number; fresh: number } | null
export type Ttl = '5m' | '1h'
export type AutoCompact = { threshold: number | null } | null
export type Git = {
  branch: string
  isDirty: boolean
  files: number
  added: number
  removed: number
  ahead: number
  behind: number
} | null
export type CacheTtl = { ttl: Ttl; source: string }

declare module 'claude-code' {
  interface PluginState {
    statusbar: {
      lastRequestAt: LastRequestAt; now: number; cacheUsage: CacheUsage; cacheTtl: CacheTtl; autoCompact: AutoCompact
      modelName: string | null
      effort: string | number | null
      git: Git
      turnSizes: number[]
      parts: { label: string; tokens: number }[]
    }
  }
}
