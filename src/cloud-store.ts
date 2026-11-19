import * as tus from 'tus-js-client'
import { requireCloudIdentity } from './cloud-client'
import type { AccountRecord, DeliveryRecord, GenerationDraft, PostRecord, SocialPlatform, VideoRecord } from './local-store'

const bucket = 'dayframe-media'
const allowedVideoTypes = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v'])
const hardCloudVideoLimit = 2 * 1024 * 1024 * 1024
export const cloudStorageQuotaBytes = 1024 * 1024 * 1024
const configuredCloudVideoLimit = Number(import.meta.env.VITE_CLOUD_MAX_VIDEO_BYTES)
const workerApiUrl = import.meta.env.VITE_WORKER_API_URL?.trim().replace(/\/+$/, '') ?? ''
const maxCloudVideoBytes = Number.isSafeInteger(configuredCloudVideoLimit) && configuredCloudVideoLimit > 0
  ? Math.min(configuredCloudVideoLimit, hardCloudVideoLimit)
  : 50 * 1024 * 1024

export const cloudVideoUploadLimit = maxCloudVideoBytes
export const cloudYoutubeConnectionAvailable = Boolean(workerApiUrl)
export const cloudMetaConnectionAvailable = Boolean(workerApiUrl)

export function cloudVideoLimitLabel() {
  return maxCloudVideoBytes <= 50 * 1024 * 1024 ? '50 MB' : `${(maxCloudVideoBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function fail(error: { message: string } | null, context: string): void {
  if (error) throw new Error(`${context}: ${error.message}`)
}

function requireData<T>(data: T | null, context: string): T {
  if (data === null) throw new Error(`${context}: the service returned no data.`)
  return data
}

async function postWorkerJson(url: string, workspaceId: string, accessToken: string, input: Record<string, unknown>, context: string): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, ...input }),
    })
  } catch {
    throw new Error(`${context} could not reach the GRL Creations worker. Check your connection and that the hosted worker is deployed, then try again.`)
  }
  const result = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    const detail = typeof result.error === 'string' ? result.error : ''
    if (response.status === 401) throw new Error('Your GRL Creations sign-in expired. Sign in again and retry.')
    if (response.status === 403) throw new Error(`${context} is not allowed from this website address. Ask the site administrator to add this origin to the worker.`)
    if (response.status === 413) throw new Error('The analysis request was too large. Try a shorter video with smaller frames.')
    if (response.status === 503) throw new Error('Cloudflare AI is not enabled for this worker yet. Ask the site administrator to configure the AI binding.')
    throw new Error(detail || `${context} could not finish (${response.status}). Check the worker logs and try again shortly.`)
  }
  return result
}

type CloudVideoStream = Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>

async function getStorageAccessToken(client: ReturnType<typeof requireCloudIdentity>['supabase'], context: string, refresh = false): Promise<string> {
  const initial = await client.auth.getSession()
  fail(initial.error, context)
  let session = initial.data.session
  if (!session) throw new Error('Your sign-in expired. Sign in again before uploading.')
  const refreshSoon = !session.expires_at || session.expires_at * 1000 <= Date.now() + 90_000
  if (refresh || refreshSoon) {
    const renewed = await client.auth.refreshSession()
    fail(renewed.error, 'Could not refresh your secure upload session')
    session = renewed.data.session
    if (!session) throw new Error('Your sign-in expired. Sign in again before uploading.')
  }
  const segments = session.access_token.split('.')
  if (segments.length !== 3 || segments.some((segment) => !segment)) {
    throw new Error('Your upload sign-in token is invalid. Sign out, sign back in, and retry the video.')
  }
  return session.access_token
}

function resumableUploadEndpoint(): string {
  const projectRef = new URL(import.meta.env.VITE_SUPABASE_URL).hostname.split('.')[0]
  return `https://${projectRef}.storage.supabase.co/storage/v1/upload/resumable`
}

