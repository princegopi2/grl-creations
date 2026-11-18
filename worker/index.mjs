import { createServer } from 'node:http'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const port = Number(process.env.PORT || 4180)
const supabaseUrl = process.env.SUPABASE_URL?.trim()
const supabaseKey = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim()
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim()
const googleRedirectUri = process.env.GOOGLE_REDIRECT_URI?.trim()
const allowedWebOrigins = new Set((process.env.DAYFRAME_WEB_APP_ORIGINS || '').split(',').map((value) => {
  try { return new URL(value.trim()).origin } catch { return '' }
}).filter(Boolean))
const tokenKeyHex = process.env.DAYFRAME_TOKEN_ENCRYPTION_KEY?.trim() || ''
const pollMilliseconds = Math.max(5_000, Number(process.env.WORKER_POLL_MS || 15_000))
const workerLeaseSeconds = Math.max(120, Math.min(3600, Number(process.env.WORKER_LEASE_SECONDS || 600)))
const enabled = process.env.DAYFRAME_WORKER_ENABLED === 'true'

if (!supabaseUrl || !supabaseKey) throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in the worker host secret settings.')
if (!googleClientId || !googleClientSecret) throw new Error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the worker host secret settings.')
if (!googleRedirectUri) throw new Error('Set GOOGLE_REDIRECT_URI to the worker OAuth callback URL.')
if (!/^[a-f\d]{64}$/i.test(tokenKeyHex)) throw new Error('Set DAYFRAME_TOKEN_ENCRYPTION_KEY to a private 64-character hexadecimal key.')
if (!enabled) throw new Error('Set DAYFRAME_WORKER_ENABLED=true only after applying the worker migrations and configuring YouTube OAuth.')

const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } })
const tokenKey = Buffer.from(tokenKeyHex, 'hex')
let busy = false
let stopping = false
let lastStatusPoll = 0

function encryptCredentials(value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', tokenKey, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.')
}

function decryptCredentials(value) {
  const parts = String(value || '').split('.')
  if (parts.length !== 3) throw new Error('The saved provider credentials have an invalid format.')
  const [ivText, tagText, bodyText] = parts
  const decipher = createDecipheriv('aes-256-gcm', tokenKey, Buffer.from(ivText, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8'))
}

async function rpc(name, args) {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw new Error(`${name}: ${error.message}`)
  return data
}

async function getAccessToken(context) {
  const credentials = decryptCredentials(context.encrypted_credentials)
  if (credentials.access_token && Number(credentials.expiry_date) > Date.now() + 60_000) return { accessToken: credentials.access_token, credentials }
  if (!credentials.refresh_token) throw Object.assign(new Error('Google authorization has expired. Reconnect this YouTube account.'), { reconnect: true })

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: googleClientId,
      client_secret: googleClientSecret,
      refresh_token: credentials.refresh_token,
      grant_type: 'refresh_token',
    }),
  })
  const refreshed = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (refreshed.error === 'invalid_grant') throw Object.assign(new Error('Google authorization expired. Reconnect this YouTube account.'), { reconnect: true })
    throw new Error(refreshed.error_description || refreshed.error || `Google token refresh failed (${response.status}).`)
  }
  Object.assign(credentials, refreshed, {
    refresh_token: credentials.refresh_token,
    expiry_date: Date.now() + Number(refreshed.expires_in || 3600) * 1000,
  })
  await rpc('worker_save_youtube_credentials', {
    p_workspace_id: context.job.workspace_id,
    p_account_id: context.account.id,
    p_provider_account_id: context.account.provider_account_id,
    p_encrypted_credentials: encryptCredentials(credentials),
  })
  return { accessToken: credentials.access_token, credentials }
}

function setLeaseHeartbeat(job, controller) {
  let leaseLost = false
  const timer = setInterval(async () => {
    try {
      const retained = await rpc('worker_renew_publish_job_lease', {
        p_job_id: job.id,
        p_lease_token: job.lease_token,
        p_lease_seconds: workerLeaseSeconds,
      })
      if (retained !== true) {
        leaseLost = true
        controller.abort(new Error('Publishing lease expired; upload stopped to prevent a second worker from duplicating it.'))
      }
    } catch (error) {
      console.error('Could not renew publishing lease:', error.message)
    }
  }, Math.max(30_000, Math.floor(workerLeaseSeconds * 1000 / 3)))
  timer.unref()
  return { timer, leaseWasLost: () => leaseLost }
}

