import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { localStore, type AccountRecord, type LocalStorageInfo, type PostRecord, type SocialPlatform, type VideoRecord } from './local-store'
import CloudGate from './CloudGate'
import { cloudConfigured, supabase } from './cloud-client'
import { cloudStore, cloudVideoLimitLabel, cloudStorageQuotaBytes, cloudYoutubeConnectionAvailable, cloudMetaConnectionAvailable } from './cloud-store'
import CloudLibraryImport from './CloudLibraryImport'
import GenerationStudio from './GenerationStudio'
import './App.css'
import './management.css'
import './media-preview.css'

type View = 'Overview' | 'Calendar' | 'Video library' | 'AI Studio' | 'Accounts' | 'Settings'
type VideoPreview = { video: VideoRecord; url: string }

type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }> }

const navItems: { label: View; icon: string }[] = [
  { label: 'Overview', icon: '⌂' },
  { label: 'Calendar', icon: '▦' },
  { label: 'Video library', icon: '▻' },
  { label: 'AI Studio', icon: '✦' },
  { label: 'Accounts', icon: '◎' },
]

function localDayKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function platformColor(platform: SocialPlatform) {
  return platform === 'Instagram' ? 'violet' : platform === 'Facebook' ? 'blue' : platform === 'Threads' || platform === 'TikTok' ? 'dark' : 'coral'
}

function platformMark(platform: SocialPlatform) {
  return platform === 'YouTube' ? '▶' : platform === 'Instagram' ? '◎' : platform === 'Facebook' ? 'f' : platform === 'Threads' ? '@' : '♪'
}

function humanTime(isoDate: string | null) {
  return isoDate ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(isoDate)) : 'Draft'
}

