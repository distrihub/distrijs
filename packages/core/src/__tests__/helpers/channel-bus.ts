import type { ChannelFactory, ChannelLike } from '../../rate-limit'

/** In-memory BroadcastChannel: every channel of a name hears the others' posts. */
export function channelBus(): ChannelFactory {
  const byName = new Map<string, Set<{ listeners: Set<(e: { data: unknown }) => void> }>>()
  return (name) => {
    const peers = byName.get(name) ?? new Set()
    byName.set(name, peers)
    const self = { listeners: new Set<(e: { data: unknown }) => void>() }
    peers.add(self)
    const channel: ChannelLike = {
      postMessage(data) {
        for (const p of peers) if (p !== self) p.listeners.forEach((l) => queueMicrotask(() => l({ data: structuredClone(data) })))
      },
      addEventListener(_t, l) {
        self.listeners.add(l)
      },
      removeEventListener(_t, l) {
        self.listeners.delete(l)
      },
      close() {
        peers.delete(self)
      },
    }
    return channel
  }
}
