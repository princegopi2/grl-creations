import { createServer } from 'node:http'
import Database from 'better-sqlite3'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, unlinkSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import yazl from 'yazl'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distRoot = path.join(projectRoot, 'dist')
const envPath = path.join(projectRoot, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (!match || process.env[match[1]] !== undefined) continue
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2')
    process.env[match[1]] = value
  }
}
const dataRoot = path.resolve(process.env.DAYFRAME_DATA_DIR || path.join(projectRoot, 'data'))
const videoRoot = path.join(dataRoot, 'videos')
const tempRoot = path.join(dataRoot, 'incoming')
const databasePath = path.join(dataRoot, 'dayframe.sqlite')
const port = Number(process.env.PORT || 4173)
const maxVideoBytes = 2 * 1024 * 1024 * 1024
const maxJsonBytes = 1024 * 1024
const allowedPlatforms = new Set(['YouTube', 'Instagram', 'Facebook', 'TikTok'])
const allowedOrigins = new Set(['http://127.0.0.1:5173', 'http://localhost:5173', `http://127.0.0.1:${port}`, `http://localhost:${port}`])

mkdirSync(videoRoot, { recursive: true })
mkdirSync(tempRoot, { recursive: true })

const db = new Database(databasePath)
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    disk_name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL,
    scheduled_at TEXT,
    auto_publish INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('Draft', 'Scheduled')),
    video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
    account_id TEXT,
    account_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    display_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Not connected',
    provider_account_id TEXT,
    encrypted_tokens TEXT,
    token_expiry TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(platform, display_name)
  );
  CREATE TABLE IF NOT EXISTS post_deliveries (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('Draft', 'Planned', 'Queued', 'Publishing', 'Published', 'Failed', 'Needs connection')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    review_required INTEGER NOT NULL DEFAULT 0,
    provider_video_id TEXT,
    published_at TEXT,
    status_checked_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(post_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS generation_requests (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Draft' CHECK (status = 'Draft'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS delivery_status_idx ON post_deliveries(status, created_at);
  CREATE INDEX IF NOT EXISTS posts_schedule_idx ON posts(status, scheduled_at);
`)
const postColumns = new Set(db.prepare('PRAGMA table_info(posts)').all().map((column) => column.name))
if (!postColumns.has('account_id')) db.exec('ALTER TABLE posts ADD COLUMN account_id TEXT')
if (!postColumns.has('account_ids')) db.exec("ALTER TABLE posts ADD COLUMN account_ids TEXT NOT NULL DEFAULT '[]'")
if (!postColumns.has('auto_publish')) db.exec('ALTER TABLE posts ADD COLUMN auto_publish INTEGER NOT NULL DEFAULT 0')
const accountColumns = new Set(db.prepare('PRAGMA table_info(accounts)').all().map((column) => column.name))
if (!accountColumns.has('provider_account_id')) db.exec('ALTER TABLE accounts ADD COLUMN provider_account_id TEXT')
if (!accountColumns.has('encrypted_tokens')) db.exec('ALTER TABLE accounts ADD COLUMN encrypted_tokens TEXT')
if (!accountColumns.has('token_expiry')) db.exec('ALTER TABLE accounts ADD COLUMN token_expiry TEXT')
const deliveryColumns = new Set(db.prepare('PRAGMA table_info(post_deliveries)').all().map((column) => column.name))
if (!deliveryColumns.has('provider_video_id')) db.exec('ALTER TABLE post_deliveries ADD COLUMN provider_video_id TEXT')
if (!deliveryColumns.has('review_required')) db.exec('ALTER TABLE post_deliveries ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0')
if (!deliveryColumns.has('status_checked_at')) db.exec('ALTER TABLE post_deliveries ADD COLUMN status_checked_at TEXT')
db.prepare("UPDATE post_deliveries SET status = 'Failed', review_required = 1, last_error = 'The app stopped during an upload. Check the destination before retrying.' WHERE status = 'Publishing'").run()

function tokenVaultKey() {
  const key = process.env.DAYFRAME_TOKEN_ENCRYPTION_KEY || ''
  if (!/^[\da-fA-F]{64}$/.test(key)) throw Object.assign(new Error('Set DAYFRAME_TOKEN_ENCRYPTION_KEY to a private 64-character hexadecimal key in the local .env file.'), { status: 503 })
  return Buffer.from(key, 'hex')
}

function encryptTokens(tokens) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', tokenVaultKey(), iv)
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()])
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.')
}

function decryptTokens(value) {
  const [iv, tag, body] = value.split('.').map((part) => Buffer.from(part, 'base64url'))
  const decipher = createDecipheriv('aes-256-gcm', tokenVaultKey(), iv)
  decipher.setAuthTag(tag)
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'))
}

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  response.end(JSON.stringify(body))
}

async function sendLocalBackup(response) {
  const snapshotPath = path.join(tempRoot, `backup-${randomUUID()}.sqlite`)
  let archive = null
  let responseClosed = false
  const cleanupSnapshot = () => {
    try { rmSync(snapshotPath, { force: true }) } catch (error) { console.error('Could not remove a temporary backup snapshot:', error) }
  }
  response.on('close', () => {
    responseClosed = true
    if (response.writableFinished) cleanupSnapshot()
    else if (archive) {
      archive.outputStream.destroy()
      archive.outputStream.once('close', cleanupSnapshot)
    }
  })
  try {
    await db.backup(snapshotPath)
    if (responseClosed || response.destroyed) {
      cleanupSnapshot()
      return
    }
    const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true })
    const videos = snapshot.prepare('SELECT disk_name, name, size_bytes FROM videos ORDER BY added_at').all()
    snapshot.close()
    const missing = videos.find((video) => !existsSync(path.join(videoRoot, video.disk_name)))
    if (missing) throw new Error(`The video file “${missing.name}” is missing. Repair it before creating a complete backup.`)

    const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    archive = new yazl.ZipFile()
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="dayframe-backup-${timestamp}.zip"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    archive.on('error', (error) => {
      console.error('GRL Creations backup failed:', error)
      response.destroy(error)
    })
    archive.outputStream.on('error', (error) => response.destroy(error))
    archive.outputStream.pipe(response)
    archive.addBuffer(Buffer.from(JSON.stringify({ format: 'dayframe-local-backup-v1', createdAt: new Date().toISOString(), videoCount: videos.length }, null, 2)), 'data/manifest.json')
    archive.addFile(snapshotPath, 'data/dayframe.sqlite', { compress: false })
    for (const video of videos) archive.addFile(path.join(videoRoot, video.disk_name), `data/videos/${path.basename(video.disk_name)}`, { compress: false })
    archive.addBuffer(Buffer.from('GRL Creations local backup\n\nTo restore: close GRL Creations first, keep a copy of your current data folder, then extract this archive so dayframe.sqlite is directly inside the data folder and the video files are inside data/videos.\n\nThis archive contains your local plans, account profiles, and video files. YouTube OAuth tokens in the database are encrypted; the archive does not contain your .env file or DAYFRAME_TOKEN_ENCRYPTION_KEY. Keep that key separately and store this backup securely. Never share it publicly.\n'), 'RESTORE.txt')
    archive.end()
  } catch (error) {
    cleanupSnapshot()
    if (!response.headersSent) json(response, 500, { error: error.message || 'Could not create a local backup.' })
    else response.destroy(error)
  }
}

function setCors(request, response) {
  const origin = request.headers.origin
  // Browser writes must identify the GRL Creations page; originless writes are not needed by the UI.
  if (!origin) return !['POST', 'PUT', 'DELETE'].includes(request.method)
  if (!allowedOrigins.has(origin)) return false
  response.setHeader('Access-Control-Allow-Origin', origin)
  response.setHeader('Vary', 'Origin')
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name, X-File-Id')
  return true
}

function videoDto(row) {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    size: row.size_bytes,
    addedAt: row.added_at,
    contentUrl: `/api/videos/${row.id}/content`,
  }
}

function postDto(row) {
  let accountIds = []
  try { accountIds = JSON.parse(row.account_ids || '[]') } catch { accountIds = [] }
  if (!accountIds.length && row.account_id) accountIds = [row.account_id]
  return {
    id: row.id,
    title: row.title,
    caption: row.caption,
    platform: row.platform,
    scheduledAt: row.scheduled_at,
    autoPublish: Boolean(row.auto_publish),
    status: row.status,
    videoId: row.video_id,
    accountIds,
    accountId: accountIds[0] || null,
    deliveryRecords: db.prepare(`SELECT d.id, d.account_id AS accountId, a.platform, a.display_name AS accountName,
      d.status, d.attempt_count AS attemptCount, d.last_error AS lastError, d.published_at AS publishedAt,
      d.provider_video_id AS providerVideoId, d.review_required AS reviewRequired
      FROM post_deliveries d JOIN accounts a ON a.id = d.account_id WHERE d.post_id = ? ORDER BY a.created_at`).all(row.id)
      .map((delivery) => ({ ...delivery, reviewRequired: Boolean(delivery.reviewRequired) })),
    createdAt: row.created_at,
  }
}

function rejectWhenRemoteDeliveryExists(postId) {
  const delivery = db.prepare(`SELECT status, review_required FROM post_deliveries
    WHERE post_id = ? AND (status IN ('Publishing', 'Queued', 'Published') OR review_required = 1) LIMIT 1`).get(postId)
  if (delivery) throw Object.assign(new Error('This post has an upload in progress, already scheduled, or needing review on YouTube. Manage it in YouTube Studio and refresh GRL Creations before editing or removing it.'), { status: 409 })
}

function accountDto(row) {
  return { id: row.id, platform: row.platform, displayName: row.display_name, status: row.status, createdAt: row.created_at }
}

function generationDraftDto(row) {
  return { id: row.id, provider: row.provider, prompt: row.prompt, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }
}

function startYoutubeOauth(accountId, returnOrigin) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw Object.assign(new Error('Add your Google Desktop OAuth client ID and secret to the local .env file first.'), { status: 503 })
  }
  tokenVaultKey()
  const account = db.prepare('SELECT id, platform FROM accounts WHERE id = ?').get(accountId)
  if (!account || account.platform !== 'YouTube') throw Object.assign(new Error('Choose a saved YouTube account profile first.'), { status: 400 })
  if (!allowedOrigins.has(returnOrigin)) throw Object.assign(new Error('Open GRL Creations from its local address before connecting YouTube.'), { status: 400 })

  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  let redirectUri
  let timeout
  const callbackServer = createServer(async (callbackRequest, callbackResponse) => {
    const callbackUrl = new URL(callbackRequest.url || '/', 'http://127.0.0.1')
    if (callbackUrl.pathname !== '/') {
      callbackResponse.writeHead(404).end('Not found')
      return
    }
    if (callbackUrl.searchParams.get('state') !== state) {
      callbackResponse.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('OAuth state did not match. Return to GRL Creations and try again.')
      return
    }
    clearTimeout(timeout)
    callbackServer.close()
    try {
      const code = callbackUrl.searchParams.get('code')
      if (!code || callbackUrl.searchParams.has('error')) throw new Error('Google authorization was cancelled or denied.')
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
          code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri,
        }),
      })
      const tokens = await tokenResponse.json()
      if (!tokenResponse.ok) throw new Error(tokens.error_description || tokens.error || 'Google token exchange failed.')
      if (!tokens.refresh_token) {
        const existing = db.prepare('SELECT encrypted_tokens, status FROM accounts WHERE id = ?').get(accountId)
        if (existing?.encrypted_tokens && existing.status !== 'Reconnect required') {
          tokens.refresh_token = decryptTokens(existing.encrypted_tokens).refresh_token
        }
      }
      if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Revoke this app in Google Account permissions and try Connect again.')
      const channelResponse = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
      const channelData = await channelResponse.json()
      if (!channelResponse.ok) throw new Error(channelData.error?.message || 'Could not read the authorized YouTube channel.')
      const channel = channelData.items?.[0]
      if (!channel?.id) throw new Error('This Google account does not have an accessible YouTube channel.')
      if (tokens.expires_in) tokens.expiry_date = Date.now() + tokens.expires_in * 1000
      const encrypted = encryptTokens(tokens)
      const tokenExpiry = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null
      db.prepare(`UPDATE accounts SET display_name = ?, status = 'Connected', provider_account_id = ?, encrypted_tokens = ?, token_expiry = ? WHERE id = ?`)
        .run(channel.snippet?.title || 'YouTube channel', channel.id, encrypted, tokenExpiry, accountId)
      db.prepare("UPDATE post_deliveries SET status = 'Planned' WHERE account_id = ? AND status = 'Needs connection'").run(accountId)
      const done = new URL('/', returnOrigin)
      done.searchParams.set('dayframeYoutube', 'connected')
      callbackResponse.writeHead(302, { Location: done.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end()
    } catch (error) {
      console.error('YouTube OAuth callback failed:', error)
      const done = new URL('/', returnOrigin)
      done.searchParams.set('dayframeYoutube', 'error')
      callbackResponse.writeHead(302, { Location: done.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end()
    }
  })

  callbackServer.listen(0, '127.0.0.1')
  const addressReady = new Promise((resolve, reject) => {
    callbackServer.once('listening', resolve)
    callbackServer.once('error', reject)
  })
  return addressReady.then(() => {
    redirectUri = `http://127.0.0.1:${callbackServer.address().port}/`
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    authUrl.search = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
      access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
    }).toString()
    timeout = setTimeout(() => callbackServer.close(), 5 * 60 * 1000)
    timeout.unref()
    return authUrl.toString()
  })
}

