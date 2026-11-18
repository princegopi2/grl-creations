import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const clients = new WeakMap()

function service(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('The hosted worker is missing its Supabase service settings.')
  let client = clients.get(env)
  if (!client) {
    const secretKey = env.SUPABASE_SECRET_KEY
    const secureFetch = async (input, init = {}) => {
      const headers = new Headers(init.headers)
      if (headers.get('Authorization') === `Bearer ${secretKey}`) headers.delete('Authorization')
      if (!headers.has('apikey')) headers.set('apikey', secretKey)
      return fetch(input, { ...init, headers })
    }
    client = createClient(env.SUPABASE_URL, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: secureFetch },
    })
    clients.set(env, client)
  }
  return client
}

function rpc(env, name, args) {
  return service(env).rpc(name, args).then(({ data, error }) => {
    if (error) throw new Error(`${name}: ${error.message}`)
    return data
  })
}

function tokenKey(env) {
  const value = env.DAYFRAME_TOKEN_ENCRYPTION_KEY?.trim() ?? ''
  if (!/^[a-f\d]{64}$/i.test(value)) throw new Error('The hosted worker encryption key must be 64 hexadecimal characters.')
  return Buffer.from(value, 'hex')
}

function encryptCredentials(env, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', tokenKey(env), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.')
}

function decryptCredentials(env, value) {
  const parts = String(value || '').split('.')
  if (parts.length !== 3) throw new Error('The saved provider credentials have an invalid format.')
  const [ivText, tagText, bodyText] = parts
  const decipher = createDecipheriv('aes-256-gcm', tokenKey(env), Buffer.from(ivText, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8'))
}

function json(body, status = 200, origin = '') {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...(origin ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Vary': 'Origin',
      } : {}),
    },
  })
}

function allowedOrigins(env) {
  return new Set((env.DAYFRAME_WEB_APP_ORIGINS || '').split(',').map((value) => {
    try { return new URL(value.trim()).origin } catch { return '' }
  }).filter(Boolean))
}

function workerEnabled(env) {
  return env.DAYFRAME_WORKER_ENABLED === 'true'
}

function requiredGoogle(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
    throw new Error('The hosted worker is missing its Google OAuth settings.')
  }
  tokenKey(env)
}

const metaGraphVersion = 'v26.0'
function requiredMeta(env, platform) {
  if (platform === 'Threads') {
    if (!env.THREADS_APP_ID || !env.THREADS_APP_SECRET || !env.THREADS_REDIRECT_URI) throw Object.assign(new Error('Meta account connection needs the Threads app ID, secret, and callback set in Cloudflare first.'), { status: 503 })
  } else if (!env.META_APP_ID || !env.META_APP_SECRET || !env.META_REDIRECT_URI) {
    throw Object.assign(new Error('Meta account connection needs the Meta app ID, secret, and callback set in Cloudflare first.'), { status: 503 })
  }
  tokenKey(env)
}

function metaGraph(env, platform = 'Facebook') {
  return `https://${platform === 'Threads' ? 'graph.threads.net' : 'graph.facebook.com'}/${platform === 'Threads' ? 'v1.0' : metaGraphVersion}`
}

async function providerJson(url, init = {}, provider = 'Meta') {
  const response = await fetch(url, init)
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result.error) {
    const error = result.error?.message || result.error_description || `${provider} request failed (${response.status}).`
    throw new Error(error)
  }
  return result
}

async function readJson(request, maxBytes = 8192) {
  const reader = request.body?.getReader()
  if (!reader) throw Object.assign(new Error('Send a valid JSON request.'), { status: 400 })
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw Object.assign(new Error('Request is too large.'), { status: 413 })
    }
    chunks.push(Buffer.from(value))
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('Send a valid JSON request.'), { status: 400 }) }
}

async function startYoutubeOAuth(request, env, origin) {
  if (!origin) return json({ error: 'This GRL Creations website is not allowed to connect accounts.' }, 403)
  requiredGoogle(env)
  const accessToken = request.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!accessToken) return json({ error: 'Sign in to GRL Creations before connecting YouTube.' }, 401, origin)
  const { data: identity, error: identityError } = await service(env).auth.getUser(accessToken)
  if (identityError || !identity.user) return json({ error: 'Your GRL Creations sign-in expired. Sign in again.' }, 401, origin)

  const body = await readJson(request)
  const workspaceId = String(body.workspaceId || '')
  const accountId = String(body.accountId || '')
  const state = randomBytes(32).toString('base64url')
  const stateHash = createHash('sha256').update(state).digest('hex')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  await rpc(env, 'worker_create_youtube_oauth_state', {
    p_workspace_id: workspaceId,
    p_account_id: accountId,
    p_user_id: identity.user.id,
    p_state_hash: stateHash,
    p_code_verifier: verifier,
    p_return_url: `${origin}/`,
  })

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authUrl.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  }).toString()
  return json({ authUrl: authUrl.toString() }, 200, origin)
}

