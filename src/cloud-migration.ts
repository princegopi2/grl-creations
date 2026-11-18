import { getCloudWorkspaceId } from './cloud-client'
import { cloudStore, cloudVideoUploadLimit } from './cloud-store'
import { localStore, type GenerationDraft, type PostRecord, type VideoRecord } from './local-store'

type LocalSnapshot = { videos: VideoRecord[]; posts: PostRecord[]; accounts: Awaited<ReturnType<typeof localStore.getAccounts>>; generationDrafts: GenerationDraft[] }

export type LocalImportPreview = {
  videos: number
  totalVideoBytes: number
  videosAboveCloudLimit: number
  cloudPerVideoLimitBytes: number
  accounts: number
  posts: number
  generationDrafts: number
  protectedPosts: number
}

export type LocalImportResult = {
  videosCopied: number
  videosAlreadyPresent: number
  videosSkippedTooLarge: number
  accountsCopied: number
  accountsAlreadyPresent: number
  postsCopied: number
  postsAlreadyPresent: number
  generationDraftsCopied: number
  generationDraftsAlreadyPresent: number
  postsSkippedProtected: number
  schedulesSavedAsDrafts: number
}

function mappingKey() {
  return `dayframe-local-cloud-import-map:${getCloudWorkspaceId()}`
}

function loadIdMap(): Record<string, Record<string, string>> {
  try { return JSON.parse(localStorage.getItem(mappingKey()) ?? '{}') as Record<string, Record<string, string>> }
  catch { return {} }
}

function sourceCloudId(kind: string, sourceId: string, ids: Record<string, Record<string, string>>) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sourceId)) return sourceId
  ids[kind] ??= {}
  ids[kind][sourceId] ??= crypto.randomUUID()
  localStorage.setItem(mappingKey(), JSON.stringify(ids))
  return ids[kind][sourceId]
}

async function getLocalSnapshot(): Promise<LocalSnapshot> {
  try {
    const [videos, posts, accounts, generationDrafts] = await Promise.all([localStore.getVideos(), localStore.getPosts(), localStore.getAccounts(), localStore.getGenerationDrafts()])
    return { videos, posts, accounts, generationDrafts }
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : ''
    throw new Error(`Could not read the local GRL Creations library${detail}. Open cloud GRL Creations on the same PC while its local GRL Creations service is running.`)
  }
}

export async function previewLocalImport(): Promise<LocalImportPreview> {
  const { videos, posts, accounts, generationDrafts } = await getLocalSnapshot()
  return {
    videos: videos.length,
    totalVideoBytes: videos.reduce((total, video) => total + video.size, 0),
    videosAboveCloudLimit: videos.filter((video) => video.size > cloudVideoUploadLimit).length,
    cloudPerVideoLimitBytes: cloudVideoUploadLimit,
    accounts: accounts.length,
    posts: posts.length,
    generationDrafts: generationDrafts.length,
    protectedPosts: posts.filter((post) => post.deliveryRecords?.some((delivery) => ['Publishing', 'Queued', 'Published'].includes(delivery.status) || delivery.reviewRequired)).length,
  }
}