function markYoutubeReconnectRequired(accountId) {
  const message = 'YouTube authorization expired or was revoked. Reconnect this profile from Accounts.'
  db.transaction(() => {
    db.prepare("UPDATE accounts SET status = 'Reconnect required' WHERE id = ?").run(accountId)
    db.prepare(`UPDATE post_deliveries SET status = 'Needs connection', last_error = ?
      WHERE account_id = ? AND provider_video_id IS NULL AND review_required = 0
        AND status IN ('Planned', 'Needs connection', 'Failed')`).run(message, accountId)
  })()
  return message
}

async function getYoutubeAccessToken(accountId) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) throw new Error('Google OAuth settings are missing from .env.')
  const account = db.prepare('SELECT status, encrypted_tokens FROM accounts WHERE id = ? AND platform = \'YouTube\'').get(accountId)
  if (account?.status !== 'Connected' || !account.encrypted_tokens) throw new Error('The YouTube account is not connected.')
  const tokens = decryptTokens(account.encrypted_tokens)
  if (tokens.access_token && tokens.expiry_date && tokens.expiry_date >= Date.now() + 60_000) return tokens.access_token
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: tokens.refresh_token, grant_type: 'refresh_token',
    }),
  })
  const refreshed = await response.json()
  if (!response.ok) {
    if (refreshed.error === 'invalid_grant') throw new Error(markYoutubeReconnectRequired(accountId))
    throw new Error(refreshed.error_description || refreshed.error || 'Google token refresh failed.')
  }
  Object.assign(tokens, refreshed, { refresh_token: tokens.refresh_token, expiry_date: Date.now() + refreshed.expires_in * 1000 })
  db.prepare('UPDATE accounts SET encrypted_tokens = ?, token_expiry = ? WHERE id = ?')
    .run(encryptTokens(tokens), new Date(tokens.expiry_date).toISOString(), accountId)
  return tokens.access_token
}

