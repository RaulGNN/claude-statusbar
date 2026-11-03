export type LastRequestAt = number | null
export type CacheUsage = { read: number; write: number; fresh: number } | null

declare module 'claude-code' {
  interface PluginState {
    statusbar: { lastRequestAt: LastRequestAt; now: number; cacheUsage: CacheUsage }
  }
}