async function generateYoutubeCopy(request, env, origin) {
  if (!origin) return json({ error: 'This GRL Creations website is not allowed to use AI writing.' }, 403)
  if (!env.AI) return json({ error: 'AI writing is not enabled for this workspace yet.' }, 503, origin)
  const accessToken = request.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!accessToken) return json({ error: 'Sign in to GRL Creations before using AI writing.' }, 401, origin)
  const client = service(env)
  const { data: identity, error: identityError } = await client.auth.getUser(accessToken)
  if (identityError || !identity.user) return json({ error: 'Your GRL Creations sign-in expired. Sign in again.' }, 401, origin)

  const body = await readJson(request)
  const workspaceId = String(body.workspaceId || '')
  const field = body.field === 'title' || body.field === 'description' ? body.field : ''
  const brief = String(body.brief || '').trim()
  const videoName = String(body.videoName || '').trim().slice(0, 180)
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !field) return json({ error: 'Choose a workspace and a title or description field.' }, 400, origin)
  if (brief.length < 8 || brief.length > 2000) return json({ error: 'Enter a video summary between 8 and 2,000 characters.' }, 400, origin)
  const { data: membership, error: membershipError } = await client.from('workspace_members').select('workspace_id').eq('workspace_id', workspaceId).eq('user_id', identity.user.id).maybeSingle()
  if (membershipError) throw new Error('Could not verify workspace access.')
  if (!membership) return json({ error: 'You do not have access to this workspace.' }, 403, origin)

  const system = field === 'title'
    ? 'Write one accurate, engaging YouTube video title from the creator notes. Do not invent facts, names, results, or promises. Keep it under 95 characters, avoid angle brackets, and return only the title text.'
    : 'Write a clear YouTube description using only the creator notes. Do not invent facts, names, links, results, or promises. Avoid angle brackets and excessive hashtags. Return only the description text.'
  const context = `${videoName ? `Uploaded filename: ${videoName}\n` : ''}Creator notes about the video:\n${brief}`
  const generated = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
    messages: [{ role: 'system', content: system }, { role: 'user', content: context }],
    max_tokens: field === 'title' ? 96 : 700,
    temperature: 0.45,
    chat_template_kwargs: { enable_thinking: false },
  })
  const value = String(generated?.choices?.[0]?.message?.content ?? generated?.response ?? '').trim().replace(/^['"“”]+|['"“”]+$/g, '')
  if (!value) return json({ error: 'AI did not return draft text. Try adding more detail to your summary.' }, 502, origin)
  if (field === 'title' && ([...value].length > 100 || /[<>]/.test(value))) return json({ error: 'AI returned a title outside YouTube’s limits. Add a shorter summary and try again.' }, 502, origin)
  if (field === 'description' && (new TextEncoder().encode(value).length > 5000 || /[<>]/.test(value))) return json({ error: 'AI returned a description outside YouTube’s limits. Try again with fewer details.' }, 502, origin)
  return json({ value }, 200, origin)
}

async function analyzeYoutubeVideo(request, env, origin) {
  if (!origin) return json({ error: 'This GRL Creations website is not allowed to use video analysis.' }, 403)
  if (!env.AI) return json({ error: 'AI video analysis is not enabled for this workspace yet.' }, 503, origin)
  const accessToken = request.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!accessToken) return json({ error: 'Sign in to GRL Creations before analyzing a video.' }, 401, origin)
  const client = service(env)
  const { data: identity, error: identityError } = await client.auth.getUser(accessToken)
  if (identityError || !identity.user) return json({ error: 'Your GRL Creations sign-in expired. Sign in again.' }, 401, origin)

  const body = await readJson(request, 1_500_000)
  const workspaceId = String(body.workspaceId || '')
  const videoName = String(body.videoName || '').slice(0, 180)
  const frames = Array.isArray(body.frames) ? body.frames : []
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || frames.length !== 3 || frames.some((frame) => typeof frame !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,320000}$/.test(frame))) {
    return json({ error: 'Choose a supported video and try analyzing it again.' }, 400, origin)
  }
  const { data: membership, error: membershipError } = await client.from('workspace_members').select('workspace_id').eq('workspace_id', workspaceId).eq('user_id', identity.user.id).maybeSingle()
  if (membershipError) throw new Error('Could not verify workspace access.')
  if (!membership) return json({ error: 'You do not have access to this workspace.' }, 403, origin)

  const imageParts = frames.map((url) => ({ type: 'image_url', image_url: { url } }))
  const generated = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
    messages: [
      { role: 'system', content: 'You create accurate social video metadata by examining video frames. Return only a JSON object with string keys summary, title, description. The frames are samples from one video in time order. Describe only visible evidence; do not invent dialogue, people names, events, links, claims, or outcomes. The summary should be 1-3 factual sentences. Make a concise engaging YouTube title under 95 characters. Write a useful YouTube description based only on what can be seen, and clearly avoid claiming anything about audio. No markdown fences.' },
      { role: 'user', content: [{ type: 'text', text: `Analyze these three sampled frames from the uploaded video${videoName ? ` named "${videoName}"` : ''}. Draft its summary, title, and description. The frames are in chronological order.` }, ...imageParts] },
    ],
    max_tokens: 700,
    temperature: 0.25,
    chat_template_kwargs: { enable_thinking: false },
  })
  const raw = String(generated?.choices?.[0]?.message?.content ?? generated?.response ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let draft
  try { draft = JSON.parse(raw) } catch { throw Object.assign(new Error('AI could not format the video drafts. Please try again.'), { status: 502 }) }
  const summary = [...String(draft?.summary || '').trim()].slice(0, 2000).join('')
  const title = [...String(draft?.title || '').trim()].slice(0, 100).join('')
  const description = String(draft?.description || '').trim()
  if (!summary || !title || !description || /[<>]/.test(title) || /[<>]/.test(description) || new TextEncoder().encode(description).length > 5000) {
    return json({ error: 'AI returned drafts outside YouTube’s limits. Please try again.' }, 502, origin)
  }
  return json({ summary, title, description }, 200, origin)
}