async function scheduleYoutubeDelivery(deliveryId) {
  const delivery = db.prepare(`SELECT d.id, d.status AS delivery_status, d.provider_video_id, d.attempt_count, d.review_required,
      a.id AS account_id,
      a.status AS account_status, a.encrypted_tokens, p.title, p.caption, p.scheduled_at, v.disk_name, v.mime_type, v.size_bytes
    FROM post_deliveries d JOIN accounts a ON a.id = d.account_id
    JOIN posts p ON p.id = d.post_id JOIN videos v ON v.id = p.video_id
    WHERE d.id = ? AND a.platform = 'YouTube'`).get(deliveryId)
  if (!delivery) throw Object.assign(new Error('YouTube delivery, video, or account profile was not found.'), { status: 404 })
  if (delivery.account_status !== 'Connected' || !delivery.encrypted_tokens) throw Object.assign(new Error('Connect this YouTube account before scheduling its video.'), { status: 409 })
  if (!delivery.scheduled_at || Date.parse(delivery.scheduled_at) <= Date.now()) throw Object.assign(new Error('Choose a future publish time before scheduling on YouTube.'), { status: 400 })
  if ([...delivery.title].length > 100) throw Object.assign(new Error('YouTube titles can be at most 100 characters. Shorten the post title first.'), { status: 400 })
  if (/[<>]/.test(delivery.title + delivery.caption)) throw Object.assign(new Error('YouTube titles and descriptions cannot contain < or > characters.'), { status: 400 })
  if (Buffer.byteLength(delivery.caption, 'utf8') > 5000) throw Object.assign(new Error('YouTube descriptions can be at most 5,000 UTF-8 bytes. Shorten the caption first.'), { status: 400 })
  if (delivery.review_required) throw Object.assign(new Error('The last upload response was interrupted. Check YouTube Studio before retrying; GRL Creations blocked a retry to avoid duplicate uploads.'), { status: 409 })
  if (delivery.provider_video_id || ['Queued', 'Publishing', 'Published'].includes(delivery.delivery_status)) {
    throw Object.assign(new Error('This destination already has an upload in progress or scheduled. Edit it in YouTube Studio to avoid duplicates.'), { status: 409 })
  }
  const filePath = path.join(videoRoot, delivery.disk_name)
  if (!existsSync(filePath) || !statSync(filePath).isFile()) throw Object.assign(new Error('The selected video file is missing from local storage.'), { status: 404 })

  const claim = db.prepare(`UPDATE post_deliveries SET status = 'Publishing', attempt_count = attempt_count + 1,
    last_error = NULL WHERE id = ? AND provider_video_id IS NULL AND status IN ('Draft', 'Planned', 'Needs connection', 'Failed')`).run(deliveryId)
  if (!claim.changes) throw Object.assign(new Error('Another scheduling request is already processing this destination.'), { status: 409 })

  let uploadStarted = false
  let authRejected = false
  try {
    tokenVaultKey()
    const accessToken = await getYoutubeAccessToken(delivery.account_id)
    const initResponse = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': delivery.mime_type,
        'X-Upload-Content-Length': String(delivery.size_bytes),
      },
      body: JSON.stringify({
        snippet: { title: delivery.title, description: delivery.caption },
        status: { privacyStatus: 'private', publishAt: new Date(delivery.scheduled_at).toISOString() },
      }),
    })
    if (!initResponse.ok) {
      const detail = await initResponse.json().catch(() => ({}))
      if (initResponse.status === 401) {
        authRejected = true
        throw new Error(markYoutubeReconnectRequired(delivery.account_id))
      }
      throw new Error(detail.error?.message || `YouTube upload setup failed (${initResponse.status}).`)
    }
    const uploadUrl = initResponse.headers.get('location')
    if (!uploadUrl) throw new Error('YouTube did not return a resumable upload URL.')
    const parsedUploadUrl = new URL(uploadUrl)
    if (parsedUploadUrl.protocol !== 'https:' || parsedUploadUrl.hostname !== 'www.googleapis.com' || !parsedUploadUrl.pathname.startsWith('/upload/youtube/v3/videos')) {
      throw new Error('YouTube returned an unexpected upload address.')
    }
    const { createReadStream } = await import('node:fs')
    uploadStarted = true
    const uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': delivery.mime_type, 'Content-Length': String(delivery.size_bytes) },
      body: createReadStream(filePath), duplex: 'half',
    })
    const uploaded = await uploadResponse.json().catch(() => ({}))
    if (uploadResponse.status === 401) {
      authRejected = true
      throw new Error(markYoutubeReconnectRequired(delivery.account_id))
    }
    if (!uploadResponse.ok || !uploaded.id) throw new Error(uploaded.error?.message || `YouTube video upload failed (${uploadResponse.status}).`)
    db.prepare(`UPDATE post_deliveries SET status = 'Queued', provider_video_id = ?, last_error = NULL, review_required = 0
      WHERE id = ? AND status = 'Publishing'`).run(uploaded.id, deliveryId)
    return { deliveryId, providerVideoId: uploaded.id, status: 'Queued' }
  } catch (error) {
    console.error('YouTube scheduled upload failed:', error)
    const safeError = String(error.message || 'YouTube upload failed.').slice(0, 500)
    const reviewRequired = uploadStarted && !authRejected ? 1 : 0
    const accountStatus = db.prepare('SELECT status FROM accounts WHERE id = ?').get(delivery.account_id)?.status
    const failureStatus = !uploadStarted && accountStatus === 'Reconnect required' ? 'Needs connection' : 'Failed'
    db.prepare('UPDATE post_deliveries SET status = ?, last_error = ?, review_required = ? WHERE id = ? AND status = \'Publishing\'')
      .run(failureStatus, safeError, reviewRequired, deliveryId)
    throw Object.assign(new Error(safeError), { status: 502 })
  }
}

