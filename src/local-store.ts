export type SocialPlatform = 'YouTube' | 'Instagram' | 'Facebook' | 'Threads' | 'TikTok'
export type PostStatus = 'Scheduled' | 'Draft'
export type DeliveryRecord = {
  id: string
  accountId: string
  platform: SocialPlatform
  accountName: string
  status: 'Draft' | 'Planned' | 'Queued' | 'Publishing' | 'Published' | 'Failed' | 'Needs connection'
  attemptCount: number
  lastError: string | null
  publishedAt: string | null
  providerVideoId: string | null
  reviewRequired: boolean
}

export type VideoRecord = {
  id: string
  name: string
  mimeType: string
  size: number
  addedAt: string
  contentUrl?: string
}

export type LocalStorageInfo = {
  path: string
  videoCount: number
  videoBytes: number
  freeBytes: number
  totalBytes: number
}

export type PostRecord = {
  id: string
  title: string
  caption?: string
  platform: SocialPlatform
  scheduledAt: string | null
  autoPublish?: boolean
  status: PostStatus
  videoId: string | null
  accountId?: string | null
  targetAccountIds?: string[]
  deliveryRecords?: DeliveryRecord[]
  createdAt: string
}

export type AccountRecord = {
  id: string
  platform: SocialPlatform
  displayName: string
  status: 'Not connected' | 'Connected' | 'Reconnect required'
  createdAt: string
}

export type GenerationDraft = {
  id: string
  provider: 'TAAFT'
  prompt: string
  status: 'Draft'
  createdAt: string
  updatedAt: string
}

type LegacyVideo = Omit<VideoRecord, 'contentUrl'> & { blob: Blob }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) {
    let message = 'The local GRL Creations service could not complete that action.'
    try { message = (await response.json()).error || message } catch { /* response may not be JSON */ }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function generationRouteError(error: unknown): never {
  if (error instanceof Error && error.message === 'API route not found.') {
    throw new Error('AI Studio needs the updated GRL Creations service. When no upload is running, press Ctrl+C in the GRL Creations terminal, then double-click Start GRL Creations.bat to reopen it. Your videos and post plans stay saved.')
  }
  throw error
}

function uploadVideo(file: File, onProgress?: (loaded: number, total: number) => void): Promise<VideoRecord> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', '/api/videos')
    request.setRequestHeader('Content-Type', file.type || 'video/mp4')
    request.setRequestHeader('X-File-Name', encodeURIComponent(file.name))
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total)
    }
    request.onerror = () => reject(new Error('The connection to GRL Creations was interrupted during this upload.'))
    request.onabort = () => reject(new Error('The video upload was cancelled.'))
    request.onload = () => {
      let result: VideoRecord | { error?: string }
      try { result = JSON.parse(request.responseText) as VideoRecord | { error?: string } } catch { result = {} }
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(result && 'error' in result && result.error ? result.error : 'The video could not be saved on this computer.'))
        return
      }
      resolve(result as VideoRecord)
    }
    request.send(file)
  })
}

function readLegacy<T>(storeName: 'videos' | 'posts'): Promise<T[]> {
  return new Promise((resolve) => {
    if (!('indexedDB' in window)) return resolve([])
    const request = indexedDB.open('dayframe-local', 1)
    request.onerror = () => resolve([])
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onsuccess = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(storeName)) { database.close(); return resolve([]) }
      const read = database.transaction(storeName, 'readonly').objectStore(storeName).getAll()
      read.onsuccess = () => { const rows = read.result as T[]; database.close(); resolve(rows) }
      read.onerror = () => { database.close(); resolve([]) }
    }
  })
}