async function finishYoutubeOAuth(url, env) {
  requiredGoogle(env)
  const state = url.searchParams.get('state') || ''
  if (!state) return new Response('The Google authorization response is missing its state.', { status: 400 })
  const stateHash = createHash('sha256').update(state).digest('hex')
  const oauthState = await rpc(env, 'worker_consume_youtube_oauth_state', { p_state_hash: stateHash })
  if (!oauthState) return new Response('This Google authorization request expired or was already used. Return to GRL Creations and start again.', { status: 400 })

  let returnUrl
  try {
    returnUrl = new URL(oauthState.return_url)
    if (!allowedOrigins(env).has(returnUrl.origin) || returnUrl.pathname !== '/' || returnUrl.search || returnUrl.hash) throw new Error('not allowed')
  } catch {
    return new Response('The saved GRL Creations return address is not allowed.', { status: 400 })
  }
  const finish = (result) => {
    returnUrl.searchParams.set('dayframeYoutube', result)
    return Response.redirect(returnUrl.toString(), 303)
  }
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return finish('error')

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: url.searchParams.get('code'),
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: env.GOOGLE_REDIRECT_URI,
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

    const encryptedCredentials = encryptCredentials(env, {
      access_token: credentials.access_token,
      refresh_token: credentials.refresh_token,
      token_type: credentials.token_type,
      scope: credentials.scope,
      expiry_date: Date.now() + Number(credentials.expires_in || 3600) * 1000,
    })
    await rpc(env, 'worker_save_youtube_credentials', {
      p_workspace_id: oauthState.workspace_id,
      p_account_id: oauthState.account_id,
      p_provider_account_id: channel.id,
      p_encrypted_credentials: encryptedCredentials,
    })
    return finish('connected')
  } catch (error) {
    console.error('YouTube OAuth callback failed:', error instanceof Error ? error.message : 'unknown error')
    return finish('error')
  }
}

async function startMetaOAuth(request, env, origin) {
  if (!origin || !allowedOrigins(env).has(origin)) return json({ error: 'This GRL Creations website is not allowed to connect accounts.' }, 403)
  const accessToken = request.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!accessToken) return json({ error: 'Sign in to GRL Creations before connecting a Meta account.' }, 401, origin)
  const client = service(env)
  const { data: identity, error: identityError } = await client.auth.getUser(accessToken)
  if (identityError || !identity.user) return json({ error: 'Your GRL Creations sign-in expired. Sign in again.' }, 401, origin)
  const body = await readJson(request)
  const platform = ['Facebook', 'Instagram', 'Threads'].includes(body.platform) ? body.platform : ''
  const workspaceId = String(body.workspaceId || '')
  const accountId = String(body.accountId || '')
  if (!platform || !/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[0-9a-f-]{36}$/i.test(accountId)) return json({ error: 'Choose a supported account profile first.' }, 400, origin)
  requiredMeta(env, platform)
  const { data: account, error: accountError } = await client.from('social_accounts').select('id,platform,display_name').eq('workspace_id', workspaceId).eq('id', accountId).eq('platform', platform).maybeSingle()
  if (accountError || !account) return json({ error: 'This account profile is not available in the selected workspace.' }, 403, origin)
  const { data: membership, error: memberError } = await client.from('workspace_members').select('workspace_id').eq('workspace_id', workspaceId).eq('user_id', identity.user.id).maybeSingle()
  if (memberError || !membership) return json({ error: 'You do not have access to this workspace.' }, 403, origin)
  const state = randomBytes(32).toString('base64url')
  await rpc(env, 'worker_create_meta_oauth_state', {
    p_workspace_id: workspaceId, p_account_id: accountId, p_user_id: identity.user.id,
    p_platform: platform, p_display_name: account.display_name,
    p_state_hash: createHash('sha256').update(state).digest('hex'), p_return_url: `${origin}/`,
  })
  const isThreads = platform === 'Threads'
  const authUrl = new URL(isThreads ? 'https://threads.net/oauth/authorize' : `https://www.facebook.com/${metaGraphVersion}/dialog/oauth`)
  const params = new URLSearchParams({
    client_id: isThreads ? env.THREADS_APP_ID : env.META_APP_ID,
    redirect_uri: isThreads ? env.THREADS_REDIRECT_URI : env.META_REDIRECT_URI,
    response_type: 'code', state,
    scope: isThreads ? 'threads_basic,threads_content_publish' : 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish',
  })
  if (!isThreads) params.set('auth_type', 'rerequest')
  authUrl.search = params.toString()
  return json({ authUrl: authUrl.toString() }, 200, origin)
}