let automaticYoutubeWorkerBusy = false
let automaticYoutubeStatusWorkerBusy = false
async function processAutomaticYoutubeSchedule() {
  if (automaticYoutubeWorkerBusy) return
  automaticYoutubeWorkerBusy = true
  try {
    const now = new Date().toISOString()
    db.prepare(`UPDATE post_deliveries SET status = 'Failed', last_error = ?, review_required = 0
      WHERE status = 'Planned'
        AND EXISTS (SELECT 1 FROM posts p JOIN accounts a ON a.id = post_deliveries.account_id
          WHERE p.id = post_deliveries.post_id AND a.platform = 'YouTube'
            AND p.auto_publish = 1 AND p.scheduled_at <= ?)`)
      .run('GRL Creations was not running in time to schedule this video. Choose a new time and try again.', now)

    db.prepare(`UPDATE post_deliveries SET status = 'Failed', last_error = ?, review_required = 0
      WHERE status = 'Needs connection'
        AND EXISTS (SELECT 1 FROM posts p JOIN accounts a ON a.id = post_deliveries.account_id
          WHERE p.id = post_deliveries.post_id AND a.platform = 'YouTube'
            AND p.auto_publish = 1 AND p.scheduled_at <= ?)`)
      .run('This YouTube profile was not connected before the planned time. Connect it and choose a new future time.', now)

    const next = db.prepare(`SELECT d.id FROM post_deliveries d
      JOIN accounts a ON a.id = d.account_id JOIN posts p ON p.id = d.post_id
      WHERE p.auto_publish = 1 AND p.scheduled_at > ? AND p.video_id IS NOT NULL
        AND d.status = 'Planned' AND a.platform = 'YouTube'
        AND a.status = 'Connected' AND a.encrypted_tokens IS NOT NULL
      ORDER BY p.scheduled_at, d.created_at LIMIT 1`).get(now)
    if (next) {
      try {
        await scheduleYoutubeDelivery(next.id)
      } catch (error) {
        db.prepare(`UPDATE post_deliveries SET status = 'Failed', last_error = ?, review_required = 0
          WHERE id = ? AND status = 'Planned'`).run(String(error.message || 'Automatic YouTube scheduling failed.').slice(0, 500), next.id)
        console.error('Automatic YouTube scheduling failed:', error.message)
      }
    }
  } catch (error) {
    console.error('Automatic YouTube scheduling needs attention:', error.message)
  } finally {
    automaticYoutubeWorkerBusy = false
  }
}

async function processQueuedYoutubeStatus() {
  if (automaticYoutubeStatusWorkerBusy) return
  automaticYoutubeStatusWorkerBusy = true
  try {
    const cutoff = new Date(Date.now() - 5 * 60_000).toISOString()
    const delivery = db.prepare(`SELECT d.id FROM post_deliveries d
      JOIN accounts a ON a.id = d.account_id
      WHERE d.status = 'Queued' AND d.provider_video_id IS NOT NULL
        AND a.platform = 'YouTube' AND a.status = 'Connected' AND a.encrypted_tokens IS NOT NULL
        AND (d.status_checked_at IS NULL OR d.status_checked_at <= ?)
      ORDER BY COALESCE(d.published_at, d.created_at), d.created_at LIMIT 1`).get(cutoff)
    if (!delivery) return
    try {
      await refreshYoutubeDelivery(delivery.id)
    } catch (error) {
      console.error('Automatic YouTube status check failed:', error.message)
    }
  } catch (error) {
    console.error('Automatic YouTube status checks need attention:', error.message)
  } finally {
    automaticYoutubeStatusWorkerBusy = false
  }
}