let migration: Promise<void> | undefined
async function preservePreviousBrowserData() {
  const [savedVideos, savedPosts, serverVideos, serverPosts] = await Promise.all([
    readLegacy<LegacyVideo>('videos'), readLegacy<PostRecord>('posts'),
    api<VideoRecord[]>('/api/videos'), api<PostRecord[]>('/api/posts'),
  ])
  const videoIds = new Set(serverVideos.map((video) => video.id))
  for (const video of savedVideos) {
    if (videoIds.has(video.id) || !video.blob) continue
    try {
      const uploaded = await api<VideoRecord>('/api/videos', {
        method: 'POST',
        headers: { 'Content-Type': video.mimeType || 'video/mp4', 'X-File-Name': encodeURIComponent(video.name), 'X-File-Id': video.id },
        body: video.blob,
      })
      videoIds.add(uploaded.id)
    } catch { /* keep unsupported legacy media in browser storage; continue migrating other items */ }
  }
  const postIds = new Set(serverPosts.map((post) => post.id))
  for (const post of savedPosts) {
    if (!postIds.has(post.id)) {
      const stillValidSchedule = post.scheduledAt && Date.parse(post.scheduledAt) > Date.now() && post.videoId && videoIds.has(post.videoId)
      const migratedPost = stillValidSchedule ? post : { ...post, scheduledAt: null, status: 'Draft' as const, videoId: videoIds.has(post.videoId ?? '') ? post.videoId : null }
      await api<PostRecord>(`/api/posts/${encodeURIComponent(post.id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(migratedPost),
      })
    }
  }
}

async function ensureMigrated() {
  migration ??= preservePreviousBrowserData()
  try { await migration } catch (error) { migration = undefined; throw error }
}

export const localStore = {
  getStorageInfo: () => api<LocalStorageInfo>('/api/storage'),
  startYoutubeConnection: (accountId: string) => api<{ authUrl: string }>('/api/oauth/youtube/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId }),
  }),
  scheduleYoutubeDelivery: (deliveryId: string) => api<{ deliveryId: string; providerVideoId: string; status: 'Queued' }>(`/api/deliveries/${encodeURIComponent(deliveryId)}/schedule-youtube`, { method: 'POST' }),
  refreshYoutubeDelivery: (deliveryId: string) => api<{ deliveryId: string; status: 'Queued' | 'Published' | 'Failed'; reviewRequired?: boolean; message?: string }>(`/api/deliveries/${encodeURIComponent(deliveryId)}/refresh-youtube`, { method: 'POST' }),
  getAccounts: () => api<AccountRecord[]>('/api/accounts'),
  getGenerationDrafts: async () => {
    try { return await api<GenerationDraft[]>('/api/generation-drafts') } catch (error) { generationRouteError(error) }
  },
  saveGenerationDraft: async (draft: Pick<GenerationDraft, 'provider' | 'prompt'> & { id?: string }) => {
    try { return await api<GenerationDraft>(draft.id ? `/api/generation-drafts/${encodeURIComponent(draft.id)}` : '/api/generation-drafts', {
      method: draft.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
    }) } catch (error) { generationRouteError(error) }
  },
  deleteGenerationDraft: async (id: string) => {
    try { return await api<{ ok: boolean }>(`/api/generation-drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }) } catch (error) { generationRouteError(error) }
  },
  saveAccount: (platform: SocialPlatform, displayName: string) => api<AccountRecord>('/api/accounts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, displayName }),
  }),
  deleteAccount: (id: string) => api<{ ok: boolean; revoked: boolean }>(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getVideos: async () => { await ensureMigrated(); return api<VideoRecord[]>('/api/videos') },
  renameVideo: async (id: string, name: string) => {
    await ensureMigrated()
    return api<VideoRecord>(`/api/videos/${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    })
  },
  getVideoUrl: async (video: VideoRecord) => {
    if (!video.contentUrl) throw new Error('The local video file is not available for preview.')
    return video.contentUrl
  },
  getPosts: async () => { await ensureMigrated(); return api<PostRecord[]>('/api/posts') },
  saveVideo: async (file: File, onProgress?: (loaded: number, total: number) => void) => {
    await ensureMigrated()
    return uploadVideo(file, onProgress)
  },
  savePost: async (post: PostRecord) => {
    await ensureMigrated()
    return api<PostRecord>(`/api/posts/${encodeURIComponent(post.id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(post),
    })
  },
  deletePost: async (id: string) => { await ensureMigrated(); return api(`/api/posts/${encodeURIComponent(id)}`, { method: 'DELETE' }) },
  deleteVideo: async (id: string) => { await ensureMigrated(); return api(`/api/videos/${encodeURIComponent(id)}`, { method: 'DELETE' }) },
}