async function publishYoutube(job) {
  const context = await rpc('worker_get_publish_context', { p_job_id: job.id, p_lease_token: job.lease_token })
  if (context.account.platform !== 'YouTube') throw new Error(`Cloud publishing for ${context.account.platform} is not configured yet.`)
  if (!context.post.scheduled_at || Date.parse(context.post.scheduled_at) <= Date.now()) throw new Error('The scheduled time has passed; choose a new future time before retrying.')
  if ([...context.post.title].length > 100) throw new Error('YouTube titles can contain at most 100 characters.')
  if (/[<>]/.test(context.post.title + context.post.caption)) throw new Error('YouTube titles and descriptions cannot contain < or > characters.')
  if (Buffer.byteLength(context.post.caption || '', 'utf8') > 5000) throw new Error('YouTube descriptions can contain at most 5,000 UTF-8 bytes.')

  const { accessToken } = await getAccessToken(context)
  const controller = new AbortController()
  const heartbeat = setLeaseHeartbeat(job, controller)
  let uploadStarted = false
  try {
    const initResponse = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': context.video.mime_type,
        'X-Upload-Content-Length': String(context.video.size_bytes),
      },
      body: JSON.stringify({
        snippet: { title: context.post.title, description: context.post.caption || '' },
        status: { privacyStatus: 'private', publishAt: new Date(context.post.scheduled_at).toISOString() },
      }),
    })
    const initBody = await initResponse.json().catch(() => ({}))
    if (initResponse.status === 401) throw Object.assign(new Error('Google authorization expired. Reconnect this YouTube account.'), { reconnect: true })
    if (!initResponse.ok) throw new Error(initBody.error?.message || `YouTube upload setup failed (${initResponse.status}).`)

    const uploadUrl = initResponse.headers.get('location')
    if (!uploadUrl) throw new Error('YouTube did not return a resumable upload address.')
    const parsedUploadUrl = new URL(uploadUrl)
    if (parsedUploadUrl.protocol !== 'https:' || parsedUploadUrl.hostname !== 'www.googleapis.com' || !parsedUploadUrl.pathname.startsWith('/upload/youtube/v3/videos')) {
      throw new Error('YouTube returned an unexpected upload address.')
    }

    const { data: signed, error: signError } = await supabase.storage.from('dayframe-media').createSignedUrl(context.video.object_key, 3600)
    if (signError || !signed?.signedUrl) throw new Error(`Could not create a temporary private video link: ${signError?.message || 'no link returned'}`)
    const source = await fetch(signed.signedUrl, { signal: controller.signal, cache: 'no-store' })
    if (!source.ok || !source.body) throw new Error(`Could not read the private video file (${source.status}).`)
    const announcedLength = Number(source.headers.get('content-length'))
    if (Number.isSafeInteger(announcedLength) && announcedLength > 0 && announcedLength !== Number(context.video.size_bytes)) {
      await source.body.cancel()
      throw new Error('The private video size does not match its library record.')
    }

    uploadStarted = true
    const uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': context.video.mime_type, 'Content-Length': String(context.video.size_bytes) },
      body: source.body,
      duplex: 'half',
    })
    const uploaded = await uploadResponse.json().catch(() => ({}))
    if (uploadResponse.status === 401) throw Object.assign(new Error('Google authorization expired. Reconnect this YouTube account.'), { reconnect: true })
    if (!uploadResponse.ok || !uploaded.id) throw new Error(uploaded.error?.message || `YouTube upload failed (${uploadResponse.status}).`)

    const completed = await rpc('worker_complete_publish_job', {
      p_job_id: job.id,
      p_lease_token: job.lease_token,
      p_provider_post_id: uploaded.id,
      p_provider_scheduled: true,
    })
    if (completed !== true) throw new Error('YouTube accepted the upload, but the worker lost its lease before recording it. Check YouTube Studio before retrying.')
    console.log(`Scheduled YouTube delivery ${job.delivery_id} as ${uploaded.id}.`)
  } catch (error) {
    const reconnect = Boolean(error.reconnect)
    if (reconnect) {
      await rpc('worker_mark_youtube_reconnect', { p_workspace_id: context.job.workspace_id, p_account_id: context.account.id }).catch((rpcError) => console.error(rpcError.message))
    }
    const reviewRequired = uploadStarted && !reconnect
    const retryAt = !uploadStarted && !reconnect && Number(job.attempt_count) < 4
      ? new Date(Date.now() + Math.min(5 * 60_000, Number(job.attempt_count) * 30_000)).toISOString()
      : null
    await rpc('worker_fail_publish_job', {
      p_job_id: job.id,
      p_lease_token: job.lease_token,
      p_error: String(error.message || 'YouTube publishing failed.').slice(0, 500),
      p_retry_at: retryAt,
      p_review_required: reviewRequired,
    }).catch((rpcError) => console.error('Could not record worker failure:', rpcError.message))
    console.error(`YouTube delivery ${job.delivery_id} failed:`, error.message)
  } finally {
    clearInterval(heartbeat.timer)
  }
}

