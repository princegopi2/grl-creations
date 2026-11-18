import { createClient } from '@supabase/supabase-js'

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.trim() ?? ''
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim() ?? ''

export const cloudConfigured = Boolean(projectUrl && publishableKey)
export const supabase = cloudConfigured ? createClient(projectUrl, publishableKey, {
  auth: { flowType: 'pkce', autoRefreshToken: true, persistSession: true, detectSessionInUrl: true },
}) : null

let workspaceId: string | null = null
let userId: string | null = null

export function setCloudIdentity(user: string, workspace: string) {
  userId = user
  workspaceId = workspace
}

export function clearCloudIdentity() {
  userId = null
  workspaceId = null
}

export function requireCloudIdentity() {
  if (!supabase || !userId || !workspaceId) throw new Error('Sign in and choose a workspace before using cloud storage.')
  return { supabase, userId, workspaceId }
}

export function getCloudWorkspaceId() {
  return requireCloudIdentity().workspaceId
}