async function finishMetaOAuth(url, env, expectedPlatform = '') {
  const state = url.searchParams.get('state') || ''
  if (!state) return new Response('The Meta authorization response is missing its state.', { status: 400 })
  const oauthState = await rpc(env, 'worker_consume_meta_oauth_state', { p_state_hash: createHash('sha256').update(state).digest('hex') })
  if (!oauthState || (expectedPlatform && oauthState.platform !== expectedPlatform)) return new Response('This Meta authorization request expired or was already used. Return to GRL Creations and start again.', { status: 400 })
  const platform = oauthState.platform
  requiredMeta(env, platform)
  let returnUrl
  try {
    returnUrl = new URL(oauthState.return_url)
    if (!allowedOrigins(env).has(returnUrl.origin) || returnUrl.pathname !== '/' || returnUrl.search || returnUrl.hash) throw new Error('not allowed')
  } catch { return new Response('The saved GRL Creations return address is not allowed.', { status: 400 }) }
  const finish = (result) => { returnUrl.searchParams.set('dayframeMeta', result); return Response.redirect(returnUrl.toString(), 303) }
  if (url.searchParams.has('error') || !url.searchParams.get('code')) return finish('error')
  try {
    const label = oauthState.display_name.trim().toLocaleLowerCase()
    let providerId, connectedName, credentials
    if (platform === 'Threads') {
      const response = await providerJson('https://graph.threads.net/oauth/access_token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: env.THREADS_APP_ID, client_secret: env.THREADS_APP_SECRET, grant_type: 'authorization_code', redirect_uri: env.THREADS_REDIRECT_URI, code: url.searchParams.get('code') }),
      }, 'Threads')
      const longToken = await providerJson(`https://graph.threads.net/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: env.THREADS_APP_SECRET, access_token: response.access_token })}`, {}, 'Threads')
      const token = longToken.access_token || response.access_token
      const profile = await providerJson(`https://graph.threads.net/v1.0/me?${new URLSearchParams({ fields: 'id,username', access_token: token })}`, {}, 'Threads')
      if (!profile.id || String(profile.username || '').replace(/^@/, '').toLocaleLowerCase() !== label.replace(/^@/, '')) throw new Error('The signed-in Threads username does not match this profile label. Edit it to the exact @username and connect again.')
      providerId = String(profile.id); connectedName = `@${profile.username}`
      credentials = { access_token: token, expiry_date: Date.now() + Number(longToken.expires_in || 5184000) * 1000, token_type: 'threads', display_name: connectedName }
    } else {
      const tokenUrl = new URL(`${metaGraph(env)}/oauth/access_token`)
      tokenUrl.search = new URLSearchParams({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: env.META_REDIRECT_URI, grant_type: 'fb_exchange_token', fb_exchange_token: url.searchParams.get('code') }).toString()
      // Exchange the code first, then extend its short-lived user token.
      const codeUrl = new URL(`${metaGraph(env)}/oauth/access_token`)
      codeUrl.search = new URLSearchParams({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: env.META_REDIRECT_URI, code: url.searchParams.get('code') }).toString()
      const shortToken = await providerJson(codeUrl.toString(), {}, 'Meta')
      tokenUrl.searchParams.set('fb_exchange_token', shortToken.access_token)
      const longToken = await providerJson(tokenUrl.toString(), {}, 'Meta')
      const pagesUrl = new URL(`${metaGraph(env)}/me/accounts`)
      pagesUrl.search = new URLSearchParams({ fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '100', access_token: longToken.access_token }).toString()
      const pages = await providerJson(pagesUrl.toString(), {}, 'Meta')
      const match = (pages.data || []).find((page) => platform === 'Facebook'
        ? String(page.name || '').trim().toLocaleLowerCase() === label
        : String(page.instagram_business_account?.username || '').replace(/^@/, '').toLocaleLowerCase() === label.replace(/^@/, ''))
      if (!match) throw new Error(platform === 'Instagram'
        ? 'No linked professional Instagram account matches this profile label. Use its exact @username and link it to a Facebook Page.'
        : 'No Facebook Page matches this profile label. Use the exact Page name and confirm it is managed by the signed-in account.')
      if (!match.access_token) throw new Error('Meta did not return a Page access token. Check Page permissions and try again.')
      const linkedInstagram = match.instagram_business_account
      if (platform === 'Instagram' && !linkedInstagram?.id) throw new Error('This Page has no linked professional Instagram account.')
      providerId = platform === 'Facebook' ? String(match.id) : String(linkedInstagram.id)
      connectedName = platform === 'Facebook' ? match.name : `@${linkedInstagram.username}`
      credentials = { access_token: match.access_token, user_access_token: longToken.access_token, page_id: String(match.id), expiry_date: 0, token_type: 'page', display_name: connectedName }
    }
    await rpc(env, 'worker_save_meta_credentials', {
      p_workspace_id: oauthState.workspace_id, p_account_id: oauthState.account_id,
      p_platform: platform, p_provider_account_id: providerId, p_display_name: connectedName,
      p_encrypted_credentials: encryptCredentials(env, credentials),
    })
    return finish('connected')
  } catch (error) {
    console.error(`${platform} OAuth callback failed:`, error instanceof Error ? error.message : 'unknown error')
    return finish('error')
  }
}

