import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { clearCloudIdentity, setCloudIdentity, supabase } from './cloud-client'
import { cloudStore } from './cloud-store'
import './cloud.css'

type UserWorkspace = { id: string; name: string }

export default function CloudGate({ children }: { children: (workspace: UserWorkspace, userEmail: string, signOut: () => Promise<void>, switchWorkspace: () => void, deleteWorkspace: () => Promise<void>) => ReactNode }) {
  const [userId, setUserId] = useState<string | null>(null)
  const [userEmail, setUserEmail] = useState('')
  const [workspaces, setWorkspaces] = useState<UserWorkspace[]>([])
  const [activeWorkspace, setActiveWorkspace] = useState<UserWorkspace | null>(null)
  const [workspaceName, setWorkspaceName] = useState('GRL Creations')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const currentUserId = useRef<string | null>(null)

  useEffect(() => {
    const client = supabase
    if (!client) return
    let disposed = false
    let generation = 0
    const activateUser = async (id: string | null, address: string) => {
      if (disposed) return
      const requestId = ++generation
      if (id !== currentUserId.current) {
        currentUserId.current = id
        clearCloudIdentity()
        setWorkspaces([])
        setActiveWorkspace(null)
        setError('')
        setLoading(Boolean(id))
      }
      if (!id) {
        clearCloudIdentity()
        setUserId(null)
        setUserEmail('')
        setWorkspaces([])
        setActiveWorkspace(null)
        setLoading(false)
        return
      }
      setUserId(id)
      setUserEmail(address)
      const { data, error: queryError } = await client.from('workspaces').select('id,name').order('created_at')
      if (disposed || requestId !== generation) return
      if (queryError) {
        setError(`Could not load your workspace: ${queryError.message}`)
        setLoading(false)
        return
      }
      const choices = (data ?? []) as UserWorkspace[]
      setWorkspaces(choices)
      const remembered = localStorage.getItem('dayframe-cloud-workspace-id')
      const chosen = choices.find((item) => item.id === remembered) ?? (choices.length === 1 ? choices[0] : null)
      if (chosen) {
        setActiveWorkspace(chosen)
        setCloudIdentity(id, chosen.id)
      } else if (choices.length > 1) {
        clearCloudIdentity()
        setActiveWorkspace(null)
      } else {
        clearCloudIdentity()
        setActiveWorkspace(null)
      }
      setLoading(false)
    }

    void client.auth.getSession()
      .then(({ data }) => activateUser(data.session?.user.id ?? null, data.session?.user.email ?? ''))
      .catch((cause: unknown) => {
        if (disposed || generation > 0) return
        clearCloudIdentity()
        const detail = cause instanceof Error ? ` (${cause.message})` : ''
        setError(`Could not restore your sign-in session${detail}. Reload GRL Creations and try again.`)
        setLoading(false)
      })
    const { data: authListener } = client.auth.onAuthStateChange((_event, session) => {
      void activateUser(session?.user.id ?? null, session?.user.email ?? '')
    })
    return () => {
      disposed = true
      authListener.subscription.unsubscribe()
    }
  }, [])

  async function signInWithGoogle() {
    if (!supabase) return
    setBusy(true); setError(''); setNotice('')
    const { error: authError } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin },
    })
    setBusy(false)
    if (authError) setError(authError.message)
  }

  async function createWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!supabase || !userId) return
    setBusy(true); setError('')
    const name = workspaceName.trim()
    const { data, error: insertError } = await supabase.rpc('create_workspace', { target_name: name }).single()
    setBusy(false)
    if (insertError) { setError(`Could not create workspace: ${insertError.message}`); return }
    const created = data as UserWorkspace
    localStorage.setItem('dayframe-cloud-workspace-id', created.id)
    setWorkspaces((current) => [...current, created])
    setActiveWorkspace(created)
    setCloudIdentity(userId, created.id)
  }

  function chooseWorkspace(id: string) {
    const selected = workspaces.find((item) => item.id === id)
    if (!selected || !userId) return
    localStorage.setItem('dayframe-cloud-workspace-id', selected.id)
    setCloudIdentity(userId, selected.id)
    setActiveWorkspace(selected)
  }

  function switchWorkspace() {
    clearCloudIdentity()
    setActiveWorkspace(null)
  }

  async function signOut() {
    clearCloudIdentity()
    setActiveWorkspace(null)
    setError('')
    await supabase?.auth.signOut()
  }

  async function deleteWorkspace() {
    if (!supabase || !userId || !activeWorkspace) return
    setBusy(true); setError(''); setNotice('')
    try {
      await cloudStore.deleteWorkspace()
    } catch (deleteError) {
      setBusy(false)
      const message = deleteError instanceof Error ? deleteError.message : String(deleteError)
      setError(`Could not delete workspace: ${message}`)
      throw deleteError
    }
    setBusy(false)
    localStorage.removeItem('dayframe-cloud-workspace-id')
    clearCloudIdentity()
    setWorkspaces((current) => current.filter((item) => item.id !== activeWorkspace.id))
    setActiveWorkspace(null)
    setNotice('Workspace and its stored data were deleted.')
  }

  if (loading) return <div className="cloud-shell"><div className="cloud-card"><div className="cloud-brand">GRL Creations</div><p>Opening your secure workspace…</p></div></div>
  if (userId && activeWorkspace) return <>{children(activeWorkspace, userEmail, signOut, switchWorkspace, deleteWorkspace)}</>

  return <div className="cloud-shell"><main className="cloud-card">
    <div className="cloud-brand">GRL Creations</div>
    <div className="cloud-kicker">YOUR CREATOR STUDIO</div>
    {userId ? <>
      {workspaces.length ? <>
        <h1>Choose a workspace</h1>
        <p>Open the same private video library and plans on each of your devices.</p>
        <div className="cloud-workspaces">{workspaces.map((item) => <button key={item.id} onClick={() => chooseWorkspace(item.id)}>{item.name}<span>Open →</span></button>)}</div>
        <button type="button" className="cloud-text-button" onClick={() => { setWorkspaces([]); setWorkspaceName('GRL Creations') }}>Create another workspace</button>
      </> : <>
        <h1>Create your workspace</h1>
        <p>Your video library and plans will be stored in your private cloud workspace, so you can open them on your computer and phone.</p>
        <form onSubmit={createWorkspace} className="cloud-form">
          <label>Workspace name<input value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} minLength={1} maxLength={100} required /></label>
          <button className="primary-button" disabled={busy}>{busy ? 'Creating…' : 'Create workspace'}</button>
        </form>
      </>}
    </> : <>
      <h1>Sign in to GRL Creations</h1>
      <p>Sign in with Google to use your GRL Creations workspace on your computer and Android device.</p>
      <button type="button" className="google-sign-in" onClick={signInWithGoogle} disabled={busy}>
        <span className="google-mark" aria-hidden="true">G</span>
        {busy ? 'Connecting to Google…' : 'Continue with Google'}
      </button>
    </>}
    {notice && <p className="cloud-notice" role="status">{notice}</p>}
    {error && <p className="cloud-error" role="alert">{error}</p>}
    <small className="cloud-footnote">Your Google account is used only to sign in. Social account passwords are never requested.</small>
  </main></div>
}