async function refreshYoutubeDelivery(deliveryId) {
  const delivery = db.prepare(`SELECT d.id, d.account_id, d.provider_video_id, a.status AS account_status
    FROM post_deliveries d JOIN accounts a ON a.id = d.account_id WHERE d.id = ? AND a.platform = 'YouTube'`).get(deliveryId)
  if (!delivery) throw Object.assign(new Error('YouTube delivery was not found.'), { status: 404 })
  if (!delivery.provider_video_id) throw Object.assign(new Error('This delivery has not completed an upload yet.'), { status: 409 })
  if (delivery.account_status !== 'Connected') throw Object.assign(new Error('Reconnect the YouTube account to refresh its delivery status.'), { status: 409 })
  db.prepare('UPDATE post_deliveries SET status_checked_at = ? WHERE id = ?').run(new Date().toISOString(), deliveryId)
  const accessToken = await getYoutubeAccessToken(delivery.account_id)
  const url = new URL('https://www.googleapis.com/youtube/v3/videos')
  url.search = new URLSearchParams({ part: 'processingDetails,status,snippet', id: delivery.provider_video_id }).toString()
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
  const result = await response.json()
  if (!response.ok) {
    if (response.status === 401) throw new Error(markYoutubeReconnectRequired(delivery.account_id))
    throw Object.assign(new Error(result.error?.message || `YouTube status check failed (${response.status}).`), { status: 502 })
  }
  const video = result.items?.[0]
  if (!video) {
    const message = 'YouTube did not return this video. Check YouTube Studio and the selected channel.'
    db.prepare("UPDATE post_deliveries SET status = 'Failed', last_error = ?, review_required = 1 WHERE id = ?").run(message, deliveryId)
    return { deliveryId, status: 'Failed', reviewRequired: true, message }
  }
  const uploadStatus = video.status?.uploadStatus
  const processingStatus = video.processingDetails?.processingStatus
  const failed = uploadStatus === 'failed' || uploadStatus === 'rejected' || processingStatus === 'failed'
  const published = video.status?.privacyStatus === 'public'
  if (failed) {
    const message = `YouTube ${video.status?.failureReason || video.status?.rejectionReason || 'could not process this upload'}. Check YouTube Studio.`
    db.prepare("UPDATE post_deliveries SET status = 'Failed', last_error = ?, review_required = 1 WHERE id = ?").run(message, deliveryId)
    return { deliveryId, status: 'Failed', reviewRequired: true, message }
  }
  const status = published ? 'Published' : 'Queued'
  const publishedAt = published ? (video.snippet?.publishedAt || new Date().toISOString()) : null
  db.prepare('UPDATE post_deliveries SET status = ?, last_error = NULL, published_at = ?, review_required = 0 WHERE id = ?')
    .run(status, publishedAt, deliveryId)
  return { deliveryId, status, publishedAt }
}

async function readJson(request) {
  const declaredLength = Number(request.headers['content-length'] || 0)
  if (declaredLength > maxJsonBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413 })
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxJsonBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 })
  }
}

function validatePost(input) {
  if (!input || typeof input !== 'object') throw Object.assign(new Error('Post data is required.'), { status: 400 })
  const id = typeof input.id === 'string' && /^[\w-]{1,80}$/.test(input.id) ? input.id : null
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const caption = typeof input.caption === 'string' ? input.caption : ''
  let platform = input.platform
  const videoId = typeof input.videoId === 'string' && input.videoId ? input.videoId : null
  const targetAccountIds = Array.isArray(input.targetAccountIds)
    ? [...new Set(input.targetAccountIds.filter((id) => typeof id === 'string' && id))]
    : typeof input.accountId === 'string' && input.accountId ? [input.accountId] : []
  const scheduledAt = typeof input.scheduledAt === 'string' && input.scheduledAt ? input.scheduledAt : null
  const autoPublish = input.autoPublish === true
  if (!id) throw Object.assign(new Error('Post ID is invalid.'), { status: 400 })
  if (!title || title.length > 180) throw Object.assign(new Error('Title must contain 1 to 180 characters.'), { status: 400 })
  if (caption.length > 10000) throw Object.assign(new Error('Caption must be 10,000 characters or less.'), { status: 400 })
  if (!allowedPlatforms.has(platform)) throw Object.assign(new Error('Choose a supported destination.'), { status: 400 })
  if (scheduledAt && (!Number.isFinite(Date.parse(scheduledAt)) || Date.parse(scheduledAt) <= Date.now())) {
    throw Object.assign(new Error('Scheduled date and time must be in the future.'), { status: 400 })
  }
  if (scheduledAt && !videoId) throw Object.assign(new Error('Choose a video before scheduling a post.'), { status: 400 })
  if (autoPublish && !scheduledAt) throw Object.assign(new Error('Choose a future date and time before enabling automatic YouTube scheduling.'), { status: 400 })
  if (videoId && !db.prepare('SELECT id FROM videos WHERE id = ?').get(videoId)) {
    throw Object.assign(new Error('The selected video is no longer in the library.'), { status: 400 })
  }
  let targetAccounts = []
  if (targetAccountIds.length) {
    const placeholders = targetAccountIds.map(() => '?').join(',')
    targetAccounts = db.prepare(`SELECT id, platform, status, encrypted_tokens FROM accounts WHERE id IN (${placeholders})`).all(...targetAccountIds)
    if (targetAccounts.length !== targetAccountIds.length) throw Object.assign(new Error('One of the selected account profiles no longer exists.'), { status: 400 })
    platform = targetAccounts.find((account) => account.id === targetAccountIds[0]).platform
  }
  if (autoPublish && (!targetAccounts.length || targetAccounts.some((account) => account.platform !== 'YouTube'))) {
    throw Object.assign(new Error('Select at least one YouTube account profile to enable automatic YouTube scheduling.'), { status: 400 })
  }
  if (autoPublish && targetAccounts.some((account) => account.status !== 'Connected' || !account.encrypted_tokens)) {
    throw Object.assign(new Error('Connect every selected YouTube profile before enabling automatic scheduling.'), { status: 400 })
  }
  return { id, title, caption, platform, videoId, accountId: targetAccountIds[0] || null, targetAccountIds, scheduledAt, autoPublish, status: scheduledAt ? 'Scheduled' : 'Draft' }
}

function extensionFor(mimeType, name) {
  const knownTypes = new Map([
    ['video/mp4', '.mp4'],
    ['video/quicktime', '.mov'],
    ['video/webm', '.webm'],
    ['video/x-m4v', '.m4v'],
  ])
  const extension = knownTypes.get(mimeType.toLowerCase())
  if (!extension) throw Object.assign(new Error('Use an MP4, MOV, M4V, or WebM video.'), { status: 415 })
  const incomingExtension = path.extname(name).toLowerCase()
  if (incomingExtension && incomingExtension !== extension && !(incomingExtension === '.m4v' && extension === '.mp4')) {
    throw Object.assign(new Error('The file extension does not match the video format.'), { status: 415 })
  }
  return extension
}