async function getAccessToken(env, context) {
  const credentials = decryptCredentials(env, context.encrypted_credentials)
  const clientId = env.GOOGLE_CLIENT_ID
  const clientSecret = env.GOOGLE_CLIENT_SECRET
  if (credentials.access_token && Number(credentials.expiry_date) > Date.now() + 60_000) return { accessToken: credentials.access_token, credentials }
  if (!credentials.refresh_token) throw Object.assign(new Error('Google authorization has expired. Reconnect this YouTube account.'), { reconnect: true })

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: credentials.refresh_token, grant_type: 'refresh_token' }),
  })
  const refreshed = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (refreshed.error === 'invalid_grant') throw Object.assign(new Error('Google authorization expired. Reconnect this YouTube account.'), { reconnect: true })
    throw new Error(refreshed.error_description || refreshed.error || `Google token refresh failed (${response.status}).`)
  }
  Object.assign(credentials, refreshed, { refresh_token: credentials.refresh_token, expiry_date: Date.now() + Number(refreshed.expires_in || 3600) * 1000 })
  await rpc(env, 'worker_save_youtube_credentials', {
    p_workspace_id: context.job.workspace_id,
    p_account_id: context.account.id,
    p_provider_account_id: context.account.provider_account_id,
    p_encrypted_credentials: encryptCredentials(env, credentials),
  })
  return { accessToken: credentials.access_token, credentials }
}

function heartbeat(env, job) {
  let lost = false
  const timer = setInterval(async () => {
    try {
      const retained = await rpc(env, 'worker_renew_publish_job_lease', { p_job_id: job.id, p_lease_token: job.lease_token, p_lease_seconds: 1080 })
      if (retained !== true) lost = true
    } catch (error) {
      console.error('Could not renew publishing lease:', error instanceof Error ? error.message : 'unknown error')
    }
  }, 180_000)
  return { timer, leaseWasLost: () => lost }
}

async function publishYoutube(env, job) {
  const context = await rpc(env, 'worker_get_publish_context', { p_job_id: job.id, p_lease_token: job.lease_token })
  if (context.account.platform !== 'YouTube') throw new Error(`Cloud publishing for ${context.account.platform} is not configured yet.`)
  if (!context.post.scheduled_at || Date.parse(context.post.scheduled_at) <= Date.now()) throw new Error('The scheduled time has passed; choose a new future time before retrying.')
  if ([...context.post.title].length > 100) throw new Error('YouTube titles can contain at most 100 characters.')
  if (/[<>]/.test(context.post.title + context.post.caption)) throw new Error('YouTube titles and descriptions cannot contain < or > characters.')
  if (Buffer.byteLength(context.post.caption || '', 'utf8') > 5000) throw new Error('YouTube descriptions can contain at most 5,000 UTF-8 bytes.')

  const { accessToken } = await getAccessToken(env, context)
  const signal = AbortSignal.timeout(840_000)
  const lease = heartbeat(env, job)
  let uploadStarted = false
  try {
    const initResponse = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      signal,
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

    const { data: signed, error: signError } = await service(env).storage.from('dayframe-media').createSignedUrl(context.video.object_key, 900)
    if (signError || !signed?.signedUrl) throw new Error(`Could not create a temporary private video link: ${signError?.message || 'no link returned'}`)
    const source = await fetch(signed.signedUrl, { signal, cache: 'no-store' })
    if (!source.ok || !source.body) throw new Error(`Could not read the private video file (${source.status}).`)
    const announcedLength = Number(source.headers.get('content-length'))
    if (Number.isSafeInteger(announcedLength) && announcedLength > 0 && announcedLength !== Number(context.video.size_bytes)) {
      await source.body.cancel()
      throw new Error('The private video size does not match its library record.')
    }

    const fixed = new FixedLengthStream(Number(context.video.size_bytes))
    const sourcePipe = source.body.pipeTo(fixed.writable, { signal })
    uploadStarted = true
    const uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      signal,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': context.video.mime_type },
      body: fixed.readable,
    })
    await sourcePipe
    const uploaded = await uploadResponse.json().catch(() => ({}))
    if (uploadResponse.status === 401) throw Object.assign(new Error('Google authorization expired. Reconnect this YouTube account.'), { reconnect: true })
    if (!uploadResponse.ok || !uploaded.id) throw new Error(uploaded.error?.message || `YouTube upload failed (${uploadResponse.status}).`)
    if (lease.leaseWasLost()) throw new Error('YouTube accepted the upload, but the publishing lease was lost. Check YouTube Studio before retrying.')

    const completed = await rpc(env, 'worker_complete_publish_job', {
      p_job_id: job.id,
      p_lease_token: job.lease_token,
      p_provider_post_id: uploaded.id,
      p_provider_scheduled: true,
    })
    if (completed !== true) throw new Error('YouTube accepted the upload, but the worker could not record it. Check YouTube Studio before retrying.')
    console.log(`Scheduled YouTube delivery ${job.delivery_id} as ${uploaded.id}.`)
  } catch (error) {
    const reconnect = Boolean(error.reconnect)
    if (reconnect) await rpc(env, 'worker_mark_youtube_reconnect', { p_workspace_id: context.job.workspace_id, p_account_id: context.account.id }).catch(() => undefined)
    const reviewRequired = uploadStarted && !reconnect
    const retryAt = !uploadStarted && !reconnect && Number(job.attempt_count) < 4
      ? new Date(Date.now() + Math.min(300_000, Math.max(30_000, Number(job.attempt_count) * 30_000))).toISOString()
      : null
    await rpc(env, 'worker_fail_publish_job', {
      p_job_id: job.id,
      p_lease_token: job.lease_token,
      p_error: String(error instanceof Error ? error.message : 'YouTube publishing failed.').slice(0, 500),
      p_retry_at: retryAt,
      p_review_required: reviewRequired,
    }).catch((failure) => console.error('Could not record YouTube failure:', failure instanceof Error ? failure.message : 'unknown error'))
    console.error(`YouTube delivery ${job.delivery_id} failed:`, error instanceof Error ? error.message : 'unknown error')
  } finally {
    clearInterval(lease.timer)
  }
}

