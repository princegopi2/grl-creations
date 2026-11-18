import { useEffect, useState, type FormEvent } from 'react'
import type { GenerationDraft } from './local-store'
import './generation.css'

type GenerationStore = {
  getGenerationDrafts: () => Promise<GenerationDraft[]>
  saveGenerationDraft: (draft: Pick<GenerationDraft, 'provider' | 'prompt'> & { id?: string }) => Promise<GenerationDraft>
  deleteGenerationDraft: (id: string) => Promise<{ ok: boolean }>
}

export default function GenerationStudio({ store, onOpenLibrary }: { store: GenerationStore; onOpenLibrary: () => void }) {
  const [drafts, setDrafts] = useState<GenerationDraft[]>([])
  const [prompt, setPrompt] = useState('')
  const [editingId, setEditingId] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let disposed = false
    void store.getGenerationDrafts().then((items) => { if (!disposed) setDrafts(items) }).catch((cause: unknown) => {
      if (!disposed) setError(cause instanceof Error ? cause.message : 'Could not load saved prompts.')
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [store])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true); setError(''); setNotice('')
    try {
      const saved = await store.saveGenerationDraft({ id: editingId, provider: 'TAAFT', prompt: prompt.trim() })
      setDrafts((current) => [saved, ...current.filter((draft) => draft.id !== saved.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
      setPrompt(''); setEditingId(undefined); setNotice('Prompt draft saved.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save this prompt.')
    } finally { setBusy(false) }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setNotice('Prompt copied.')
    } catch { setError('Clipboard access is not available. Select the prompt text and copy it manually.') }
  }

  async function remove(draft: GenerationDraft) {
    if (!window.confirm('Delete this saved prompt draft?')) return
    try {
      await store.deleteGenerationDraft(draft.id)
      setDrafts((current) => current.filter((item) => item.id !== draft.id))
      if (editingId === draft.id) { setEditingId(undefined); setPrompt('') }
      setNotice('Prompt draft deleted.')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not delete this prompt.') }
  }

  function edit(draft: GenerationDraft) {
    setEditingId(draft.id)
    setPrompt(draft.prompt)
    setNotice('Editing saved prompt.')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  return <section className="subpage generation-page">
    <div className="welcome-row"><div><div className="eyebrow">IDEA TO VIDEO</div><h1>AI Studio</h1><p className="page-subtitle">Shape and save video prompts in GRL Creations, then keep finished videos in your library.</p></div></div>
    <div className="generation-callout"><span>✦</span><p>In-app video generation is not connected yet. Your prompt drafts are saved here, and you can add finished videos to the library. A generation provider must be connected before this page can create video files.</p></div>
    <div className="generation-grid">
      <form className="panel prompt-panel" onSubmit={save}>
        <div className="panel-heading"><div><div className="section-kicker">PROMPT WORKBENCH</div><h2>{editingId ? 'Edit prompt draft' : 'Shape a video idea'}</h2></div><span className="safe-pill">Prompt draft</span></div>
        <label className="generation-label">Video prompt<textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={8} maxLength={10000} placeholder="Describe the scene, subject, movement, visual style, framing, and mood you want…" required /></label>
        <div className="generation-form-footer"><small>{prompt.length.toLocaleString()} / 10,000 characters · Avoid including private information.</small><div>{editingId && <button type="button" className="secondary-button" onClick={() => { setEditingId(undefined); setPrompt('') }}>Cancel</button>}<button className="primary-button" disabled={busy || !prompt.trim()}>{busy ? 'Saving…' : editingId ? 'Update draft' : 'Save prompt'}</button></div></div>
        {(notice || error) && <p className={error ? 'generation-error' : 'generation-notice'} role={error ? 'alert' : 'status'}>{error || notice}</p>}
        <div className="generation-actions"><button type="button" className="secondary-button" onClick={() => void copy(prompt)} disabled={!prompt.trim()}>Copy prompt</button><button type="button" className="secondary-button" onClick={onOpenLibrary}>Add a finished video →</button></div>
      </form>
      <aside className="panel generation-steps"><div className="section-kicker">HOW THIS WORKS</div><h2>From prompt to library</h2><ol><li><span>1</span><div><strong>Save your prompt</strong><small>Keep reusable ideas in this workspace.</small></div></li><li><span>2</span><div><strong>Generate your video</strong><small>In-app generation will be available after a video provider is connected.</small></div></li><li><span>3</span><div><strong>Add it to your library</strong><small>Upload the finished video, then plan a post.</small></div></li></ol></aside>
    </div>
    <div className="post-management generation-drafts"><div className="panel-heading"><div><div className="section-kicker">SAVED IDEAS</div><h2>Prompt drafts</h2></div><span className="post-total">{drafts.length} saved</span></div>
      {loading ? <div className="empty-small">Loading prompt drafts…</div> : drafts.length ? <div className="generation-draft-list">{drafts.map((draft) => <article className="generation-draft" key={draft.id}><div className="generation-draft-top"><span className="safe-pill">Prompt draft</span><small>Updated {new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(draft.updatedAt))}</small></div><p>{draft.prompt}</p><div className="generation-draft-actions"><button className="post-action" onClick={() => void copy(draft.prompt)}>Copy</button><button className="post-action" onClick={() => edit(draft)}>Edit</button><button className="post-action delete" onClick={() => void remove(draft)}>Delete</button></div></article>)}</div> : <div className="empty-small">No prompt drafts yet. Save an idea above to keep it with your studio.</div>}
    </div>
  </section>
}