async function refreshQueuedYoutubeStatus() {
  const rows = await rpc('worker_list_queued_youtube_status', { p_limit: 20 })
  for (const row of rows || []) {
    try {
      const context = {
        job: { workspace_id: row.workspace_id },
        account: { id: row.account_id, provider_account_id: row.provider_account_id },
        encrypted_credentials: row.encrypted_credentials,
      }
      const { accessToken } = await getAccessToken(context)
      const url = new URL('https://www.googleapis.com/youtube/v3/videos')
      url.search = new URLSearchParams({ part: 'status,processingDetails', id: row.provider_post_id }).toString()
      const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
      const result = await response.json().catch(() => ({}))
      if (response.status === 401) {
        await rpc('worker_mark_youtube_reconnect', { p_workspace_id: row.workspace_id, p_account_id: row.account_id })
        continue
      }
      if (!response.ok) throw new Error(result.error?.message || `YouTube status lookup failed (${response.status}).`)
      const video = result.items?.[0]
      if (!video) continue
      if (video.status?.privacyStatus === 'public') {
        await rpc('worker_update_youtube_status', { p_workspace_id: row.workspace_id, p_delivery_id: row.delivery_id, p_provider_post_id: row.provider_post_id, p_status: 'Published' })
      } else if (video.status?.uploadStatus === 'rejected' || video.processingDetails?.processingStatus === 'failed') {
        await rpc('worker_update_youtube_status', { p_workspace_id: row.workspace_id, p_delivery_id: row.delivery_id, p_provider_post_id: row.provider_post_id, p_status: 'Failed', p_error: 'YouTube rejected or could not process this upload. Review it in YouTube Studio.' })
      } else {
        await rpc('worker_update_youtube_status', { p_workspace_id: row.workspace_id, p_delivery_id: row.delivery_id, p_provider_post_id: row.provider_post_id, p_status: 'Queued' })
      }
    } catch (error) {
      console.error(`Could not refresh YouTube delivery ${row.delivery_id}:`, error.message)
    }
  }
}

async function tick() {
  if (busy || stopping) return
  busy = true
  try {
    const jobs = await rpc('worker_claim_publish_jobs', { p_limit: 1, p_lease_seconds: workerLeaseSeconds })
    for (const job of jobs || []) {
      try {
        await publishYoutube(job)
      } catch (error) {
        await rpc('worker_fail_publish_job', {
          p_job_id: job.id,
          p_lease_token: job.lease_token,
          p_error: String(error.message || 'Could not prepare this publishing job.').slice(0, 500),
          p_retry_at: null,
          p_review_required: false,
        }).catch((rpcError) => console.error('Could not record unprepared job failure:', rpcError.message))
        console.error(`Could not prepare publishing job ${job.id}:`, error.message)
      }
    }
    if (Date.now() - lastStatusPoll >= 60_000) {
      lastStatusPoll = Date.now()
      await refreshQueuedYoutubeStatus()
    }
  } catch (error) {
    console.error('Publishing worker tick failed:', error.message)
  } finally {
    busy = false
  }
}

async function readJson(request, maxBytes = 8192) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw Object.assign(new Error('Request is too large.'), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('Send a valid JSON request.'), { status: 400 }) }
}

function sendJson(response, status, body, origin = '') {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Vary': 'Origin' } : {}),
  })
  if (status === 204) response.end()
  else response.end(JSON.stringify(body))
}

function allowedOrigin(request) {
  const origin = request.headers.origin || ''
  return allowedWebOrigins.has(origin) ? origin : ''
}