async function signedVideoUrl(env, context) {
  const { data, error } = await service(env).storage.from('dayframe-media').createSignedUrl(context.video.object_key, 7200)
  if (error || !data?.signedUrl) throw new Error(`Could not create a temporary private video link: ${error?.message || 'no link returned'}`)
  return data.signedUrl
}

async function getMetaAccessToken(env, context) {
  const credentials = decryptCredentials(env, context.encrypted_credentials)
  if (credentials.token_type !== 'threads' || Number(credentials.expiry_date || 0) > Date.now() + 7 * 24 * 60 * 60 * 1000) return credentials.access_token
  const url = new URL('https://graph.threads.net/refresh_access_token')
  url.search = new URLSearchParams({ grant_type: 'th_refresh_token', access_token: credentials.access_token }).toString()
  const refreshed = await providerJson(url.toString(), {}, 'Threads')
  credentials.access_token = refreshed.access_token
  credentials.expiry_date = Date.now() + Number(refreshed.expires_in || 5184000) * 1000
  await rpc(env, 'worker_save_meta_credentials', {
    p_workspace_id: context.job.workspace_id, p_account_id: context.account.id, p_platform: 'Threads',
    p_provider_account_id: context.account.provider_account_id, p_display_name: credentials.display_name || context.account.provider_account_id,
    p_encrypted_credentials: encryptCredentials(env, credentials),
  })
  return credentials.access_token
}

async function metaRequest(env, path, params, accessToken, method = 'POST', provider = 'Meta', extraHeaders = {}) {
  const endpoint = new URL(`${metaGraph(env, provider)}${path}`)
  endpoint.search = new URLSearchParams({ ...params, access_token: accessToken }).toString()
  return providerJson(endpoint.toString(), { method, headers: extraHeaders }, provider)
}

async function waitForMetaContainer(env, provider, id, accessToken) {
  const host = metaGraph(env, provider)
  for (let attempt = 0; attempt < 75; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4000))
    const url = new URL(`${host}/${encodeURIComponent(id)}`)
    url.search = new URLSearchParams({ fields: provider === 'Instagram' ? 'status_code,status' : 'status,error_message', access_token: accessToken }).toString()
    const status = await providerJson(url.toString(), {}, provider)
    const code = status.status_code || status.status
    if (code === 'FINISHED' || code === 'PUBLISHED') return
    if (code === 'ERROR' || code === 'EXPIRED') throw new Error(status.error_message || `${provider} could not process the video.`)
  }
  throw new Error(`${provider} is still processing the video. Try again later; check the platform before retrying to avoid a duplicate.`)
}

async function publishInstagram(env, context, videoUrl, accessToken, beforePublish) {
  if (!context.post.caption || Buffer.byteLength(context.post.caption, 'utf8') > 2200) throw new Error('Instagram Reels captions must contain 1 to 2,200 bytes.')
  const container = await metaRequest(env, `/${encodeURIComponent(context.account.provider_account_id)}/media`, {
    media_type: 'REELS', video_url: videoUrl, caption: context.post.caption, share_to_feed: 'true',
  }, accessToken, 'POST', 'Instagram')
  if (!container.id) throw new Error('Instagram did not return a Reel processing ID.')
  await waitForMetaContainer(env, 'Instagram', container.id, accessToken)
  beforePublish()
  const published = await metaRequest(env, `/${encodeURIComponent(context.account.provider_account_id)}/media_publish`, { creation_id: String(container.id) }, accessToken, 'POST', 'Instagram')
  if (!published.id) throw new Error('Instagram did not confirm Reel publishing.')
  return String(published.id)
}