function formatBytes(bytes: number) {
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function localInputDateTime(isoDate: string | null) {
  if (!isoDate) return ''
  const date = new Date(isoDate)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

function hasUnmanagedDelivery(post: PostRecord) {
  return post.deliveryRecords?.some((delivery) => ['Publishing', 'Queued', 'Published'].includes(delivery.status) || delivery.reviewRequired) ?? false
}

function hasOutstandingDelivery(post: PostRecord) {
  return post.deliveryRecords?.some((delivery) => ['Publishing', 'Planned', 'Needs connection', 'Failed'].includes(delivery.status) || delivery.reviewRequired) ?? false
}

function StudioApp({ store, cloudMode = false, cloudWorkspaceName, userEmail = '', onSignOut, onSwitchWorkspace, onDeleteWorkspace }: { store: Omit<typeof localStore, 'getStorageInfo'>; cloudMode?: boolean; cloudWorkspaceName?: string; userEmail?: string; onSignOut?: () => Promise<void>; onSwitchWorkspace?: () => void; onDeleteWorkspace?: () => Promise<void> }) {
  const [view, setView] = useState<View>(() => new URLSearchParams(window.location.search).has('dayframeYoutube') || new URLSearchParams(window.location.search).has('dayframeMeta') ? 'Accounts' : 'Overview')
  const [posts, setPosts] = useState<PostRecord[]>([])
  const [files, setFiles] = useState<VideoRecord[]>([])
  const [videoSearch, setVideoSearch] = useState('')
  const [accounts, setAccounts] = useState<AccountRecord[]>([])
  const [accountPlatformToAdd, setAccountPlatformToAdd] = useState<SocialPlatform | null>(null)
  const [uploadProgress, setUploadProgress] = useState<{ name: string; loaded: number; total: number; index: number; count: number } | null>(null)
  const [cloudUsage, setCloudUsage] = useState<Awaited<ReturnType<typeof cloudStore.getCloudStorageUsage>> | null>(null)
  const [renamingVideo, setRenamingVideo] = useState<VideoRecord | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [showComposer, setShowComposer] = useState(false)
  const [aiDrafting, setAiDrafting] = useState<'title' | 'description' | null>(null)
  const [infoPanel, setInfoPanel] = useState<'help' | 'roadmap' | null>(null)
  const [editingPost, setEditingPost] = useState<PostRecord | null>(null)
  const [copySourcePost, setCopySourcePost] = useState<PostRecord | null>(null)
  const [previewVideo, setPreviewVideo] = useState<VideoPreview | null>(null)
  const [toast, setToast] = useState('')
  const [loading, setLoading] = useState(true)
  const [weekOffset, setWeekOffset] = useState(0)
  const [composerPlatform, setComposerPlatform] = useState<SocialPlatform>('YouTube')
  const [workspaceName, setWorkspaceName] = useState(() => cloudWorkspaceName ?? localStorage.getItem('dayframe-workspace-name') ?? 'GRL Creations')
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null)
  const [deletingWorkspace, setDeletingWorkspace] = useState(false)
  const [localStorageInfo, setLocalStorageInfo] = useState<LocalStorageInfo | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const postForm = useRef<HTMLFormElement>(null)

  useEffect(() => {
    const onInstallPrompt = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as InstallPromptEvent)
    }
    const onInstalled = () => setInstallPrompt(null)
    window.addEventListener('beforeinstallprompt', onInstallPrompt)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onInstallPrompt)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  async function installApp() {
    if (!installPrompt) {
      notify('See the install steps in Settings. GRL Creations must be hosted online first.')
      return
    }
    await installPrompt.prompt()
    const choice = await installPrompt.userChoice
    setInstallPrompt(null)
    if (choice.outcome === 'accepted') notify('GRL Creations was added to your apps.')
  }

  const scheduledCount = useMemo(() => posts.filter((post) => post.status === 'Scheduled').length, [posts])
  const filteredFiles = files.filter((file) => file.name.toLocaleLowerCase().includes(videoSearch.trim().toLocaleLowerCase()))
  const connectedAccountCount = accounts.filter((account) => account.status === 'Connected').length
  const setupDoneCount = Number(files.length > 0) + Number(accounts.length > 0) + Number(posts.length > 0)
  const today = new Date()
  const tomorrow = new Date(today)
  tomorrow.setDate(today.getDate() + 1)
  const todayKey = localDayKey(today)
  const tomorrowKey = localDayKey(tomorrow)
  const todayPosts = posts.filter((post) => post.scheduledAt && localDayKey(new Date(post.scheduledAt)) === todayKey)
  const tomorrowPosts = posts.filter((post) => post.scheduledAt && localDayKey(new Date(post.scheduledAt)) === tomorrowKey)
  const weekStart = new Date(today)
  weekStart.setDate(today.getDate() - ((today.getDay() + 6) % 7) + (weekOffset * 7))
  const weekDays = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(weekStart)
    date.setDate(weekStart.getDate() + index)
    return date
  })
  const monthTitle = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(weekDays[0])

  useEffect(() => {
    const oauthResult = new URLSearchParams(window.location.search).get('dayframeYoutube')
    const metaResult = new URLSearchParams(window.location.search).get('dayframeMeta')
    if (oauthResult || metaResult) {
      window.history.replaceState({}, '', window.location.pathname)
      if (oauthResult) notify(oauthResult === 'connected' ? 'YouTube channel connected.' : 'YouTube connection did not finish. Check the setup and try again.')
      else notify(metaResult === 'connected' ? 'Meta account connected.' : 'Meta connection did not finish. Confirm the profile name matches the Page or professional Instagram username, then try again.')
    }
    Promise.all([store.getVideos(), store.getPosts(), store.getAccounts(), cloudMode ? cloudStore.getCloudStorageUsage() : Promise.resolve(null)])
      .then(([savedVideos, savedPosts, savedAccounts, usage]) => {
        setFiles(savedVideos.sort((a, b) => b.addedAt.localeCompare(a.addedAt)))
        setPosts(savedPosts.sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)))
        setAccounts(savedAccounts)
        setCloudUsage(usage)
      })
      .catch((error: unknown) => notify(error instanceof Error ? error.message : 'Could not load GRL Creations data.'))
      .finally(() => setLoading(false))
  }, [store])

  useEffect(() => {
    let disposed = false
    const refreshDeliveryState = () => {
      if (document.visibilityState !== 'visible') return
      void Promise.all([store.getPosts(), store.getAccounts()]).then(([savedPosts, savedAccounts]) => {
        if (!disposed) {
          setPosts(savedPosts.sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)))
          setAccounts(savedAccounts)
        }
      }).catch(() => { /* keep the last visible state while the local service is unavailable */ })
    }
    const timer = window.setInterval(refreshDeliveryState, 15_000)
    document.addEventListener('visibilitychange', refreshDeliveryState)
    return () => {
      disposed = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshDeliveryState)
    }
  }, [store])

  useEffect(() => {
    if (cloudMode) return
    let disposed = false
    void localStore.getStorageInfo().then((info) => {
      if (!disposed) setLocalStorageInfo(info)
    }).catch(() => { if (!disposed) setLocalStorageInfo(null) })
    return () => { disposed = true }
  }, [cloudMode, files.length])

  function notify(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(''), 2800)
  }

  async function confirmDeleteWorkspace() {
    const name = cloudWorkspaceName ?? 'this workspace'
    const accepted = window.confirm(`Permanently delete “${name}” and its stored videos, plans, prompt drafts, connected profiles, and workspace members? Posts already published to social platforms will remain there. This cannot be undone.`)
    if (!accepted) return
    const typedName = window.prompt(`To confirm, type the workspace name exactly:\n${name}`)
    if (typedName !== name) {
      if (typedName !== null) notify('The workspace name did not match. Nothing was deleted.')
      return
    }
    setDeletingWorkspace(true)
    try {
      await onDeleteWorkspace?.()
      notify('Workspace and its stored data were deleted.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not delete the workspace. You can retry from Settings.')
    } finally {
      setDeletingWorkspace(false)
    }
  }

  async function addFiles(selected: FileList | null) {
    if (!selected?.length) return
    const videos = Array.from(selected).filter((file) => file.type.startsWith('video/'))
    if (!videos.length) {
      notify('Choose a video file such as MP4 or MOV.')
      return
    }
    const saved: VideoRecord[] = []
    const failures: { name: string; message: string }[] = []
    for (const [index, file] of videos.entries()) {
      setUploadProgress({ name: file.name, loaded: 0, total: file.size, index: index + 1, count: videos.length })
      try {
        saved.push(await store.saveVideo(file, (loaded, total) => setUploadProgress({ name: file.name, loaded, total, index: index + 1, count: videos.length })))
      } catch (error) {
        failures.push({ name: file.name, message: error instanceof Error ? error.message : 'Could not save this video.' })
      }
    }
    setUploadProgress(null)
    if (cloudMode) void cloudStore.getCloudStorageUsage().then(setCloudUsage).catch(() => undefined)
    if (saved.length) {
      setFiles((current) => [...saved, ...current])
      setView('Video library')
    }
    const skipped = selected.length - videos.length
    const messages = [
      saved.length ? `${saved.length} video${saved.length === 1 ? '' : 's'} saved ${cloudMode ? 'to your cloud workspace.' : 'on this computer.'}` : '',
      failures.length ? `${failures.length} could not be saved. ${failures[0].name}: ${failures[0].message}` : '',
      skipped ? `${skipped} non-video file${skipped === 1 ? '' : 's'} skipped. Choose MP4, MOV, M4V, or WebM.` : '',
    ].filter(Boolean)
    notify(messages.join(' '))
  }

  function savePostForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') || '').trim()
    const caption = String(form.get('caption') || '').trim()
    const fallbackPlatform = String(form.get('platform') || 'YouTube') as SocialPlatform
    const targetAccountIds = form.getAll('targetAccountIds').map(String)
    const selectedAccounts = accounts.filter((account) => targetAccountIds.includes(account.id))
    const platform = selectedAccounts[0]?.platform ?? fallbackPlatform
    const localDateTime = String(form.get('scheduledAt') || '')
    const autoPublish = form.get('autoPublish') === 'on'
    const videoId = String(form.get('videoId') || '') || null
    if (!title) return
    const sendsToYoutube = autoPublish || targetAccountIds.some((accountId) => accounts.some((account) => account.id === accountId && account.platform === 'YouTube')) || (!targetAccountIds.length && platform === 'YouTube')
    if (sendsToYoutube && [...title].length > 100) {
      notify('YouTube titles can be at most 100 characters. Shorten the title before saving this YouTube plan.')
      return
    }
    if (sendsToYoutube && /[<>]/.test(title + caption)) {
      notify('YouTube titles and descriptions cannot contain < or > characters.')
      return
    }
    if (sendsToYoutube && new TextEncoder().encode(caption).length > 5000) {
      notify('YouTube descriptions can be at most 5,000 UTF-8 bytes. Shorten the caption before saving this YouTube plan.')
      return
    }
    if (localDateTime && !videoId) {
      notify('Choose a video before adding a dated plan, or leave the date empty to save a draft.')
      return
    }
    if (localDateTime && new Date(localDateTime).getTime() <= Date.now()) {
      notify('Choose a future date and time.')
      return
    }
    if (autoPublish && !localDateTime) {
      notify('Choose a future date and time before enabling automatic publishing.')
      return
    }
    const supportedCloudPlatforms: SocialPlatform[] = ['YouTube', 'Instagram', 'Facebook', 'Threads']
    if (autoPublish && !targetAccountIds.some((accountId) => accounts.some((account) => account.id === accountId && supportedCloudPlatforms.includes(account.platform)))) {
      notify('Select at least one connected YouTube, Instagram, Facebook Page, or Threads profile before enabling cloud scheduling.')
      return
    }
    if (autoPublish && selectedAccounts.some((account) => !supportedCloudPlatforms.includes(account.platform))) {
      notify('Automatic publishing is not yet enabled for one of the selected platforms. Remove that profile or save without automatic publishing.')
      return
    }
    if (autoPublish && !cloudMode && selectedAccounts.some((account) => account.platform !== 'YouTube')) {
      notify('Automatic publishing from this computer currently supports YouTube only. Use the hosted GRL Creations website for Meta publishing.')
      return
    }
    if (autoPublish && selectedAccounts.some((account) => account.status !== 'Connected')) {
      notify('Connect every selected profile before enabling automatic scheduling. This plan was not saved.')
      return
    }
    const post: PostRecord = {
      id: editingPost?.id ?? crypto.randomUUID(),
      title,
      caption,
      platform,
      accountId: targetAccountIds[0] ?? null,
      targetAccountIds,
      scheduledAt: localDateTime ? new Date(localDateTime).toISOString() : null,
      autoPublish,
      status: localDateTime ? 'Scheduled' : 'Draft',
      videoId,
      createdAt: editingPost?.createdAt ?? new Date().toISOString(),
    }
    store.savePost(post).then((savedPost) => {
      setPosts((current) => [...current.filter((item) => item.id !== post.id), savedPost].sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)))
      setShowComposer(false)
      setEditingPost(null)
      setCopySourcePost(null)
      setView('Calendar')
      notify(post.autoPublish ? cloudMode ? 'Plan saved. The cloud worker will publish it to each selected connected account at the scheduled time.' : 'Automatic publishing from this computer currently supports YouTube only.' : editingPost ? 'Post updated.' : copySourcePost ? 'New platform draft saved. The original post is unchanged.' : post.scheduledAt ? cloudMode ? 'Plan saved to your cloud workspace.' : 'Plan saved. Publishing is manual unless you enable automatic YouTube scheduling.' : 'Draft saved.')
    }).catch((error: unknown) => notify(error instanceof Error ? error.message : 'The post could not be saved.'))
  }

  function openNewPost() {
    setEditingPost(null)
    setCopySourcePost(null)
    setComposerPlatform('YouTube')
    setShowComposer(true)
  }

  function openEditPost(post: PostRecord) {
    if (hasUnmanagedDelivery(post)) {
      notify('This post has a YouTube delivery to manage or review. Refresh it and resolve it in YouTube Studio before editing.')
      return
    }
    setCopySourcePost(null)
    setEditingPost(post)
    setComposerPlatform(post.platform)
    setShowComposer(true)
  }

  function reusePostForAnotherPlatform(post: PostRecord) {
    setEditingPost(null)
    setCopySourcePost(post)
    const platforms: SocialPlatform[] = ['YouTube', 'Instagram', 'Facebook', 'Threads', 'TikTok']
    const otherPlatform = platforms.find((platform) => platform !== post.platform && accounts.some((account) => account.platform === platform))
      ?? platforms.find((platform) => platform !== post.platform)!
    setComposerPlatform(otherPlatform)
    setShowComposer(true)
  }

  function addAccount(platform: SocialPlatform) {
    setAccountPlatformToAdd(platform)
  }

  async function saveAccountForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!accountPlatformToAdd) return
    const displayName = String(new FormData(event.currentTarget).get('displayName') ?? '').trim()
    if (!displayName) return
    try {
      const account = await store.saveAccount(accountPlatformToAdd, displayName)
      setAccounts((current) => [...current, account])
      setAccountPlatformToAdd(null)
      notify(`${accountPlatformToAdd} profile added. Connect it separately to authorize publishing.`)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The account profile could not be saved.')
    }
  }

  async function connectYoutube(account: AccountRecord) {
    try {
      const result = await store.startYoutubeConnection(account.id)
      window.location.assign(result.authUrl)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'YouTube connection could not start.')
    }
  }

  async function connectMeta(account: AccountRecord) {
    if (!['Instagram', 'Facebook', 'Threads'].includes(account.platform)) return
    try {
      const result = await cloudStore.startMetaConnection(account.id, account.platform as 'Instagram' | 'Facebook' | 'Threads')
      window.location.assign(result.authUrl)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Meta authorization could not start.')
    }
  }

  async function draftYoutubeField(field: 'title' | 'description') {
    const form = postForm.current
    if (!form) return
    const values = new FormData(form)
    const brief = String(values.get('aiBrief') || '').trim()
    const videoId = String(values.get('videoId') || '')
    const videoName = files.find((file) => file.id === videoId)?.name
    if (!brief) {
      notify('Add a short video summary or key points first, then ask AI to draft the title or description.')
      return
    }
    setAiDrafting(field)
    try {
      const value = await cloudStore.generateYoutubeCopy({ field, brief, videoName })
      const target = form.elements.namedItem(field === 'title' ? 'title' : 'caption')
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) target.value = value
      notify(field === 'title' ? 'AI title draft added. Review it before saving.' : 'AI description draft added. Review it before saving.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'AI could not draft this text.')
    } finally {
      setAiDrafting(null)
    }
  }

  async function scheduleYoutube(post: PostRecord, deliveryId: string, accountName: string) {
    const when = post.scheduledAt ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(post.scheduledAt)) : 'the selected time'
    if (!window.confirm(`Upload “${post.title}” to ${accountName} now? YouTube will keep it private until ${when}, then publish it automatically.`)) return
    try {
      await store.scheduleYoutubeDelivery(deliveryId)
      const refreshedPosts = await store.getPosts()
      setPosts(refreshedPosts.sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)))
      notify(`Video uploaded to YouTube and scheduled for ${when}.`)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The YouTube schedule could not be created.')
      try { setPosts(await store.getPosts()) } catch { /* retain the current view if refresh fails */ }
      try { setAccounts(await store.getAccounts()) } catch { /* retain the current account list if refresh fails */ }
    }
  }

  async function refreshYoutubeStatus(deliveryId: string) {
    try {
      const result = await store.refreshYoutubeDelivery(deliveryId)
      const refreshedPosts = await store.getPosts()
      setPosts(refreshedPosts.sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)))
      notify(result.message || (result.status === 'Published' ? 'YouTube confirms this video is public.' : 'YouTube is still processing or holding this video for its scheduled time.'))
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The YouTube status could not be refreshed.')
      try { setAccounts(await store.getAccounts()) } catch { /* retain the current account list if refresh fails */ }
    }
  }

  async function removeAccount(account: AccountRecord) {
    if (posts.some((post) => post.deliveryRecords?.some((delivery) => delivery.accountId === account.id && (['Publishing', 'Queued', 'Published'].includes(delivery.status) || delivery.reviewRequired)))) {
      notify('This account has a YouTube delivery to manage or review. Refresh it and resolve it in YouTube Studio before removing the profile.')
      return
    }
    if (!window.confirm(`Remove the ${account.platform} profile “${account.displayName}”? Saved posts will lose this target. If connected, GRL Creations will also ask Google to revoke its access.`)) return
    try {
      const result = await store.deleteAccount(account.id)
      setAccounts((current) => current.filter((item) => item.id !== account.id))
      setPosts((current) => current.map((post) => {
        const targetAccountIds = (post.targetAccountIds ?? (post.accountId ? [post.accountId] : [])).filter((id) => id !== account.id)
        return { ...post, targetAccountIds, accountId: targetAccountIds[0] ?? null }
      }))
      notify(result.revoked ? 'Account profile removed and access revoked.' : 'Profile removed locally. Revoke GRL Creations in your Google Account permissions if needed.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The account profile could not be removed.')
    }
  }

  async function openVideoPreview(video: VideoRecord) {
    try {
      const url = await store.getVideoUrl(video)
      setPreviewVideo({ video, url })
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not open this video preview.')
    }
  }

  async function removePost(post: PostRecord) {
    if (hasUnmanagedDelivery(post)) {
      notify('This post has a YouTube delivery to manage or review. Refresh it and resolve it in YouTube Studio before removing it.')
      return
    }
    if (!window.confirm(`Delete the ${post.status.toLowerCase()} “${post.title}” from ${cloudMode ? 'your GRL Creations workspace' : 'your local GRL Creations workspace'}?`)) return
    try {
      await store.deletePost(post.id)
      setPosts((current) => current.filter((item) => item.id !== post.id))
      notify('Post removed.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The post could not be removed.')
    }
  }

  function openRenameVideo(video: VideoRecord) {
    setRenamingVideo(video)
    const match = video.name.match(/(\.[a-zA-Z0-9]{1,10})$/)
    setRenameValue(match ? video.name.slice(0, -match[1].length) : video.name)
  }

  async function renameSelectedVideo() {
    const video = renamingVideo
    if (!video) return
    const trimmed = renameValue.trim()
    if (!trimmed) { notify('Enter a name for this video.'); return }
    if (trimmed.length > 240) { notify('Video names can be at most 240 characters.'); return }
    if (/[\u0000-\u001f\u007f<>]/.test(trimmed)) { notify('Video names cannot contain control characters or angle brackets.'); return }
    const match = video.name.match(/(\.[a-zA-Z0-9]{1,10})$/)
    const finalName = match && !trimmed.toLowerCase().endsWith(match[1].toLowerCase()) ? `${trimmed}${match[1]}` : trimmed
    try {
      const updated = await store.renameVideo(video.id, finalName)
      setFiles((current) => current.map((item) => item.id === video.id ? updated : item))
      setRenamingVideo(null)
      notify('Video renamed. Its saved file and post plans were left unchanged.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The video could not be renamed.')
    }
  }

  async function removeVideo(video: VideoRecord) {
    const linked = posts.filter((post) => post.videoId === video.id)
    if (linked.some(hasOutstandingDelivery)) {
      notify('This video is still needed by a planned YouTube upload or a delivery that needs review. Resolve those deliveries before removing the source file.')
      return
    }
    const remotelyScheduled = linked.filter((post) => post.deliveryRecords?.some((delivery) => delivery.status === 'Queued' || delivery.status === 'Published')).length
    const localPlans = linked.length - remotelyScheduled
    const warning = [localPlans ? ` It will turn ${localPlans} local plan${localPlans === 1 ? '' : 's'} back into drafts.` : '', remotelyScheduled ? ` ${remotelyScheduled} YouTube upload${remotelyScheduled === 1 ? ' has' : 's have'} already reached YouTube and will remain there.` : ''].join('')
    if (!window.confirm(`Remove “${video.name}” from ${cloudMode ? 'your cloud GRL Creations library' : 'your local GRL Creations library'}?${warning}`)) return
    try {
      await store.deleteVideo(video.id)
      setFiles((current) => current.filter((item) => item.id !== video.id))
      setPosts(await store.getPosts())
      if (cloudMode) void cloudStore.getCloudStorageUsage().then(setCloudUsage).catch(() => undefined)
      notify(cloudMode ? 'Video removed from your cloud library.' : 'Video removed from the local library.')
    } catch (error) {
      notify(error instanceof Error ? error.message : 'The video could not be removed.')
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <button className="brand" onClick={() => setView('Overview')} aria-label="Go to overview">
          <span className="brand-mark"><span /></span>
          <span>GRL Creations</span>
        </button>
        <div className="workspace-label">WORKSPACE</div>
        <div className="workspace-picker" aria-label={`Current workspace: ${workspaceName}`}><span className="workspace-avatar">{workspaceName.slice(0, 1).toUpperCase()}</span><span><strong>{workspaceName}</strong><small>Personal workspace</small></span></div>
        <div className="nav-label">MENU</div>
        <nav className="main-nav" aria-label="Main navigation">
          {navItems.map((item) => <button key={item.label} className={`nav-item ${view === item.label ? 'active' : ''}`} onClick={() => setView(item.label)}><span className="nav-icon">{item.icon}</span>{item.label}{item.label === 'Calendar' && <span className="nav-count">{scheduledCount}</span>}</button>)}
        </nav>
        <div className="nav-label accounts-label">ACCOUNT PROFILES <button aria-label="Add account profile" onClick={() => setView('Accounts')}>＋</button></div>
        {accounts.slice(0, 3).map((account) => <div className="account-mini" key={account.id}><span className={`platform-badge ${account.platform === 'YouTube' ? 'youtube' : account.platform === 'Instagram' ? 'instagram' : account.platform === 'Facebook' ? 'blue' : 'dark'}`}>{platformMark(account.platform)}</span><span><strong>{account.displayName}</strong><small>{account.platform} · {account.status}</small></span><i className={account.status === 'Connected' ? 'connected' : ''} /></div>)}
        {accounts.length === 0 && <div className="account-empty">No profiles added</div>}
        <button className="connect-more" onClick={() => setView('Accounts')}>{accounts.length > 3 ? `Manage all ${accounts.length} profiles` : accounts.length > 0 ? '＋ Add another profile' : '＋ Add an account profile'}</button>
        <div className="sidebar-spacer" />
        <div className="trial-card"><span className="sparkle">✳</span><strong>Your creator space</strong><p>Plan, organize, and get every post ready to go.</p><button onClick={() => setInfoPanel('roadmap')}>Explore the roadmap <span>↗</span></button></div>
        <button className={`nav-item settings-link ${view === 'Settings' ? 'active' : ''}`} onClick={() => setView('Settings')}><span className="nav-icon">⚙</span>Settings</button>
        <button className="profile-row" onClick={() => setView('Settings')} aria-label="Open workspace settings"><span className="profile-avatar">{workspaceName.slice(0, 1).toUpperCase()}</span><span><strong>{workspaceName}</strong><small>Personal workspace · Settings</small></span><span className="more">⚙</span></button>
      </aside>

      <main className="main-content" aria-busy={loading}>
        <header className="topbar">
          <div className="breadcrumb">Workspace <span>/</span> <strong>{view}</strong></div>
          <div className="top-actions">{installPrompt && <button className="install-button" onClick={() => void installApp()}>Install app</button>}<button className="help-button" onClick={() => setInfoPanel('help')}>? <span>Help</span></button><span className="top-avatar" title={workspaceName} aria-label={workspaceName}>{workspaceName.trim().charAt(0).toUpperCase() || 'D'}</span></div>
        </header>

        <div className="page-wrap">
          {view === 'Overview' && <>
            <div className="welcome-row"><div><div className="eyebrow">{new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(today).toUpperCase()}</div><h1>Your content, <em>in rhythm.</em></h1><p className="page-subtitle">A calm place to prepare what you want to share next.</p></div><button className="primary-button" onClick={openNewPost}><span>＋</span> Create a post</button></div>
            <section className="stat-grid" aria-label="Posting overview">
              <article className="stat-card"><div className="stat-top"><span>PLANNED POSTS</span><span className="stat-icon green">✓</span></div><strong>{scheduledCount.toString().padStart(2, '0')}</strong><p>posts with a date and time</p><div className="stat-foot"><span className="tiny-dot green-dot" /> {cloudMode ? 'Synced to this workspace' : 'Saved on this device'}</div></article>
              <article className="stat-card"><div className="stat-top"><span>IN YOUR LIBRARY</span><span className="stat-icon peach">▣</span></div><strong>{files.length.toString().padStart(2, '0')}</strong><p>{cloudMode ? 'videos in your workspace' : 'videos saved locally'}</p><div className="stat-foot"><span className="stat-muted">{cloudMode ? 'Private cloud library' : 'Files stay on this device for now.'}</span></div></article>
              <article className="stat-card"><div className="stat-top"><span>ACCOUNT PROFILES</span><span className="stat-icon lilac">◎</span></div><strong>{accounts.length.toString().padStart(2, '0')}</strong><p>{connectedAccountCount} connected · {accounts.length - connectedAccountCount} not connected</p><div className="stat-foot"><button className="text-link" onClick={() => setView('Accounts')}>Manage account profiles <span>→</span></button></div></article>
            </section>
            <section className="content-grid">
              <div className="panel schedule-panel">
                <div className="panel-heading"><div><div className="section-kicker">UP NEXT</div><h2>Your schedule</h2></div><button className="view-all" onClick={() => setView('Calendar')}>See calendar <span>→</span></button></div>
                <div className="schedule-date"><span className="date-tile"><strong>{today.getDate()}</strong><small>{new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(today).toUpperCase()}</small></span><span className="date-copy"><strong>Today</strong><small>{todayPosts.length} planned</small></span><span className="date-line" /></div>
                <div className="post-list">{todayPosts.map((post) => <PostRow key={post.id} post={post} cloudMode={cloudMode} accountName={accounts.filter((account) => (post.targetAccountIds ?? [post.accountId]).includes(account.id)).map((account) => account.displayName).join(', ')} onEdit={openEditPost} onDuplicate={reusePostForAnotherPlatform} onDelete={removePost} onScheduleYoutube={scheduleYoutube} onRefreshYoutube={refreshYoutubeStatus} />)}{todayPosts.length === 0 && <div className="empty-small">Nothing planned for today. Use “Create a post” to add one.</div>}</div>
                <div className="schedule-date tomorrow"><span className="date-tile"><strong>{tomorrow.getDate()}</strong><small>{new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(tomorrow).toUpperCase()}</small></span><span className="date-copy"><strong>Tomorrow</strong><small>{tomorrowPosts.length} planned</small></span><span className="date-line" /></div>
                <div className="post-list">{tomorrowPosts.map((post) => <PostRow key={post.id} post={post} cloudMode={cloudMode} accountName={accounts.filter((account) => (post.targetAccountIds ?? [post.accountId]).includes(account.id)).map((account) => account.displayName).join(', ')} onEdit={openEditPost} onDuplicate={reusePostForAnotherPlatform} onDelete={removePost} onScheduleYoutube={scheduleYoutube} onRefreshYoutube={refreshYoutubeStatus} />)}{tomorrowPosts.length === 0 && <div className="empty-small">No posts planned for tomorrow.</div>}</div>
              </div>
              <div className="right-column">
                <div className="panel getting-started"><div className="panel-heading"><div><div className="section-kicker">YOUR FIRST STEPS</div><h2>Let’s set things up</h2></div><span className="setup-percent">{setupDoneCount} / 3</span></div><div className="progress-track"><span style={{ width: `${Math.round(setupDoneCount / 3 * 100)}%` }} /></div><button className={`setup-step ${files.length > 0 ? 'done' : ''}`} onClick={() => fileInput.current?.click()}><span className={files.length > 0 ? 'step-check' : 'step-number'}>{files.length > 0 ? '✓' : '1'}</span><span><strong>Add a video</strong><small>{files.length > 0 ? `${files.length} video${files.length === 1 ? '' : 's'} in your library` : 'Choose an MP4, MOV, M4V, or WebM'}</small></span><span className="step-arrow">{files.length > 0 ? '✓' : '→'}</span></button><button className={`setup-step ${accounts.length > 0 ? 'done' : ''}`} onClick={() => setView('Accounts')}><span className={accounts.length > 0 ? 'step-check' : 'step-number'}>{accounts.length > 0 ? '✓' : '2'}</span><span><strong>Add an account profile</strong><small>{accounts.length > 0 ? `${accounts.length} profile${accounts.length === 1 ? '' : 's'} saved` : cloudMode ? 'Choose a channel; connection setup comes later' : 'Choose a channel; connect it when ready'}</small></span><span className="step-arrow">{accounts.length > 0 ? '✓' : '→'}</span></button><button className={`setup-step ${posts.length > 0 ? 'done' : ''}`} onClick={openNewPost}><span className={posts.length > 0 ? 'step-check' : 'step-number'}>{posts.length > 0 ? '✓' : '3'}</span><span><strong>Create a post plan</strong><small>{posts.length > 0 ? `${posts.length} plan${posts.length === 1 ? '' : 's'} saved` : 'Choose a video, caption, and time'}</small></span><span className="step-arrow">{posts.length > 0 ? '✓' : '→'}</span></button></div>
                <div className="gentle-note"><span className="note-icon">✦</span><div><strong>Built around your pace</strong><p>Prepare once, choose your channels, and keep your publishing plan in one place.</p></div></div>
              </div>
            </section>
            <section className="bottom-banner"><div className="banner-art"><span className="art-sun"/><span className="art-hill hill-one"/><span className="art-hill hill-two"/><span className="art-star">✦</span></div><div><div className="section-kicker">A LITTLE MORE FOCUS</div><h2>Make room for the creative part.</h2><p>Keep your ideas, videos, and posting dates together—without the last-minute scramble.</p></div><button className="banner-button" onClick={() => setView('Video library')}>Open your video library <span>→</span></button></section>
          </>}

          {view === 'Calendar' && <section className="subpage">
            <div className="welcome-row"><div><div className="eyebrow">{cloudMode ? 'YOUR SHARED PLAN' : 'YOUR LOCAL PLAN'}</div><h1>Calendar</h1><p className="page-subtitle">{cloudMode ? 'Plans sync to this workspace on your devices. The hosted worker handles scheduled account publishing while your computer is off.' : 'Plans are saved on this computer. Opted-in YouTube plans upload automatically while GRL Creations is running.'}</p></div><button className="primary-button" onClick={openNewPost}><span>＋</span> Create a post</button></div>
            <div className="panel calendar-panel">
              <div className="calendar-toolbar"><button className="month-button" onClick={() => setWeekOffset((offset) => offset - 1)} aria-label="Previous week">‹</button><strong>{monthTitle}</strong><button className="month-button" onClick={() => setWeekOffset((offset) => offset + 1)} aria-label="Next week">›</button><span className="calendar-spacer"/><button className="today-button" onClick={() => setWeekOffset(0)}>Today</button><span className="week-button active">Week</span></div>
              <div className="week-grid">{weekDays.map((date) => { const dateKey = localDayKey(date); const dayPosts = posts.filter((post) => post.scheduledAt && localDayKey(new Date(post.scheduledAt)) === dateKey); const label = `${new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date).toUpperCase()} ${date.getDate()}`; return <div className="day-column" key={dateKey}><div className={`day-label ${dateKey === todayKey ? 'today-label' : ''}`}>{label}</div><div className="day-content">{dayPosts.map((post) => <div className={`calendar-post ${platformColor(post.platform)}`} key={post.id}><small>{humanTime(post.scheduledAt)}</small><strong>{post.title}</strong><span>{post.platform}</span></div>)}</div></div> })}</div>
            </div>
            <div className="post-management">
              <div className="panel-heading"><div><div className="section-kicker">{cloudMode ? 'WORKSPACE POSTS' : 'LOCAL POSTS'}</div><h2>Drafts and plans</h2></div><span className="post-total">{posts.length} total</span></div>
              {posts.length ? <div className="managed-post-list">{[...posts].sort((a, b) => (a.scheduledAt ?? a.createdAt).localeCompare(b.scheduledAt ?? b.createdAt)).map((post) => <PostRow key={post.id} post={post} cloudMode={cloudMode} accountName={accounts.filter((account) => (post.targetAccountIds ?? [post.accountId]).includes(account.id)).map((account) => account.displayName).join(', ')} onEdit={openEditPost} onDuplicate={reusePostForAnotherPlatform} onDelete={removePost} onScheduleYoutube={scheduleYoutube} onRefreshYoutube={refreshYoutubeStatus} />)}</div> : <div className="empty-small">Your saved drafts and dated plans will appear here.</div>}
            </div>
          </section>}

          {view === 'Video library' && <section className="subpage">
            <div className="welcome-row"><div><div className="eyebrow">YOUR CREATIVE SHELF</div><h1>Video library</h1><p className="page-subtitle">Keep finished videos ready for the right moment.</p></div><button className="primary-button" onClick={() => fileInput.current?.click()}><span>＋</span> Add videos</button></div>
            <div className="library-note"><span>ⓘ</span><p>{cloudMode ? 'Videos are stored in your private workspace. After every selected account confirms it accepted the upload or schedule, GRL Creations removes the source video from this library and cloud storage. Unfinished or unsupported deliveries keep the video here.' : 'Videos are stored by the GRL Creations service on this computer. They are not in cloud storage yet, so this library will not sync to your phone or another computer.'}</p></div>
            <div className="upload-zone" onClick={() => fileInput.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); addFiles(event.dataTransfer.files) }}><span className="upload-icon">↑</span><strong>Drop your videos here</strong><p>or <span>browse files</span> on your device</p><small>{cloudMode ? `MP4 or MOV recommended · up to ${cloudVideoLimitLabel()} per video · 1 GB total stored video per account` : 'MP4 or MOV recommended · local service accepts up to 2 GB per video; free drive space applies'}</small></div>
            {uploadProgress && <div className="upload-progress" role="status" aria-live="polite"><div><strong>Saving {uploadProgress.name}</strong><span>{uploadProgress.index} of {uploadProgress.count} · {uploadProgress.total > 0 ? Math.round(uploadProgress.loaded / uploadProgress.total * 100) : 0}%</span></div><progress value={uploadProgress.loaded} max={uploadProgress.total || 1} aria-label={`Uploading ${uploadProgress.name}`} /></div>}
            {cloudMode && cloudUsage && <div className="storage-usage" role="status"><div><strong>Cloud video storage</strong><span>{formatBytes(cloudUsage.usedBytes)} of 1 GB used{cloudUsage.serverEnforced ? '' : ' in this workspace'}</span></div><progress value={Math.min(cloudUsage.usedBytes, cloudUsage.quotaBytes)} max={cloudUsage.quotaBytes || cloudStorageQuotaBytes} aria-label="Cloud video storage used" /></div>}
            <div className="library-header"><div><h2>Your videos</h2><span>{filteredFiles.length} shown · {files.length} total</span></div>{files.length > 0 && <label className="library-search"><span aria-hidden="true">⌕</span><input type="search" aria-label="Search videos by filename" placeholder="Find a video…" value={videoSearch} onChange={(event) => setVideoSearch(event.target.value)} />{videoSearch && <button type="button" onClick={() => setVideoSearch('')} aria-label="Clear video search">×</button>}</label>}</div>
            {filteredFiles.length > 0 ? <div className="file-list">{filteredFiles.map((file) => <div className="file-row" key={file.id}><button className="file-thumb" onClick={() => void openVideoPreview(file)} aria-label={`Preview ${file.name}`}>▶</button><span className="file-details"><strong>{file.name}</strong><small>{(file.size / (1024 * 1024)).toFixed(1)} MB · Added {new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(file.addedAt))}</small></span><button className="post-action" onClick={() => void openVideoPreview(file)}>Preview</button><button className="post-action" onClick={() => openRenameVideo(file)} aria-label={`Rename ${file.name}`}>Rename</button><button className="row-menu" onClick={() => void removeVideo(file)} aria-label={`Remove ${file.name}`}>Remove</button></div>)}</div> : files.length > 0 ? <div className="library-empty"><strong>No videos match that search</strong><p>Try a different filename or clear the search.</p><button className="secondary-button" onClick={() => setVideoSearch('')}>Clear search</button></div> : <div className="library-empty"><div className="empty-stack">▧</div><strong>Your library is waiting for its first video</strong><p>Add a finished video to begin organizing content for your channels.</p></div>}
          </section>}

          {view === 'AI Studio' && <GenerationStudio store={store} onOpenLibrary={() => setView('Video library')} />}

          {view === 'Accounts' && <section className="subpage">
            <div className="welcome-row"><div><div className="eyebrow">CHANNEL CONNECTIONS</div><h1>Your accounts</h1><p className="page-subtitle">Keep a separate profile for each social account you plan to manage.</p></div></div>
            <div className="account-warning"><span>!</span><div><strong>{cloudMode ? cloudYoutubeConnectionAvailable ? 'Hosted account connections are available when their platform app is configured.' : 'Set up the hosted worker before connecting accounts.' : 'YouTube can use official account authorization once configured.'}</strong><p>Meta connections require a Facebook Page, a professional Instagram account linked to a Page, or a Threads profile. You sign in with Meta and choose what to authorize; GRL Creations never asks for your social password.</p></div></div>
            <div className="connect-grid">
              {[
                ['YouTube', '▶', 'coral', 'Video uploads and scheduled publishing through Google authorization.'],
                ['Instagram', '◎', 'violet', 'Connect a professional Creator or Business account linked to a Facebook Page. Reels publish from private hosted video storage.'],
                ['Facebook', 'f', 'blue', 'Connect a Facebook Page you manage. Personal profile publishing is not supported by Meta’s Page publishing API.'],
                ['Threads', '@', 'dark', 'Connect your Threads profile through Threads authorization. Video posts publish when the scheduled time arrives.'],
                ['TikTok', '♪', 'dark', 'Requires a public product and TikTok developer audit for public direct posts.'],
              ].map(([name, icon, color, description]) => <article className="connect-card" key={name}>
                <div className={`platform-badge large ${color}`}>{icon}</div><h2>{name}</h2><p>{description}</p>
                <button className="secondary-button" onClick={() => addAccount(name as SocialPlatform)}>＋ Add account profile</button>
              </article>)}
            </div>
            {accounts.length > 0 && <div className="post-management">
              <div className="panel-heading"><div><div className="section-kicker">{cloudMode ? 'WORKSPACE PROFILES' : 'LOCAL PROFILES'}</div><h2>Saved account profiles</h2></div><span className="post-total">{accounts.length} total</span></div>
              <div className="managed-post-list">{accounts.map((account) => <div className="post-row" key={account.id}>
                <span className={`post-platform ${platformColor(account.platform)}`}>{platformMark(account.platform)}</span>
                <span className="post-info"><strong>{account.displayName}</strong><small>{account.platform} · {account.status}</small></span>
                {account.platform === 'YouTube' && account.status !== 'Connected' && (!cloudMode || cloudYoutubeConnectionAvailable) && <button className="post-action" onClick={() => void connectYoutube(account)}>{account.status === 'Reconnect required' ? 'Reconnect YouTube' : 'Connect YouTube'}</button>}
                {['Instagram', 'Facebook', 'Threads'].includes(account.platform) && account.status !== 'Connected' && cloudMode && cloudMetaConnectionAvailable && <button className="post-action" onClick={() => void connectMeta(account)}>{account.status === 'Reconnect required' ? `Reconnect ${account.platform}` : `Connect ${account.platform}`}</button>}
                {account.status === 'Connected' && <span className="safe-pill">Connected</span>}
                <button className="post-action delete" onClick={() => void removeAccount(account)}>Remove</button>
              </div>)}</div>
            </div>}
          </section>}

          {view === 'Settings' && <section className="subpage">
            <div className="welcome-row"><div><div className="eyebrow">PREFERENCES</div><h1>Settings</h1><p className="page-subtitle">Your workspace basics.</p></div></div>
            <div className="panel settings-panel">
              <div className="settings-row"><div><strong>Workspace name</strong><small>{cloudMode ? `Cloud workspace · signed in as ${userEmail}` : 'Stored locally in this browser'}</small></div>{cloudMode ? <span className="safe-pill">{workspaceName}</span> : <input aria-label="Workspace name" value={workspaceName} onChange={(event) => { setWorkspaceName(event.target.value); localStorage.setItem('dayframe-workspace-name', event.target.value) }} />}</div>
              <div className="settings-row"><div><strong>Install on Android</strong><small>{window.location.protocol === 'https:' ? 'Open this site in Chrome on your phone, then choose Install app from the browser menu.' : 'The current version is only running on this PC. After hosting it online, install the same website from Android Chrome.'}</small></div><button className="secondary-button" onClick={() => void installApp()}>{installPrompt ? 'Install app' : 'How to install'}</button></div>
              <div className="settings-row"><div><strong>Device timezone</strong><small>Dates are shown in this browser’s local timezone</small></div><span className="safe-pill">{Intl.DateTimeFormat().resolvedOptions().timeZone}</span></div>
              <div className="settings-row"><div><strong>Posting safety</strong><small>Every post should be previewed and approved before publishing</small></div><span className="safe-pill">Approval required</span></div>
              {cloudMode ? <>
                <CloudLibraryImport />
                <div className="settings-row"><div><strong>Cloud workspace</strong><small>Your library and plans sync through your signed-in account. Hosted YouTube and Meta publishing require their worker settings, account authorization, and platform approval.</small></div><div className="settings-actions"><button className="secondary-button" onClick={onSwitchWorkspace}>Switch workspace</button><button className="secondary-button" onClick={() => void onSignOut?.()}>Sign out</button></div></div>
                <div className="settings-row"><div><strong>Delete this workspace</strong><small>Permanently remove its videos, plans, prompt drafts, connected profiles, and member access. Published posts remain on their social platforms.</small></div><button className="secondary-button danger-button" disabled={deletingWorkspace} onClick={() => void confirmDeleteWorkspace()}>{deletingWorkspace ? 'Deleting…' : 'Delete workspace'}</button></div>
              </> : <>
                <div className="settings-row"><div><strong>Local video storage</strong><small>{localStorageInfo ? `${localStorageInfo.videoCount} video${localStorageInfo.videoCount === 1 ? '' : 's'} · ${formatBytes(localStorageInfo.videoBytes)} used · ${localStorageInfo.path}` : 'Could not read local storage details. Restart GRL Creations and check again.'}</small></div><span className={`safe-pill ${localStorageInfo && localStorageInfo.freeBytes < 10 * 1024 ** 3 ? 'storage-low' : ''}`}>{localStorageInfo ? `${formatBytes(localStorageInfo.freeBytes)} free` : 'Unavailable'}</span></div>
                <div className="settings-row"><div><strong>Back up local data</strong><small>Save your plans, account profiles, and videos in one archive. Store it securely.</small></div><a className="secondary-button backup-link" href="/api/backup">Download backup</a></div>
                <p className="backup-note">The backup does not include your .env encryption key. Keep that key separately if you want to preserve YouTube authorization.</p>
              </>}
            </div>
          </section>}
        </div>
      </main>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {[...navItems, { label: 'Settings' as View, icon: '⚙' }].map((item) => <button key={item.label} className={`mobile-nav-item ${view === item.label ? 'active' : ''}`} aria-current={view === item.label ? 'page' : undefined} onClick={() => setView(item.label)}><span className="mobile-nav-icon">{item.icon}</span><span>{item.label === 'Video library' ? 'Library' : item.label}</span></button>)}
      </nav>

      <input ref={fileInput} className="visually-hidden" type="file" accept="video/mp4,video/quicktime,video/*" multiple onChange={(event) => addFiles(event.target.files)} />
      {accountPlatformToAdd && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setAccountPlatformToAdd(null) }}>
        <form className="composer-modal account-modal" onSubmit={saveAccountForm}>
          <div className="modal-head"><div><div className="section-kicker">ACCOUNT SETUP</div><h2>Add a {accountPlatformToAdd} profile</h2></div><button type="button" className="close-button" onClick={() => setAccountPlatformToAdd(null)} aria-label="Close">×</button></div>
          <label>{accountPlatformToAdd === 'Facebook' ? 'Facebook Page name' : accountPlatformToAdd === 'Instagram' || accountPlatformToAdd === 'Threads' ? `${accountPlatformToAdd} username` : 'Profile label'}<input name="displayName" placeholder={accountPlatformToAdd === 'Facebook' ? 'Enter the exact Page name' : accountPlatformToAdd === 'Instagram' || accountPlatformToAdd === 'Threads' ? 'Enter the exact username, with or without @' : `For example, My ${accountPlatformToAdd} channel`} maxLength={100} autoFocus required />{['Facebook', 'Instagram', 'Threads'].includes(accountPlatformToAdd) && <small>Use the exact Page name or @username. After authorization, GRL Creations connects only the matching profile.</small>}</label>
          <div className="modal-note">This saves a profile label first. You will authorize access on the platform’s own sign-in screen. Never enter your social-media password here.</div>
          <div className="help-actions"><button type="button" className="secondary-button" onClick={() => setAccountPlatformToAdd(null)}>Cancel</button><button type="submit" className="primary-button">Save profile →</button></div>
        </form>
      </div>}
      {infoPanel && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setInfoPanel(null) }}>
        <section className="composer-modal help-modal" role="dialog" aria-modal="true" aria-labelledby="info-panel-title">
          <div className="modal-head"><div><div className="section-kicker">GRL CREATIONS GUIDE</div><h2 id="info-panel-title">{infoPanel === 'help' ? 'Using GRL Creations' : 'What comes next'}</h2></div><button type="button" className="close-button" onClick={() => setInfoPanel(null)} aria-label="Close">×</button></div>
          {infoPanel === 'help' ? <>
            <div><h3>Start with a video</h3><p>Add a finished video in <strong>Video library</strong>. In cloud mode, it is stored in your private workspace and is available on devices where you sign in.</p></div>
            <div><h3>Create a video</h3><p><strong>AI Studio</strong> currently saves prompt drafts. In-app video generation is not connected yet; when a provider is added, you will be able to generate here and add the result to your library.</p></div>
            <div><h3>Prepare a post</h3><p>Choose a video, select one or more account profiles, write a caption, and optionally choose a future date. Without a date, the post stays a draft.</p></div>
            <div><h3>Connect and publish</h3><p>Account profiles are labels until you authorize them. Cloud YouTube publishing runs through the hosted service after you connect your channel and opt in to a schedule.</p></div>
            <div className="modal-note">{cloudMode ? 'Hosted scheduling supports YouTube and, after Meta app setup, Facebook Pages, professional Instagram Reels, and Threads videos.' : 'Hosted Meta publishing, cloud storage, and phone sync are not active in local mode. Use Settings → Download backup to protect local videos and plans.'}</div>
            <div className="help-actions"><button className="secondary-button" onClick={() => { setInfoPanel(null); setView('AI Studio') }}>Open AI Studio</button><button className="secondary-button" onClick={() => { setInfoPanel(null); setView('Accounts') }}>Open accounts</button><button className="primary-button" onClick={() => { setInfoPanel(null); setView('Video library') }}>Open video library →</button></div>
          </> : <>
            <div><h3>Available now</h3><p>Local video library, post drafts, weekly calendar, multiple account profiles, and opt-in YouTube scheduling on this PC.</p></div>
            <div><h3>Next foundation</h3><p>Hosted sign-in, shared database and media storage, then a cloud publishing worker so schedules can run while your PC is off.</p></div>
            <div><h3>Platform connections</h3><p>Facebook Pages, professional Instagram accounts, and Threads use official Meta authorization and require developer app setup. TikTok still needs its separate developer approval.</p></div>
            <div><h3>Phone access</h3><p>Host the website securely first. Then the same web app can be installed on Android and share its library and schedule through the hosted backend.</p></div>
            <div className="modal-note">This roadmap has no release dates. Cloud services and platform approvals will have setup requirements and ongoing costs.</div>
          </>}
        </section>
      </div>}
      {showComposer && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) { setShowComposer(false); setEditingPost(null); setCopySourcePost(null) } }}>
        <form className="composer-modal post-composer" ref={postForm} onSubmit={savePostForm}>
          <div className="modal-head composer-wide"><div><div className="section-kicker">{editingPost ? 'EDIT CONTENT' : copySourcePost ? 'NEW PLATFORM VERSION' : 'NEW CONTENT'}</div><h2>{editingPost ? 'Update your post' : copySourcePost ? 'Adapt this post' : 'Prepare a post'}</h2></div><button type="button" className="close-button" onClick={() => { setShowComposer(false); setEditingPost(null); setCopySourcePost(null) }} aria-label="Close">×</button></div>
          {copySourcePost && <div className="modal-note composer-wide">This makes a separate draft from “{copySourcePost.title}.” The original post stays unchanged. Choose the new platform, update its account profiles and caption, then set its schedule.</div>}
          <div className="composer-main-grid">
            <div className="composer-copy-column">
              <label>Video summary<textarea name="aiBrief" placeholder="What happens in the video? Add the topic, key message, or details you want included." rows={4} /><small>Enter what happens in the video yourself. The title and description buttons below use this summary only when you click them; nothing is generated automatically. Cloudflare AI usage limits and charges may apply.</small></label>
              <label><span className="composer-label-row"><span>Post title</span><button type="button" className="ai-draft-button" disabled={!cloudMode || aiDrafting !== null} onClick={() => void draftYoutubeField('title')}>{aiDrafting === 'title' ? 'Drafting…' : '✦ Draft title'}</button></span><input name="title" placeholder="Give this post a name" defaultValue={editingPost?.title ?? copySourcePost?.title ?? ''} maxLength={180} autoFocus required /><small>YouTube allows up to 100 characters and rejects &lt; and &gt;.</small></label>
              <label><span className="composer-label-row"><span>Description</span><button type="button" className="ai-draft-button" disabled={!cloudMode || aiDrafting !== null} onClick={() => void draftYoutubeField('description')}>{aiDrafting === 'description' ? 'Drafting…' : '✦ Draft description'}</button></span><textarea name="caption" placeholder="Write the description for this channel" defaultValue={editingPost?.caption ?? copySourcePost?.caption ?? ''} rows={5} /><small>YouTube descriptions allow up to 5,000 UTF-8 bytes and reject &lt; and &gt;.</small></label>
            </div>
            <div className="composer-settings-column">
              <label>Fallback platform (when no profile is selected)<select name="platform" value={composerPlatform} onChange={(event) => setComposerPlatform(event.target.value as SocialPlatform)}><option>YouTube</option><option>Instagram</option><option>Facebook</option><option>TikTok</option></select></label>
          <label>Post to account profiles (optional)<span className="account-choices">{accounts.map((account) => <span className="account-choice" key={account.id}><input type="checkbox" name="targetAccountIds" value={account.id} defaultChecked={(editingPost?.targetAccountIds ?? (editingPost?.accountId ? [editingPost.accountId] : [])).includes(account.id)} /><span><strong>{account.displayName}</strong><small>{account.platform} · {account.status}</small></span></span>)}{accounts.length === 0 && <span className="account-choice-empty">No account profiles yet. Add profiles under Accounts, or keep this as a calendar-only plan.</span>}</span><small>Choose several connected profiles to send the same video to multiple platforms. In hosted mode, the worker handles uploads at the scheduled time even when your computer is off. The source video stays until all selected destinations accept it.</small></label>
          <label>Video<select name="videoId" defaultValue={editingPost?.videoId ?? copySourcePost?.videoId ?? ''}><option value="">Choose a video or save as draft</option>{files.map((file) => <option value={file.id} key={file.id}>{file.name}</option>)}</select></label>
          <label>Plan date and time (optional)<input name="scheduledAt" type="datetime-local" defaultValue={localInputDateTime(editingPost?.scheduledAt ?? null)} /><small>Uses this device timezone: {Intl.DateTimeFormat().resolvedOptions().timeZone}. A reused post starts as a draft without a publish time.</small></label>
          {cloudMode && !cloudYoutubeConnectionAvailable ? <div className="auto-publish-toggle cloud-publish-note"><span><strong>Cloud publishing is not configured</strong><small>Connect supported accounts and configure the hosted worker first. Your plan will still sync across devices.</small></span></div> : <label className="auto-publish-toggle"><input type="checkbox" name="autoPublish" defaultChecked={editingPost?.autoPublish === true} /><span><strong>Automatically publish to selected connected accounts</strong><small>{cloudMode ? 'The hosted worker sends each selected destination at the scheduled time while your computer can be off.' : 'On this computer, automatic publishing currently supports YouTube only.'}</small></span></label>}
          <div className="modal-note">Meta requires a connected Facebook Page, professional Instagram account, or Threads profile. Each video must meet that platform’s video requirements.</div>
            </div>
          </div>
          <button className="primary-button modal-submit composer-wide" type="submit">{editingPost ? 'Save changes' : 'Save post'} <span>→</span></button>
        </form>
      </div>}
      {renamingVideo && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setRenamingVideo(null) }}>
        <form className="composer-modal help-modal" role="dialog" aria-modal="true" aria-label={`Rename ${renamingVideo.name}`} onSubmit={(event) => { event.preventDefault(); void renameSelectedVideo() }}>
          <div className="modal-head"><div><div className="section-kicker">VIDEO LIBRARY</div><h2>Rename video</h2></div><button type="button" className="close-button" onClick={() => setRenamingVideo(null)} aria-label="Close">×</button></div>
          <label>Display name<input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={233} autoFocus required /><small>The .{renamingVideo.name.match(/\.[a-zA-Z0-9]{1,10}$/)?.[1] ?? 'mp4'} extension is restored automatically. The stored file, its object key, and posts using this video are unchanged.</small></label>
          <div className="help-actions"><button type="button" className="secondary-button" onClick={() => setRenamingVideo(null)}>Cancel</button><button className="primary-button" type="submit">Save name</button></div>
        </form>
      </div>}
      {previewVideo && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewVideo(null) }}><div className="preview-modal" role="dialog" aria-modal="true" aria-label={`Video preview: ${previewVideo.video.name}`}><div className="preview-head"><strong>{previewVideo.video.name}</strong><button type="button" className="close-button" onClick={() => setPreviewVideo(null)} aria-label="Close preview">×</button></div><video className="preview-player" src={previewVideo.url} controls playsInline preload="metadata">Your browser can’t play this video format.</video><p>{(previewVideo.video.size / (1024 * 1024)).toFixed(1)} MB · {cloudMode ? 'stored in your private workspace' : 'stored on this device'}</p></div></div>}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}