async function saveVideo(request) {
  const rawName = request.headers['x-file-name']
  if (typeof rawName !== 'string' || rawName.length > 1024) throw Object.assign(new Error('The video filename is missing or too long.'), { status: 400 })
  let decodedName
  try { decodedName = decodeURIComponent(rawName) } catch { throw Object.assign(new Error('The video filename is invalid.'), { status: 400 }) }
  const safeName = Array.from(path.basename(decodedName.replaceAll('\\', '/')))
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
    .trim()
    .slice(0, 240)
  if (!safeName) throw Object.assign(new Error('The video filename is invalid.'), { status: 400 })
  const mimeType = String(request.headers['content-type'] || '').split(';')[0].toLowerCase()
  const extension = extensionFor(mimeType, safeName)
  const declaredLength = Number(request.headers['content-length'] || 0)
  if (declaredLength > maxVideoBytes) throw Object.assign(new Error('Video exceeds the 2 GB local upload limit.'), { status: 413 })
  const volume = statfsSync(videoRoot)
  const maxWritableBytes = Math.max(0, volume.bavail * volume.bsize - 1024 ** 3)
  if (declaredLength > 0 && declaredLength > maxWritableBytes) {
    throw Object.assign(new Error('There is not enough free space to save this video while keeping at least 1 GB free on the storage drive. Choose a different drive or free space first.'), { status: 507 })
  }
  const requestedId = request.headers['x-file-id']
  const id = typeof requestedId === 'string' && /^[\w-]{1,80}$/.test(requestedId) ? requestedId : randomUUID()
  const diskName = `${id}${extension}`
  const tempPath = path.join(tempRoot, `${id}.upload`)
  const finalPath = path.join(videoRoot, diskName)
  let size = 0
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length
      if (size > maxVideoBytes) callback(Object.assign(new Error('Video exceeds the 2 GB local upload limit.'), { status: 413 }))
      else if (size > maxWritableBytes) callback(Object.assign(new Error('There is not enough free space to save this video while keeping at least 1 GB free on the storage drive. Choose a different drive or free space first.'), { status: 507 }))
      else callback(null, chunk)
    },
  })
  try {
    await pipeline(request, counter, createWriteStream(tempPath, { flags: 'wx' }))
    if (!size) throw Object.assign(new Error('The video file is empty.'), { status: 400 })
    const addedAt = new Date().toISOString()
    const insert = db.prepare('INSERT INTO videos (id, name, mime_type, size_bytes, added_at, disk_name) VALUES (?, ?, ?, ?, ?, ?)')
    insert.run(id, safeName, mimeType, size, addedAt, diskName)
    const finalRow = { id, name: safeName, mime_type: mimeType, size_bytes: size, added_at: addedAt }
    const { renameSync } = await import('node:fs')
    renameSync(tempPath, finalPath)
    return videoDto(finalRow)
  } catch (error) {
    try { unlinkSync(tempPath) } catch { /* no temporary file was created */ }
    try { unlinkSync(finalPath) } catch { /* final file was not committed */ }
    throw error
  }
}

const mimeByExtension = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.webmanifest', 'application/manifest+json'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.woff2', 'font/woff2'], ['.ico', 'image/x-icon'],
])

function serveBuiltPage(request, response, pathname) {
  if (!existsSync(path.join(distRoot, 'index.html'))) return false
  let requested = decodeURIComponent(pathname)
  if (requested === '/') requested = '/index.html'
  let candidate = path.resolve(distRoot, `.${requested}`)
  if (!candidate.startsWith(`${distRoot}${path.sep}`) && candidate !== path.join(distRoot, 'index.html')) return false
  if (!existsSync(candidate) || !statSync(candidate).isFile()) candidate = path.join(distRoot, 'index.html')
  const extension = path.extname(candidate).toLowerCase()
  response.writeHead(200, {
    'Content-Type': mimeByExtension.get(extension) || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': extension === '.html' ? 'no-cache' : 'public, max-age=3600',
  })
  if (request.method === 'HEAD') response.end()
  else createReadStream(candidate).pipe(response)
  return true
}