async function publishFacebook(env, context, videoUrl, accessToken, beforePublish) {
  const pageId = context.account.provider_account_id
  const start = await metaRequest(env, `/${encodeURIComponent(pageId)}/video_reels`, { upload_phase: 'start' }, accessToken, 'POST', 'Facebook')
  if (!start.video_id || !start.upload_url) throw new Error('Facebook did not return a Reel upload session.')
  const uploadUrl = new URL(start.upload_url)
  if (uploadUrl.protocol !== 'https:' || uploadUrl.hostname !== 'rupload.facebook.com') throw new Error('Facebook returned an unexpected Reel upload address.')
  const uploadResponse = await fetch(uploadUrl.toString(), { method: 'POST', headers: { Authorization: `OAuth ${accessToken}`, file_url: videoUrl } })
  const uploadResult = await uploadResponse.json().catch(() => ({}))
  if (!uploadResponse.ok || uploadResult.success === false) throw new Error(uploadResult.error?.message || `Facebook Reel file transfer failed (${uploadResponse.status}).`)
  beforePublish()
  const finish = await metaRequest(env, `/${encodeURIComponent(pageId)}/video_reels`, {
    video_id: String(start.video_id), upload_phase: 'finish', video_state: 'PUBLISHED', description: context.post.caption || '', title: context.post.title,
  }, accessToken, 'POST', 'Facebook')
  if (finish.success !== true) throw new Error('Facebook did not confirm Reel publishing.')
  return String(start.video_id)
}

async function publishThreads(env, context, videoUrl, accessToken, beforePublish) {
  if ([...(context.post.caption || '')].length > 500) throw new Error('Threads post text can contain up to 500 characters. Shorten the caption before scheduling.')
  const container = await metaRequest(env, '/me/threads', {
    media_type: 'VIDEO', video_url: videoUrl, text: context.post.caption || '',
  }, accessToken, 'POST', 'Threads')
  if (!container.id) throw new Error('Threads did not return a video processing ID.')
  await waitForMetaContainer(env, 'Threads', container.id, accessToken)
  beforePublish()
  const published = await metaRequest(env, '/me/threads_publish', { creation_id: String(container.id) }, accessToken, 'POST', 'Threads')
  if (!published.id) throw new Error('Threads did not confirm publishing.')
  return String(published.id)
}

async function publishMeta(env, job) {
  const context = await rpc(env, 'worker_get_publish_context', { p_job_id: job.id, p_lease_token: job.lease_token })
  const platform = context.account.platform
  if (!['Facebook', 'Instagram', 'Threads'].includes(platform)) throw new Error(`Cloud publishing for ${platform} is not configured.`)
  if (!context.post.scheduled_at || Date.parse(context.post.scheduled_at) > Date.now() + 60_000) throw new Error('The scheduled time is not due yet. Keep this plan scheduled and retry later.')
  const accessToken = await getMetaAccessToken(env, context)
  if (!accessToken) throw new Error('This Meta profile has no saved authorization. Reconnect it.')
  const videoUrl = await signedVideoUrl(env, context)
  const lease = heartbeat(env, job)
  let publishRequestStarted = false
  const markPublishRequest = () => { publishRequestStarted = true }
  try {
    let providerId
    if (platform === 'Instagram') providerId = await publishInstagram(env, context, videoUrl, accessToken, markPublishRequest)
    else if (platform === 'Facebook') providerId = await publishFacebook(env, context, videoUrl, accessToken, markPublishRequest)
    else providerId = await publishThreads(env, context, videoUrl, accessToken, markPublishRequest)
    if (lease.leaseWasLost()) throw new Error(`${platform} accepted the post, but the publishing lease was lost. Check the social account before retrying.`)
    const completed = await rpc(env, 'worker_complete_publish_job', {
      p_job_id: job.id, p_lease_token: job.lease_token, p_provider_post_id: providerId, p_provider_scheduled: false,
    })
    if (completed !== true) throw new Error(`${platform} accepted the post, but GRL Creations could not save the result. Check the account before retrying.`)
    console.log(`Published ${platform} delivery ${job.delivery_id} as ${providerId}.`)
  } catch (error) {
    const message = String(error instanceof Error ? error.message : `${platform} publishing failed.`)
    const reconnect = /invalid oauth|access token|token.*expired|token has expired|code 190|error code 190/i.test(message)
    if (reconnect) await rpc(env, 'worker_mark_meta_reconnect', { p_workspace_id: context.job.workspace_id, p_account_id: context.account.id }).catch(() => undefined)
    const retryAt = !reconnect && !publishRequestStarted && Number(job.attempt_count) < 3
      ? new Date(Date.now() + Math.min(300_000, Math.max(60_000, Number(job.attempt_count) * 60_000))).toISOString() : null
    await rpc(env, 'worker_fail_publish_job', {
      p_job_id: job.id, p_lease_token: job.lease_token, p_error: message.slice(0, 500),
      p_retry_at: retryAt, p_review_required: !reconnect && (publishRequestStarted || /accepted|already published|lease was lost|could not save the result/i.test(message)),
    }).catch((failure) => console.error('Could not record Meta delivery failure:', failure instanceof Error ? failure.message : 'unknown error'))
    console.error(`${platform} delivery ${job.delivery_id} failed:`, message)
  } finally { clearInterval(lease.timer) }
}