export async function copyLocalLibraryToCloud(onProgress: (message: string) => void): Promise<LocalImportResult> {
  const { videos, posts, accounts, generationDrafts } = await getLocalSnapshot()
  const [cloudVideos, cloudPosts, cloudAccounts, cloudGenerationDrafts] = await Promise.all([cloudStore.getVideos(), cloudStore.getPosts(), cloudStore.getAccounts(), cloudStore.getGenerationDrafts()])
  const ids = loadIdMap()
  const result: LocalImportResult = {
    videosCopied: 0, videosAlreadyPresent: 0, videosSkippedTooLarge: 0, accountsCopied: 0, accountsAlreadyPresent: 0,
    postsCopied: 0, postsAlreadyPresent: 0, generationDraftsCopied: 0, generationDraftsAlreadyPresent: 0,
    postsSkippedProtected: 0, schedulesSavedAsDrafts: 0,
  }
  const videoIds = new Map<string, string>()
  const accountIds = new Map<string, string>()
  const cloudVideoIds = new Set<string>(cloudVideos.map((video) => video.id))
  const cloudPostIds = new Set<string>(cloudPosts.map((post) => post.id))
  const cloudAccountIds = new Set<string>(cloudAccounts.map((account) => account.id))
  const cloudGenerationDraftIds = new Set<string>(cloudGenerationDrafts.map((draft) => draft.id))

  for (let index = 0; index < generationDrafts.length; index += 1) {
    const draft = generationDrafts[index]
    const stableId = sourceCloudId('generation-drafts', draft.id, ids)
    if (cloudGenerationDraftIds.has(stableId)) {
      result.generationDraftsAlreadyPresent += 1
      continue
    }
    onProgress(`Copying AI prompt ${index + 1} of ${generationDrafts.length}`)
    const copied = await cloudStore.importGenerationDraft({ id: stableId, provider: draft.provider, prompt: draft.prompt })
    cloudGenerationDraftIds.add(copied.id)
    result.generationDraftsCopied += 1
  }

  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]
    const stableId = sourceCloudId('accounts', account.id, ids)
    if (cloudAccountIds.has(stableId)) {
      accountIds.set(account.id, stableId)
      result.accountsAlreadyPresent += 1
      continue
    }
    onProgress(`Copying account profile ${index + 1} of ${accounts.length}: ${account.displayName}`)
    const copied = await cloudStore.saveAccount(account.platform, account.displayName, stableId)
    cloudAccountIds.add(copied.id)
    accountIds.set(account.id, copied.id)
    result.accountsCopied += 1
  }

  for (let index = 0; index < videos.length; index += 1) {
    const video = videos[index]
    const stableId = sourceCloudId('videos', video.id, ids)
    if (cloudVideoIds.has(stableId)) {
      videoIds.set(video.id, stableId)
      result.videosAlreadyPresent += 1
      continue
    }
    if (video.size > cloudVideoUploadLimit) {
      result.videosSkippedTooLarge += 1
      continue
    }
    onProgress(`Copying video ${index + 1} of ${videos.length}: ${video.name}`)
    if (!video.contentUrl) throw new Error(`Could not locate local video “${video.name}” for the cloud copy.`)
    const response = await fetch(video.contentUrl, { cache: 'no-store' })
    if (!response.ok) throw new Error(`Could not read local video “${video.name}” (HTTP ${response.status}).`)
    const reader = response.body?.getReader()
    if (!reader) throw new Error(`Could not stream local video “${video.name}” to cloud storage.`)
    const actualSize = Number(response.headers.get('content-length'))
    if (Number.isSafeInteger(actualSize) && actualSize > 0 && actualSize !== video.size) {
      await reader.cancel()
      throw new Error(`The local file size for “${video.name}” changed during the copy. Review the local library, then retry.`)
    }
    const copied = await cloudStore.saveVideoStream({ id: stableId, name: video.name, mimeType: video.mimeType, size: video.size }, reader, (loaded, total) => onProgress(`Uploading ${video.name}: ${Math.round(loaded / Math.max(total, 1) * 100)}%`))
    cloudVideoIds.add(copied.id)
    videoIds.set(video.id, copied.id)
    result.videosCopied += 1
  }

  for (let index = 0; index < posts.length; index += 1) {
    const post = posts[index]
    if (post.deliveryRecords?.some((delivery) => ['Publishing', 'Queued', 'Published'].includes(delivery.status) || delivery.reviewRequired)) {
      result.postsSkippedProtected += 1
      continue
    }
    const stableId = sourceCloudId('posts', post.id, ids)
    if (cloudPostIds.has(stableId)) {
      result.postsAlreadyPresent += 1
      continue
    }
    onProgress(`Copying post plan ${index + 1} of ${posts.length}: ${post.title}`)
    const videoId = post.videoId ? videoIds.get(post.videoId) ?? null : null
    const targetAccountIds = (post.targetAccountIds ?? (post.accountId ? [post.accountId] : []))
      .map((id) => accountIds.get(id))
      .filter((id): id is string => Boolean(id))
    const validSchedule = post.status === 'Scheduled' && Boolean(post.scheduledAt && Date.parse(post.scheduledAt) > Date.now()) && Boolean(videoId)
    const copied = await cloudStore.savePost({
      ...post,
      id: stableId,
      videoId,
      targetAccountIds,
      accountId: targetAccountIds[0] ?? null,
      status: validSchedule ? 'Scheduled' : 'Draft',
      scheduledAt: validSchedule ? post.scheduledAt : null,
      autoPublish: false,
      deliveryRecords: undefined,
    })
    cloudPostIds.add(copied.id)
    result.postsCopied += 1
    if (post.status === 'Scheduled' && !validSchedule) result.schedulesSavedAsDrafts += 1
  }

  return result
}