function PostRow({ post, cloudMode = false, accountName, onEdit, onDuplicate, onDelete, onScheduleYoutube, onRefreshYoutube }: { post: PostRecord; cloudMode?: boolean; accountName?: string; onEdit: (post: PostRecord) => void; onDuplicate?: (post: PostRecord) => void; onDelete: (post: PostRecord) => void; onScheduleYoutube: (post: PostRecord, deliveryId: string, accountName: string) => void; onRefreshYoutube: (deliveryId: string) => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const needsConnection = post.deliveryRecords?.filter((delivery) => delivery.status === 'Needs connection').length ?? 0
  const failed = post.deliveryRecords?.filter((delivery) => delivery.status === 'Failed').length ?? 0
  const review = post.deliveryRecords?.filter((delivery) => delivery.reviewRequired).length ?? 0
  const queued = post.deliveryRecords?.filter((delivery) => delivery.status === 'Queued').length ?? 0
  const published = post.deliveryRecords?.filter((delivery) => delivery.status === 'Published').length ?? 0
  const destinationPlatforms = [...new Set((post.deliveryRecords ?? []).map((delivery) => delivery.platform))]
  const destinationLabel = destinationPlatforms.length > 1 ? 'Multiple platforms' : destinationPlatforms[0] ?? post.platform
  const noAccountSelected = !post.deliveryRecords?.length && !post.targetAccountIds?.length && !post.accountId
  const deliveryNote = review ? ` · ${review} upload${review === 1 ? '' : 's'} need review on the platform` : failed ? ` · ${failed} delivery failed` : queued ? ` · ${queued} accepted and scheduled` : published ? ` · ${published} published` : needsConnection ? ` · ${needsConnection} need connection` : noAccountSelected ? ' · calendar plan only; no account profile selected' : ''
  const hasFuturePublishTime = Boolean(post.scheduledAt && Date.parse(post.scheduledAt) > now)
  const schedulable = !cloudMode && hasFuturePublishTime ? post.deliveryRecords?.filter((delivery) => delivery.platform === 'YouTube' && ((delivery.status === 'Failed' && !delivery.reviewRequired) || (!post.autoPublish && delivery.status === 'Planned'))) ?? [] : []
  const refreshable = !cloudMode ? post.deliveryRecords?.filter((delivery) => delivery.platform === 'YouTube' && delivery.status === 'Queued') ?? [] : []
  return <div className="post-row-wrap"><div className="post-row"><span className={`post-platform ${platformColor(post.platform)}`}>{platformMark(post.platform)}</span><span className="post-info"><strong>{post.title}</strong><small>{destinationLabel}{accountName ? ` · ${accountName}` : ''} · {post.status}{post.autoPublish ? ' · automatic publishing enabled' : ''}{deliveryNote}{post.videoId ? '' : ' · video not attached'}</small></span><span className="post-time">{humanTime(post.scheduledAt)}</span>{schedulable.map((delivery) => <button key={delivery.id} className="post-action" onClick={() => onScheduleYoutube(post, delivery.id, delivery.accountName)}>Upload &amp; schedule</button>)}{refreshable.map((delivery) => <button key={delivery.id} className="post-action" onClick={() => onRefreshYoutube(delivery.id)}>Refresh status</button>)}{onDuplicate && <button className="post-action" onClick={() => onDuplicate(post)}>Reuse video</button>}<button className="post-action" onClick={() => onEdit(post)}>Edit</button><button className="post-action delete" onClick={() => onDelete(post)}>Delete</button></div>{Boolean(post.deliveryRecords?.length) && <div className="delivery-list">{post.deliveryRecords?.map((delivery) => <div className="delivery-card" key={delivery.id}><span className={`delivery-status ${delivery.status.toLowerCase().replaceAll(' ', '-')}`}>{delivery.status}</span><strong>{delivery.platform} · {delivery.accountName}</strong>{delivery.publishedAt && <small>Published {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(delivery.publishedAt))}</small>}{delivery.lastError && <small className="delivery-error">{delivery.lastError}</small>}{delivery.providerVideoId && delivery.platform === 'YouTube' && <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(delivery.providerVideoId)}`} target="_blank" rel="noopener noreferrer">Open in YouTube ↗</a>}</div>)}</div>}</div>
}

function App() {
  if (!cloudConfigured || !supabase) {
    if (import.meta.env.PROD) return <div className="cloud-shell"><main className="cloud-card"><div className="cloud-brand">GRL Creations</div><h1>Online storage is not connected yet</h1><p>This website needs its secure account and database settings before you can sign in or upload videos. Your files will not be saved to this computer from the hosted website.</p></main></div>
    return <StudioApp store={localStore} />
  }
  return <CloudGate>{(workspace, userEmail, signOut, switchWorkspace, deleteWorkspace) => <StudioApp key={workspace.id} store={cloudStore} cloudMode cloudWorkspaceName={workspace.name} userEmail={userEmail} onSignOut={signOut} onSwitchWorkspace={switchWorkspace} onDeleteWorkspace={deleteWorkspace} />}</CloudGate>
}

export default App
