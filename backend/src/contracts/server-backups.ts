export interface ServerBackups {
  state: 'enabled' | 'disabled' | 'unknown'
  windowUtc: string | null
  images: Array<{ id: string; createdAt: string }>
}