async function refreshQueuedStatus(env) {
  const rows = await rpc(env, 'worker_list_queued_youtube_status', { p_limit: 5 })
  for (const row of rows || []) {
    try {
      const context = { job: { workspace_id: row.workspace_id }, account: { id: row.account_id, provider_account_id: row.provider_account_id }, encrypted_credentials: row.encrypted_credentials }
      const { accessToken } = await getAccessToken(env, context)
      const url = new URL('https://www.googleapis.com/youtube/v3/videos')
      url.search = new URLSearchParams({ part: 'status,processingDetails', id: row.provider_post_id }).toString()
      const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
      const result = await response.json().catch(() => ({}))
      if (response.status === 401) {
        await rpc(env, 'worker_mark_youtube_reconnect', { p_workspace_id: row.workspace_id, p_account_id: row.account_id })
        continue
      }
      if (!response.ok) throw new Error(result.error?.message || `YouTube status lookup failed (${response.status}).`)
      const video = result.items?.[0]
      if (!video) continue
      const status = video.status?.privacyStatus === 'public' ? 'Published'
        : video.status?.uploadStatus === 'rejected' || video.processingDetails?.processingStatus === 'failed' ? 'Failed' : 'Queued'
      await rpc(env, 'worker_update_youtube_status', {
        p_workspace_id: row.workspace_id,
        p_delivery_id: row.delivery_id,
        p_provider_post_id: row.provider_post_id,
        p_status: status,
        ...(status === 'Failed' ? { p_error: 'YouTube rejected or could not process this upload. Review it in YouTube Studio.' } : {}),
      })
    } catch (error) {
      console.error(`Could not refresh YouTube delivery ${row.delivery_id}:`, error instanceof Error ? error.message : 'unknown error')
    }
  }
}

async function cleanupPublishedVideos(env) {
  const rows = await rpc(env, 'worker_claim_completed_video_cleanup', { p_limit: 10 })
  for (const row of rows || []) {
    try {
      const { error } = await service(env).storage.from('dayframe-media').remove([row.object_key])
      if (error) throw error
      const removed = await rpc(env, 'worker_finish_completed_video_cleanup', {
        p_workspace_id: row.workspace_id,
        p_video_id: row.video_id,
      })
      if (removed) console.log(`Removed source video ${row.video_id} after all selected uploads were accepted.`)
    } catch (error) {
      console.error(`Could not remove completed source video ${row.video_id}:`, error instanceof Error ? error.message : 'unknown error')
    }
  }
}

async function tick(env) {
  const jobs = await rpc(env, 'worker_claim_publish_jobs', { p_limit: 1, p_lease_seconds: 1080 })
  for (const job of jobs || []) {
    try {
      const context = await rpc(env, 'worker_get_publish_context', { p_job_id: job.id, p_lease_token: job.lease_token })
      if (context.account.platform === 'YouTube') await publishYoutube(env, job)
      else await publishMeta(env, job)
    }
    catch (error) {
      await rpc(env, 'worker_fail_publish_job', {
        p_job_id: job.id,
        p_lease_token: job.lease_token,
        p_error: String(error instanceof Error ? error.message : 'Could not prepare this publishing job.').slice(0, 500),
        p_retry_at: null,
        p_review_required: false,
      }).catch(() => undefined)
      console.error(`Could not prepare publishing job ${job.id}:`, error instanceof Error ? error.message : 'unknown error')
    }
  }
  await refreshQueuedStatus(env)
  await cleanupPublishedVideos(env)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const origin = request.headers.get('Origin') || ''
    const allowed = allowedOrigins(env)
    const corsOrigin = allowed.has(origin) ? origin : ''
    if (request.method === 'OPTIONS' && ['/oauth/youtube/start', '/oauth/meta/start', '/ai/youtube-copy', '/ai/video-summary'].includes(url.pathname)) return json({}, corsOrigin ? 204 : 403, corsOrigin)
    try {
      if (url.pathname === '/health' && request.method === 'GET') return json({ ok: true, worker: 'grl-creations-youtube' })
      if (!workerEnabled(env) && (url.pathname.startsWith('/oauth/youtube/') || url.pathname.startsWith('/oauth/meta/'))) {
        return json({ error: 'Cloud publishing is not enabled yet.' }, 503, corsOrigin)
      }
      if (url.pathname === '/oauth/youtube/start' && request.method === 'POST') return await startYoutubeOAuth(request, env, corsOrigin)
      if (url.pathname === '/oauth/meta/start' && request.method === 'POST') return await startMetaOAuth(request, env, corsOrigin)
      if (url.pathname === '/ai/youtube-copy' && request.method === 'POST') return await generateYoutubeCopy(request, env, corsOrigin)
      if (url.pathname === '/ai/video-summary' && request.method === 'POST') return await analyzeYoutubeVideo(request, env, corsOrigin)
      if (url.pathname === '/oauth/youtube/callback' && request.method === 'GET') return await finishYoutubeOAuth(url, env)
      if (url.pathname === '/oauth/meta/callback' && request.method === 'GET') return await finishMetaOAuth(url, env)
      return json({ error: 'Not found.' }, 404, corsOrigin)
    } catch (error) {
      const status = Number(error?.status) || 500
      const message = status < 500 ? error.message : 'The request could not be completed.'
      console.error('Worker HTTP request failed:', error instanceof Error ? error.message : 'unknown error')
      return json({ error: message }, status, corsOrigin)
    }
  },

  async scheduled(_controller, env) {
    if (!workerEnabled(env)) {
      console.log('Scheduled publishing is disabled; skipping this worker run.')
      return
    }
    try { await tick(env) }
    catch (error) { console.error('Publishing worker tick failed:', error instanceof Error ? error.message : 'unknown error') }
  },
}