async function startYoutubeOAuth(request, response, origin) {
  if (!origin) return sendJson(response, 403, { error: 'This GRL Creations website is not allowed to connect accounts.' })
  const authorization = request.headers.authorization || ''
  const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!accessToken) return sendJson(response, 401, { error: 'Sign in to GRL Creations before connecting YouTube.' }, origin)
  const { data: identity, error: identityError } = await supabase.auth.getUser(accessToken)
  if (identityError || !identity.user) return sendJson(response, 401, { error: 'Your GRL Creations sign-in expired. Sign in again.' }, origin)

  const body = await readJson(request)
  const workspaceId = String(body.workspaceId || '')
  const accountId = String(body.accountId || '')
  const state = randomBytes(32).toString('base64url')
  const stateHash = createHash('sha256').update(state).digest('hex')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const returnUrl = `${origin}/`

  await rpc('worker_create_youtube_oauth_state', {
    p_workspace_id: workspaceId,
    p_account_id: accountId,
    p_user_id: identity.user.id,
    p_state_hash: stateHash,
    p_code_verifier: verifier,
    p_return_url: returnUrl,
  })

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authUrl.search = new URLSearchParams({
    client_id: googleClientId,
    redirect_uri: googleRedirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  }).toString()
  sendJson(response, 200, { authUrl: authUrl.toString() }, origin)
}

async function finishYoutubeOAuth(request, response, url) {
  const state = url.searchParams.get('state') || ''
  if (!state) return sendJson(response, 400, { error: 'The Google authorization response is missing its state.' })
  const stateHash = createHash('sha256').update(state).digest('hex')
  const oauthState = await rpc('worker_consume_youtube_oauth_state', { p_state_hash: stateHash })
  if (!oauthState) return sendJson(response, 400, { error: 'This Google authorization request expired or was already used. Start again from GRL Creations.' })

  let returnUrl
  try {
    const parsed = new URL(oauthState.return_url)
    if (!allowedWebOrigins.has(parsed.origin) || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('not allowed')
    returnUrl = parsed
  } catch {
    return sendJson(response, 400, { error: 'The saved GRL Creations return address is not allowed.' })
  }

  const finish = (result) => {
    returnUrl.searchParams.set('dayframeYoutube', result)
    response.writeHead(303, { Location: returnUrl.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    response.end()
  }
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return finish('error')

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: url.searchParams.get('code'),
        client_id: googleClientId,
        client_secret: googleClientSecret,
        redirect_uri: googleRedirectUri,
        grant_type: 'authorization_code',
        code_verifier: oauthState.code_verifier,
      }),
    })
    const credentials = await tokenResponse.json().catch(() => ({}))
    if (!tokenResponse.ok) throw new Error(credentials.error_description || credentials.error || 'Google token exchange failed.')
    if (!credentials.refresh_token) throw new Error('Google did not return a refresh token. Reconnect and approve offline access.')

    const channelResponse = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: { Authorization: `Bearer ${credentials.access_token}` },
    })
    const channelData = await channelResponse.json().catch(() => ({}))
    const channel = channelData.items?.[0]
    if (!channelResponse.ok || !channel?.id) throw new Error(channelData.error?.message || 'No YouTube channel was returned for this Google account.')

    const encryptedCredentials = encryptCredentials({
      access_token: credentials.access_token,
      refresh_token: credentials.refresh_token,
      token_type: credentials.token_type,
      scope: credentials.scope,
      expiry_date: Date.now() + Number(credentials.expires_in || 3600) * 1000,
    })
    await rpc('worker_save_youtube_credentials', {
      p_workspace_id: oauthState.workspace_id,
      p_account_id: oauthState.account_id,
      p_provider_account_id: channel.id,
      p_encrypted_credentials: encryptedCredentials,
    })
    finish('connected')
  } catch (error) {
    console.error('YouTube OAuth callback failed:', error.message)
    finish('error')
  }
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url || '/', 'http://worker.local')
    if (request.method === 'GET' && url.pathname === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify({ ok: true, worker: 'dayframe-youtube' }))
    return
  }
    if (url.pathname === '/oauth/youtube/start') {
      const origin = allowedOrigin(request)
      if (request.method === 'OPTIONS') return sendJson(response, 204, {}, origin)
      if (request.method !== 'POST') return sendJson(response, 405, { error: 'Use POST to start YouTube authorization.' }, origin)
      return await startYoutubeOAuth(request, response, origin)
    }
    if (url.pathname === '/oauth/youtube/callback' && request.method === 'GET') return await finishYoutubeOAuth(request, response, url)
    sendJson(response, 404, { error: 'Not found.' })
  })().catch((error) => {
    if (!response.headersSent) sendJson(response, Number(error.status) || 500, { error: error.status ? error.message : 'The request could not be completed.' }, allowedOrigin(request))
    else response.end()
    console.error('Worker HTTP request failed:', error.message)
  })
})

server.listen(port, '0.0.0.0', () => {
  console.log(`GRL Creations publishing worker listening on ${port}.`)
  void tick()
  const timer = setInterval(() => { void tick() }, pollMilliseconds)
  timer.unref()
  const stop = () => {
    stopping = true
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
})