const server = createServer(async (request, response) => {
  try {
    if (!setCors(request, response)) return json(response, 403, { error: 'This local API only accepts requests from the GRL Creations app.' })
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      return response.end()
    }
    const requestUrl = new URL(request.url || '/', `http://127.0.0.1:${port}`)
    const pathname = requestUrl.pathname

    if (pathname === '/api/health' && request.method === 'GET') {
      return json(response, 200, { ok: true, storage: 'local', scheduler: 'local-youtube-opt-in' })
    }
    if (pathname === '/api/storage' && request.method === 'GET') {
      const usage = db.prepare('SELECT COUNT(*) AS video_count, COALESCE(SUM(size_bytes), 0) AS video_bytes FROM videos').get()
      const volume = statfsSync(dataRoot)
      return json(response, 200, {
        path: videoRoot,
        videoCount: usage.video_count,
        videoBytes: usage.video_bytes,
        freeBytes: volume.bavail * volume.bsize,
        totalBytes: volume.blocks * volume.bsize,
      })
    }
    if (pathname === '/api/backup' && request.method === 'GET') {
      return sendLocalBackup(response)
    }
    if (pathname === '/api/oauth/youtube/start' && request.method === 'POST') {
      const input = await readJson(request)
      const authUrl = await startYoutubeOauth(input?.accountId, request.headers.origin || '')
      return json(response, 200, { authUrl })
    }
    if (pathname === '/api/accounts' && request.method === 'GET') {
      const rows = db.prepare('SELECT id, platform, display_name, status, created_at FROM accounts ORDER BY created_at').all()
      return json(response, 200, rows.map(accountDto))
    }
    if (pathname === '/api/accounts' && request.method === 'POST') {
      const input = await readJson(request)
      const platform = input?.platform
      const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : ''
      if (!allowedPlatforms.has(platform)) return json(response, 400, { error: 'Choose a supported platform.' })
      if (!displayName || displayName.length > 100) return json(response, 400, { error: 'Account label must contain 1 to 100 characters.' })
      const row = { id: randomUUID(), platform, displayName, status: 'Not connected', createdAt: new Date().toISOString() }
      try {
        db.prepare('INSERT INTO accounts (id, platform, display_name, status, created_at) VALUES (?, ?, ?, ?, ?)').run(row.id, row.platform, row.displayName, row.status, row.createdAt)
      } catch (error) {
        if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) return json(response, 409, { error: 'That account label is already listed for this platform.' })
        throw error
      }
      return json(response, 201, row)
    }
    if (pathname === '/api/generation-drafts' && request.method === 'GET') {
      const rows = db.prepare('SELECT id, provider, prompt, status, created_at, updated_at FROM generation_requests ORDER BY updated_at DESC').all()
      return json(response, 200, rows.map(generationDraftDto))
    }
    if (pathname === '/api/generation-drafts' && request.method === 'POST') {
      const input = await readJson(request)
      const provider = input?.provider === 'TAAFT' ? input.provider : ''
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
      if (!provider) return json(response, 400, { error: 'Choose a video generation provider.' })
      if (!prompt || prompt.length > 10000) return json(response, 400, { error: 'The prompt must contain 1 to 10,000 characters.' })
      const now = new Date().toISOString()
      const id = typeof input?.id === 'string' && /^[\w-]{1,80}$/.test(input.id) ? input.id : randomUUID()
      db.prepare('INSERT INTO generation_requests (id, provider, prompt, status, created_at, updated_at) VALUES (?, ?, ?, \'Draft\', ?, ?)')
        .run(id, provider, prompt, now, now)
      return json(response, 201, { id, provider, prompt, status: 'Draft', createdAt: now, updatedAt: now })
    }
    const generationDraftMatch = pathname.match(/^\/api\/generation-drafts\/([\w-]+)$/)
    if (generationDraftMatch) {
      const id = generationDraftMatch[1]
      if (request.method === 'PUT') {
        const input = await readJson(request)
        const provider = input?.provider === 'TAAFT' ? input.provider : ''
        const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
        if (!provider) return json(response, 400, { error: 'Choose a video generation provider.' })
        if (!prompt || prompt.length > 10000) return json(response, 400, { error: 'The prompt must contain 1 to 10,000 characters.' })
        const now = new Date().toISOString()
        const result = db.prepare('UPDATE generation_requests SET provider = ?, prompt = ?, updated_at = ? WHERE id = ?')
          .run(provider, prompt, now, id)
        if (!result.changes) return json(response, 404, { error: 'Prompt draft not found.' })
        const row = db.prepare('SELECT id, provider, prompt, status, created_at, updated_at FROM generation_requests WHERE id = ?').get(id)
        return json(response, 200, generationDraftDto(row))
      }
      if (request.method === 'DELETE') {
        const result = db.prepare('DELETE FROM generation_requests WHERE id = ?').run(id)
        if (!result.changes) return json(response, 404, { error: 'Prompt draft not found.' })
        return json(response, 200, { ok: true })
      }
    }
    const deliveryMatch = pathname.match(/^\/api\/deliveries\/([\w-]+)\/(schedule-youtube|refresh-youtube)$/)
    if (deliveryMatch && request.method === 'POST') {
      const result = deliveryMatch[2] === 'schedule-youtube'
        ? await scheduleYoutubeDelivery(deliveryMatch[1])
        : await refreshYoutubeDelivery(deliveryMatch[1])
      return json(response, 200, result)
    }
    const accountMatch = pathname.match(/^\/api\/accounts\/([\w-]+)$/)
    if (accountMatch && request.method === 'DELETE') {
      const accountId = accountMatch[1]
      const remoteDelivery = db.prepare(`SELECT id FROM post_deliveries WHERE account_id = ?
        AND (status IN ('Publishing', 'Queued', 'Published') OR review_required = 1) LIMIT 1`).get(accountId)
      if (remoteDelivery) return json(response, 409, { error: 'This account has a YouTube upload in progress, scheduled, published, or needing review. Manage it in YouTube Studio and refresh GRL Creations before removing the profile.' })
      const account = db.prepare('SELECT encrypted_tokens FROM accounts WHERE id = ?').get(accountId)
      if (!account) return json(response, 404, { error: 'Account profile not found.' })
      let revoked = !account.encrypted_tokens
      if (account.encrypted_tokens) {
        try {
          const refreshToken = decryptTokens(account.encrypted_tokens).refresh_token
          if (refreshToken) {
            const revokeResponse = await fetch('https://oauth2.googleapis.com/revoke', {
              method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: refreshToken }),
            })
            revoked = revokeResponse.ok || revokeResponse.status === 400
          }
        } catch (error) {
          console.error('Could not revoke account authorization:', error.message)
          revoked = false
        }
      }
      db.exec('BEGIN')
      try {
        db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId)
        const rows = db.prepare('SELECT id, account_id, account_ids FROM posts').all()
        const updateAccounts = db.prepare('UPDATE posts SET account_id = ?, account_ids = ? WHERE id = ?')
        for (const row of rows) {
          let ids = []
          try { ids = JSON.parse(row.account_ids || '[]') } catch { ids = [] }
          if (!ids.length && row.account_id) ids = [row.account_id]
          if (!ids.includes(accountId)) continue
          ids = ids.filter((id) => id !== accountId)
          updateAccounts.run(ids[0] || null, JSON.stringify(ids), row.id)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return json(response, 200, { ok: true, revoked })
    }
    if (pathname === '/api/videos' && request.method === 'GET') {
      const rows = db.prepare('SELECT id, name, mime_type, size_bytes, added_at FROM videos ORDER BY added_at DESC').all()
      return json(response, 200, rows.map(videoDto))
    }
    if (pathname === '/api/videos' && request.method === 'POST') {
      const video = await saveVideo(request)
      return json(response, 201, video)
    }

    const videoMatch = pathname.match(/^\/api\/videos\/([\w-]+)(?:\/(content))?$/)
    if (videoMatch) {
      const [, id, content] = videoMatch
      const row = db.prepare('SELECT id, name, mime_type, size_bytes, added_at, disk_name FROM videos WHERE id = ?').get(id)
      if (!row) return json(response, 404, { error: 'Video not found.' })
      if (!content && request.method === 'PATCH') {
        const input = await readJson(request)
        const requested = typeof input?.name === 'string' ? input.name.trim() : ''
        if (!requested || requested.length > 240) return json(response, 400, { error: 'Choose a video name between 1 and 240 characters.' })
        if (/[\u0000-\u001f\u007f]/.test(requested)) return json(response, 400, { error: 'Video names cannot contain control characters.' })
        const originalExtension = path.extname(row.name).toLowerCase()
        const incomingExtension = path.extname(requested).toLowerCase()
        let finalName = requested
        if (originalExtension && !incomingExtension) finalName = `${requested}${originalExtension}`
        else if (originalExtension && incomingExtension && incomingExtension !== originalExtension) return json(response, 400, { error: `Keep the original ${originalExtension} extension when renaming this video.` })
        if (finalName.length > 240) return json(response, 400, { error: 'That name is too long once the file extension is restored.' })
        db.prepare('UPDATE videos SET name = ? WHERE id = ?').run(finalName, id)
        return json(response, 200, videoDto({ ...row, name: finalName }))
      }
      if (content && request.method === 'GET') {
        const filePath = path.join(videoRoot, row.disk_name)
        if (!existsSync(filePath)) return json(response, 404, { error: 'Video file is missing from local storage.' })
        response.writeHead(200, { 'Content-Type': row.mime_type, 'Content-Length': row.size_bytes, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' })
        return createReadStream(filePath).pipe(response)
      }
      if (!content && request.method === 'DELETE') {
        const activeDelivery = db.prepare(`SELECT d.id FROM post_deliveries d JOIN posts p ON p.id = d.post_id
          WHERE p.video_id = ? AND (d.status IN ('Publishing', 'Planned', 'Needs connection', 'Failed') OR d.review_required = 1) LIMIT 1`).get(id)
        if (activeDelivery) return json(response, 409, { error: 'This video is still needed by an upload in progress, a plan awaiting delivery, or a delivery needing review. Resolve or cancel those deliveries before removing the source video.' })
        db.exec('BEGIN')
        try {
          db.prepare(`UPDATE posts SET video_id = NULL,
            scheduled_at = CASE WHEN EXISTS (SELECT 1 FROM post_deliveries d WHERE d.post_id = posts.id AND d.status IN ('Queued', 'Published')) THEN scheduled_at ELSE NULL END,
            status = CASE WHEN EXISTS (SELECT 1 FROM post_deliveries d WHERE d.post_id = posts.id AND d.status IN ('Queued', 'Published')) THEN status ELSE 'Draft' END
            WHERE video_id = ?`).run(id)
          db.prepare('DELETE FROM videos WHERE id = ?').run(id)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        try { unlinkSync(path.join(videoRoot, row.disk_name)) } catch { /* database row is removed; an orphan can be cleaned up later */ }
        return json(response, 200, { ok: true })
      }
    }

    if (pathname === '/api/posts' && request.method === 'GET') {
      const rows = db.prepare('SELECT id, title, caption, platform, scheduled_at, auto_publish, status, video_id, account_id, account_ids, created_at FROM posts ORDER BY COALESCE(scheduled_at, created_at)').all()
      return json(response, 200, rows.map(postDto))
    }
    const postMatch = pathname.match(/^\/api\/posts\/([\w-]+)$/)
    if (postMatch) {
      const id = postMatch[1]
      if (request.method === 'PUT') {
        const post = validatePost(await readJson(request))
        if (post.id !== id) return json(response, 400, { error: 'Post ID does not match the URL.' })
        if (db.prepare('SELECT id FROM posts WHERE id = ?').get(id)) rejectWhenRemoteDeliveryExists(id)
        const previous = db.prepare('SELECT created_at FROM posts WHERE id = ?').get(id)
        const createdAt = previous?.created_at || new Date().toISOString()
        db.exec('BEGIN')
        try {
          db.prepare(`INSERT INTO posts (id, title, caption, platform, scheduled_at, auto_publish, status, video_id, account_id, account_ids, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title, caption=excluded.caption, platform=excluded.platform,
            scheduled_at=excluded.scheduled_at, auto_publish=excluded.auto_publish, status=excluded.status, video_id=excluded.video_id,
            account_id=excluded.account_id, account_ids=excluded.account_ids`).run(
            post.id, post.title, post.caption, post.platform, post.scheduledAt, post.autoPublish ? 1 : 0, post.status, post.videoId, post.accountId, JSON.stringify(post.targetAccountIds), createdAt,
          )
          const selected = new Set(post.targetAccountIds)
          const currentDeliveries = db.prepare('SELECT account_id FROM post_deliveries WHERE post_id = ?').all(post.id)
          const removeDelivery = db.prepare('DELETE FROM post_deliveries WHERE post_id = ? AND account_id = ?')
          for (const delivery of currentDeliveries) if (!selected.has(delivery.account_id)) removeDelivery.run(post.id, delivery.account_id)
          const addDelivery = db.prepare(`INSERT INTO post_deliveries (id, post_id, account_id, status, created_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(post_id, account_id) DO NOTHING`)
          const refreshDelivery = db.prepare(`UPDATE post_deliveries SET status = ?, last_error = NULL WHERE post_id = ? AND account_id = ?
            AND (status IN ('Draft', 'Planned', 'Needs connection') OR (status = 'Failed' AND review_required = 0))`)
          for (const accountId of post.targetAccountIds) {
            const account = db.prepare('SELECT status FROM accounts WHERE id = ?').get(accountId)
            const deliveryStatus = post.scheduledAt ? (account?.status === 'Connected' ? 'Planned' : 'Needs connection') : 'Draft'
            addDelivery.run(randomUUID(), post.id, accountId, deliveryStatus, createdAt)
            refreshDelivery.run(deliveryStatus, post.id, accountId)
          }
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        const saved = db.prepare('SELECT id, title, caption, platform, scheduled_at, auto_publish, status, video_id, account_id, account_ids, created_at FROM posts WHERE id = ?').get(post.id)
        return json(response, 200, postDto(saved))
      }
      if (request.method === 'DELETE') {
        if (db.prepare('SELECT id FROM posts WHERE id = ?').get(id)) rejectWhenRemoteDeliveryExists(id)
        const result = db.prepare('DELETE FROM posts WHERE id = ?').run(id)
        if (!result.changes) return json(response, 404, { error: 'Post not found.' })
        return json(response, 200, { ok: true })
      }
    }

    if (pathname.startsWith('/api/')) return json(response, 404, { error: 'API route not found.' })
    if ((request.method === 'GET' || request.method === 'HEAD') && serveBuiltPage(request, response, pathname)) return
    return json(response, 404, { error: 'Build the web app with npm run build before using the production server.' })
  } catch (error) {
    if (response.headersSent) {
      response.destroy()
      return
    }
    const status = Number(error?.status) || 500
    const message = status >= 500 ? 'The local server could not complete that action.' : error.message
    console.error(error)
    return json(response, status, { error: message })
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`GRL Creations local API listening at http://127.0.0.1:${port}`)
  if (process.env.PORT !== '4174') console.log('Local media and database are saved under the project data/ folder.')
})
const automaticYoutubeTimer = setInterval(() => { void processAutomaticYoutubeSchedule() }, 15_000)
automaticYoutubeTimer.unref()
const youtubeStatusTimer = setInterval(() => { void processQueuedYoutubeStatus() }, 60_000)
youtubeStatusTimer.unref()
void processAutomaticYoutubeSchedule()
void processQueuedYoutubeStatus()

function shutdown() {
  clearInterval(automaticYoutubeTimer)
  clearInterval(youtubeStatusTimer)
  server.close(() => {
    db.close()
    process.exit(0)
  })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
