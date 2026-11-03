export type LastRequestAt = number | null
export type CacheUsage = { read: number; write: number; fresh: number } | null
export type Ttl = '5m' | '1h'
export type CacheTtl = { ttl: Ttl; source: string }

declare module 'claude-code' {
  interface PluginState {
    statusbar: { lastRequestAt: LastRequestAt; now: number; cacheUsage: CacheUsage; cacheTtl: CacheTtl }
  }
}