async function saveCloudVideoStream(video: Pick<VideoRecord, 'id' | 'name' | 'mimeType' | 'size'>, reader: CloudVideoStream, onProgress?: (loaded: number, total: number) => void): Promise<VideoRecord> {
  const { supabase: client, workspaceId } = requireCloudIdentity()
  if (!allowedVideoTypes.has(video.mimeType)) throw new Error('Use an MP4, MOV, WebM, or M4V video file.')
  if (!video.size || video.size > maxCloudVideoBytes) throw new Error(`This cloud setup accepts videos up to ${cloudVideoLimitLabel()}. Check the storage plan and VITE_CLOUD_MAX_VIDEO_BYTES setting before trying a larger file.`)
  const usage = await cloudStore.getCloudStorageUsage()
  if (usage.usedBytes + video.size > usage.quotaBytes) throw new Error(`Your cloud storage quota is 1 GB of video per account (about ${(usage.usedBytes / 1024 / 1024).toFixed(0)} MB already used). Remove a video before uploading this one.`)
  const accessToken = await getStorageAccessToken(client, 'Could not read your secure session', true)
  const suffix = video.name.match(/\.([a-zA-Z0-9]{1,10})$/)?.[1]?.toLowerCase() || 'mp4'
  const objectKey = `${workspaceId}/${video.id}.${suffix}`
  const endpoint = resumableUploadEndpoint()
  try {
    await new Promise<void>((resolve, reject) => {
      const upload = new tus.Upload(reader, {
      endpoint,
      headers: { apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${accessToken}`, 'x-upsert': 'false' },
      metadata: { bucketName: bucket, objectName: objectKey, contentType: video.mimeType, cacheControl: '3600' },
      chunkSize: 6 * 1024 * 1024,
      uploadSize: video.size,
      fingerprint: async () => ['dayframe-cloud', workspaceId, objectKey, video.name, video.mimeType, video.size].join(':'),
      retryDelays: [0, 1000, 3000, 5000, 10000],
      removeFingerprintOnSuccess: true,
      onBeforeRequest: async (request) => {
        request.setHeader('authorization', `Bearer ${await getStorageAccessToken(client, 'Could not refresh your secure session during video upload')}`)
      },
      onError: reject,
      onProgress: (loaded, total) => onProgress?.(loaded, total),
        onSuccess: () => resolve(),
      })
      void upload.findPreviousUploads().then((previous) => {
        const matching = previous.find((item) => item.metadata.bucketName === bucket
          && item.metadata.objectName === objectKey
          && item.metadata.contentType === video.mimeType)
        if (matching) upload.resumeFromPreviousUpload(matching)
        upload.start()
      }).catch(reject)
    })
  } catch (error) {
    await reader.cancel(error).catch(() => undefined)
    throw error
  }
  const { data, error } = await client.from('videos').insert({ id: video.id, workspace_id: workspaceId, name: video.name, object_key: objectKey, mime_type: video.mimeType, size_bytes: video.size, status: 'ready' }).select('id,name,mime_type,size_bytes,created_at').single()
  if (error) {
    await client.storage.from(bucket).remove([objectKey])
    fail(error, 'Video uploaded but could not be added to the library')
  }
  const row = requireData(data, 'Video uploaded but could not be added to the library')
  return { id: row.id, name: row.name, mimeType: row.mime_type, size: Number(row.size_bytes), addedAt: row.created_at }
}

export const cloudStore = {
  async deleteWorkspace(): Promise<void> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { error: prepareError } = await client.rpc('prepare_workspace_deletion', { target_workspace_id: workspaceId })
    fail(prepareError, 'Could not prepare cloud workspace deletion')

    const storage = client.storage.from(bucket)
    const paths: string[] = []
    async function collectFiles(folder: string): Promise<void> {
      let offset = 0
      while (true) {
        const { data, error } = await storage.list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } })
        fail(error, 'Could not inspect private workspace files')
        const entries = data ?? []
        for (const entry of entries) {
          const path = `${folder}/${entry.name}`
          if (entry.id === null) await collectFiles(path)
          else paths.push(path)
        }
        if (entries.length < 1000) break
        offset += entries.length
      }
    }

    await collectFiles(workspaceId)
    for (let offset = 0; offset < paths.length; offset += 1000) {
      const { error } = await storage.remove(paths.slice(offset, offset + 1000))
      fail(error, 'Some private media could not be removed. Retry workspace deletion to continue.')
    }

    const { error: deleteError } = await client.rpc('delete_workspace', { target_workspace_id: workspaceId })
    fail(deleteError, 'Could not finish cloud workspace deletion')
  },

  async getGenerationDrafts(): Promise<GenerationDraft[]> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.from('generation_requests').select('id,provider,prompt,status,created_at,updated_at').eq('workspace_id', workspaceId).eq('status', 'Draft').order('updated_at', { ascending: false })
    fail(error, 'Could not load AI prompt drafts')
    return (data ?? []).map((row) => ({ id: row.id, provider: row.provider as 'TAAFT', prompt: row.prompt, status: 'Draft', createdAt: row.created_at, updatedAt: row.updated_at }))
  },

  async saveGenerationDraft(draft: Pick<GenerationDraft, 'provider' | 'prompt'> & { id?: string }): Promise<GenerationDraft> {
    const { supabase: client, workspaceId, userId } = requireCloudIdentity()
    const query = draft.id
      ? client.from('generation_requests').update({ provider: draft.provider, prompt: draft.prompt }).eq('workspace_id', workspaceId).eq('requested_by', userId).eq('status', 'Draft').eq('id', draft.id)
      : client.from('generation_requests').insert({ workspace_id: workspaceId, requested_by: userId, provider: draft.provider, prompt: draft.prompt })
    const { data, error } = await query.select('id,provider,prompt,status,created_at,updated_at').single()
    fail(error, 'Could not save AI prompt draft')
    const row = requireData(data, 'Could not save AI prompt draft')
    return { id: row.id, provider: row.provider as 'TAAFT', prompt: row.prompt, status: 'Draft', createdAt: row.created_at, updatedAt: row.updated_at }
  },

  async importGenerationDraft(draft: Pick<GenerationDraft, 'provider' | 'prompt' | 'id'>): Promise<GenerationDraft> {
    const { supabase: client, workspaceId, userId } = requireCloudIdentity()
    const { data, error } = await client.from('generation_requests').insert({ id: draft.id, workspace_id: workspaceId, requested_by: userId, provider: draft.provider, prompt: draft.prompt, status: 'Draft' }).select('id,provider,prompt,status,created_at,updated_at').single()
    fail(error, 'Could not copy AI prompt draft')
    const row = requireData(data, 'Could not copy AI prompt draft')
    return { id: row.id, provider: row.provider as 'TAAFT', prompt: row.prompt, status: 'Draft', createdAt: row.created_at, updatedAt: row.updated_at }
  },

  async deleteGenerationDraft(id: string): Promise<{ ok: boolean }> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { error } = await client.from('generation_requests').delete().eq('workspace_id', workspaceId).eq('id', id).eq('status', 'Draft')
    fail(error, 'Could not delete AI prompt draft')
    return { ok: true }
  },

  async getAccounts(): Promise<AccountRecord[]> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.from('social_accounts').select('id,platform,display_name,status,created_at').eq('workspace_id', workspaceId).order('created_at')
    fail(error, 'Could not load account profiles')
    return (data ?? []).map((row) => ({ id: row.id, platform: row.platform as SocialPlatform, displayName: row.display_name, status: row.status === 'Connected' ? 'Connected' : row.status === 'Reconnect required' ? 'Reconnect required' : 'Not connected', createdAt: row.created_at }))
  },

  async saveAccount(platform: SocialPlatform, displayName: string, id: string = crypto.randomUUID()): Promise<AccountRecord> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.from('social_accounts').insert({ id, workspace_id: workspaceId, platform, display_name: displayName }).select('id,platform,display_name,status,created_at').single()
    fail(error, 'Could not save account profile')
    const account = requireData(data, 'Could not save account profile')
    return { id: account.id, platform: account.platform as SocialPlatform, displayName: account.display_name, status: 'Not connected', createdAt: account.created_at }
  },

  async deleteAccount(id: string): Promise<{ ok: boolean; revoked: boolean }> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data: rows, error: readError } = await client.from('post_deliveries').select('id,status,review_required').eq('workspace_id', workspaceId).eq('account_id', id)
    fail(readError, 'Could not check account activity')
    if ((rows ?? []).some((row) => ['Queued', 'Publishing', 'Published'].includes(row.status) || row.review_required)) throw new Error('This account has a delivery that must be resolved before its profile can be removed.')
    if (rows?.length) {
      const { error } = await client.from('post_deliveries').delete().eq('workspace_id', workspaceId).eq('account_id', id)
      fail(error, 'Could not remove the account’s planned deliveries')
    }
    const { error } = await client.from('social_accounts').delete().eq('workspace_id', workspaceId).eq('id', id)
    fail(error, 'Could not remove account profile')
    return { ok: true, revoked: false }
  },

  async getVideos(): Promise<VideoRecord[]> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.from('videos').select('id,name,object_key,mime_type,size_bytes,created_at').eq('workspace_id', workspaceId).eq('status', 'ready').order('created_at', { ascending: false })
    fail(error, 'Could not load cloud videos')
    return (data ?? []).map((row) => ({ id: row.id, name: row.name, mimeType: row.mime_type, size: Number(row.size_bytes), addedAt: row.created_at }))
  },

  async getVideoUrl(video: VideoRecord): Promise<string> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data: row, error: readError } = await client.from('videos').select('object_key').eq('workspace_id', workspaceId).eq('id', video.id).single()
    fail(readError, 'Could not find this cloud video')
    const record = requireData(row, 'Could not find this cloud video')
    const { data, error } = await client.storage.from(bucket).createSignedUrl(record.object_key, 3600)
    fail(error, 'Could not create a private preview link')
    return requireData(data, 'Could not create a private preview link').signedUrl
  },

  async saveVideo(file: File, onProgress?: (loaded: number, total: number) => void, id: string = crypto.randomUUID()): Promise<VideoRecord> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    if (!allowedVideoTypes.has(file.type)) throw new Error('Use an MP4, MOV, WebM, or M4V video file.')
    if (!file.size || file.size > maxCloudVideoBytes) throw new Error(`This cloud setup accepts videos up to ${cloudVideoLimitLabel()}. Check the storage plan and VITE_CLOUD_MAX_VIDEO_BYTES setting before trying a larger file.`)
    const usage = await cloudStore.getCloudStorageUsage()
    if (usage.usedBytes + file.size > usage.quotaBytes) throw new Error(`Your cloud storage quota is 1 GB of video per account (about ${(usage.usedBytes / 1024 / 1024).toFixed(0)} MB already used). Remove a video before uploading this one.`)
    await getStorageAccessToken(client, 'Could not read your secure session', true)
    const suffix = file.name.match(/\.([a-zA-Z0-9]{1,10})$/)?.[1]?.toLowerCase() || 'mp4'
    const objectKey = `${workspaceId}/${id}.${suffix}`
    onProgress?.(0, file.size)
    const { error: storageError } = await client.storage.from(bucket).upload(objectKey, file, {
      cacheControl: '3600',
      contentType: file.type,
      upsert: false,
    })
    fail(storageError, 'Could not upload this video to private workspace storage')
    onProgress?.(file.size, file.size)
    const { data, error } = await client.from('videos').insert({ id, workspace_id: workspaceId, name: file.name, object_key: objectKey, mime_type: file.type, size_bytes: file.size, status: 'ready' }).select('id,name,mime_type,size_bytes,created_at').single()
    if (error) {
      await client.storage.from(bucket).remove([objectKey])
      fail(error, 'Video uploaded but could not be added to the library')
    }
    const video = requireData(data, 'Video uploaded but could not be added to the library')
    return { id: video.id, name: video.name, mimeType: video.mime_type, size: Number(video.size_bytes), addedAt: video.created_at }
  },

  async saveVideoStream(video: Pick<VideoRecord, 'id' | 'name' | 'mimeType' | 'size'>, reader: CloudVideoStream, onProgress?: (loaded: number, total: number) => void): Promise<VideoRecord> {
    return saveCloudVideoStream(video, reader, onProgress)
  },

  async renameVideo(id: string, name: string): Promise<VideoRecord> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 240) throw new Error('Choose a video name between 1 and 240 characters.')
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('Video names cannot contain control characters.')
    const { data, error } = await client.from('videos').update({ name: trimmed }).eq('workspace_id', workspaceId).eq('id', id).select('id,name,mime_type,size_bytes,created_at').single()
    fail(error, 'Could not rename this video')
    const row = requireData(data, 'Could not rename this video')
    return { id: row.id, name: row.name, mimeType: row.mime_type, size: Number(row.size_bytes), addedAt: row.created_at }
  },

  async getCloudStorageUsage(): Promise<{ usedBytes: number; workspaceBytes: number; quotaBytes: number; serverEnforced: boolean }> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data: rows, error } = await client.from('videos').select('size_bytes').eq('workspace_id', workspaceId).eq('status', 'ready')
    fail(error, 'Could not read your cloud storage usage')
    const workspaceBytes = (rows ?? []).reduce((sum, row) => sum + Number(row.size_bytes), 0)
    const { data, error: usageError } = await client.rpc('video_storage_usage')
    if (usageError) return { usedBytes: workspaceBytes, workspaceBytes, quotaBytes: cloudStorageQuotaBytes, serverEnforced: false }
    return { usedBytes: Number(data ?? workspaceBytes), workspaceBytes, quotaBytes: cloudStorageQuotaBytes, serverEnforced: true }
  },

  async getPosts(): Promise<PostRecord[]> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const [{ data: rows, error }, { data: deliveries, error: deliveryError }, { data: accounts, error: accountError }] = await Promise.all([
      client.from('posts').select('id,video_id,title,caption,platform,status,scheduled_at,auto_publish,created_at').eq('workspace_id', workspaceId).in('status', ['Draft', 'Scheduled']).order('scheduled_at', { ascending: true, nullsFirst: false }),
      client.from('post_deliveries').select('id,post_id,account_id,status,attempt_count,last_error,published_at,provider_post_id,review_required').eq('workspace_id', workspaceId),
      client.from('social_accounts').select('id,platform,display_name').eq('workspace_id', workspaceId),
    ])
    fail(error, 'Could not load posts'); fail(deliveryError, 'Could not load delivery status'); fail(accountError, 'Could not load account profiles')
    const accountMap = new Map((accounts ?? []).map((account) => [account.id, account]))
    const deliveryMap = new Map<string, DeliveryRecord[]>()
    for (const row of deliveries ?? []) {
      const account = accountMap.get(row.account_id)
      if (!account) continue
      const mapped: DeliveryRecord = { id: row.id, accountId: row.account_id, platform: account.platform as SocialPlatform, accountName: account.display_name, status: row.status, attemptCount: row.attempt_count, lastError: row.last_error, publishedAt: row.published_at, providerVideoId: row.provider_post_id, reviewRequired: row.review_required }
      deliveryMap.set(row.post_id, [...(deliveryMap.get(row.post_id) ?? []), mapped])
    }
    return (rows ?? []).map((row) => {
      const postDeliveries = deliveryMap.get(row.id) ?? []
      const targetAccountIds = postDeliveries.map((delivery) => delivery.accountId)
      return { id: row.id, title: row.title, caption: row.caption, platform: row.platform as SocialPlatform, scheduledAt: row.scheduled_at, autoPublish: row.auto_publish, status: row.status === 'Scheduled' ? 'Scheduled' : 'Draft', videoId: row.video_id, accountId: targetAccountIds[0] ?? null, targetAccountIds, deliveryRecords: postDeliveries, createdAt: row.created_at }
    })
  },

  async savePost(post: PostRecord): Promise<PostRecord> {
    if (post.autoPublish && !workerApiUrl) throw new Error('Set VITE_WORKER_API_URL after deploying the GRL Creations worker before enabling cloud publishing.')
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const ids = [...new Set(post.targetAccountIds ?? (post.accountId ? [post.accountId] : []))]
    const { error } = await client.rpc('save_post_plan', {
      target_workspace_id: workspaceId,
      target_post_id: post.id,
      target_video_id: post.videoId,
      target_title: post.title,
      target_caption: post.caption ?? '',
      target_platform: post.platform,
      target_status: post.status,
      target_scheduled_at: post.scheduledAt,
      target_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      target_account_ids: ids,
      target_auto_publish: post.autoPublish,
    })
    fail(error, 'Could not save post')
    const saved = await cloudStore.getPosts()
    const result = saved.find((row) => row.id === post.id)
    if (!result) throw new Error('Post was saved but could not be reloaded.')
    return result
  },

  async deletePost(id: string): Promise<void> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { error } = await client.from('posts').delete().eq('workspace_id', workspaceId).eq('id', id)
    fail(error, 'Could not delete post')
  },

  async deleteVideo(id: string): Promise<void> {
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data: refs, error: refError } = await client.from('posts').select('id').eq('workspace_id', workspaceId).eq('video_id', id)
    fail(refError, 'Could not check video use')
    if (refs?.length) {
      const postIds = refs.map((row) => row.id)
      const { data: deliveries, error: deliveryError } = await client.from('post_deliveries').select('post_id,status,review_required').eq('workspace_id', workspaceId).in('post_id', postIds)
      fail(deliveryError, 'Could not check scheduled use')
      if ((deliveries ?? []).some((row) => ['Queued', 'Publishing', 'Published', 'Planned', 'Needs connection', 'Failed'].includes(row.status) || row.review_required)) throw new Error('This video is still attached to a planned or unresolved destination. Remove those posts first, then remove the video.')
      const { error: detachError } = await client.rpc('detach_video_from_draft_posts', { target_workspace_id: workspaceId, target_video_id: id })
      fail(detachError, 'Could not detach the video from its draft posts')
    }
    const { data: video, error: readError } = await client.from('videos').select('object_key').eq('workspace_id', workspaceId).eq('id', id).single()
    fail(readError, 'Could not find this cloud video')
    const videoRow = requireData(video, 'Could not find this cloud video')
    const { error: storageError } = await client.storage.from(bucket).remove([videoRow.object_key])
    fail(storageError, 'Could not remove video from private storage')
    const { error } = await client.from('videos').delete().eq('workspace_id', workspaceId).eq('id', id)
    fail(error, 'Video file was removed but its library record could not be removed')
  },

  async startYoutubeConnection(accountId: string): Promise<{ authUrl: string }> {
    if (!workerApiUrl) throw new Error('Set VITE_WORKER_API_URL to the GRL Creations worker address before connecting YouTube in cloud mode.')
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.auth.getSession()
    fail(error, 'Could not read your secure session')
    if (!data.session) throw new Error('Your GRL Creations sign-in expired. Sign in again before connecting YouTube.')
    const response = await fetch(`${workerApiUrl}/oauth/youtube/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${data.session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, accountId }),
    })
    const result = await response.json().catch(() => ({})) as { authUrl?: string; error?: string }
    if (!response.ok || !result.authUrl) throw new Error(result.error || `YouTube authorization could not start (${response.status}).`)
    return { authUrl: result.authUrl }
  },
  async startMetaConnection(accountId: string, platform: 'Instagram' | 'Facebook' | 'Threads'): Promise<{ authUrl: string }> {
    if (!workerApiUrl) throw new Error('The hosted publishing worker is not configured yet.')
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const { data, error } = await client.auth.getSession()
    fail(error, 'Could not read your secure session')
    if (!data.session) throw new Error('Your GRL Creations sign-in expired. Sign in again before connecting this account.')
    const response = await fetch(`${workerApiUrl}/oauth/meta/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${data.session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, accountId, platform }),
    })
    const result = await response.json().catch(() => ({})) as { authUrl?: string; error?: string }
    if (!response.ok || !result.authUrl) throw new Error(result.error || `Meta authorization could not start (${response.status}).`)
    return { authUrl: result.authUrl }
  },
  async generateYoutubeCopy(input: { field: 'title' | 'description'; brief: string; videoName?: string }): Promise<string> {
    if (!workerApiUrl) throw new Error('AI writing needs the hosted worker. Ask the site administrator to set VITE_WORKER_API_URL and redeploy the website.')
    const { supabase: client, workspaceId } = requireCloudIdentity()
    const accessToken = await getStorageAccessToken(client, 'Could not read your secure session')
    const response = await postWorkerJson(`${workerApiUrl}/ai/youtube-copy`, workspaceId, accessToken, { ...input }, 'AI writing')
    const result = response as { value?: string }
    if (!result.value) throw new Error('Cloudflare AI did not return draft text. Add a little more detail to your summary and try again.')
    return result.value
  },
  async scheduleYoutubeDelivery(): Promise<never> { throw new Error('Cloud scheduled publishing is not active until the hosted worker is deployed.') },
  async refreshYoutubeDelivery(): Promise<never> { throw new Error('Cloud delivery status is not available until the hosted publishing worker is deployed.') },
}
