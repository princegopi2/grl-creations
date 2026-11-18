import { useState } from 'react'
import { copyLocalLibraryToCloud, previewLocalImport, type LocalImportPreview, type LocalImportResult } from './cloud-migration'

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export default function CloudLibraryImport() {
  const [preview, setPreview] = useState<LocalImportPreview | null>(null)
  const [result, setResult] = useState<LocalImportResult | null>(null)
  const [progress, setProgress] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function reviewLocalLibrary() {
    setBusy(true); setError(''); setResult(null); setProgress('Checking this PC’s local library…')
    try { setPreview(await previewLocalImport()) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not read the local library.') }
    finally { setBusy(false); setProgress('') }
  }

  async function copyLibrary() {
    setBusy(true); setError(''); setResult(null)
    try { setResult(await copyLocalLibraryToCloud(setProgress)) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The copy did not finish. You can retry; successfully copied items are recognized.') }
    finally { setBusy(false); setProgress('') }
  }

  return <div className="cloud-import-panel">
    <div className="settings-row"><div><strong>Copy this PC’s local library to cloud</strong><small>Copies videos, account labels, and post plans. Your local files stay in place. Account connections and publishing history are not transferred.</small></div><button className="secondary-button" disabled={busy} onClick={() => void reviewLocalLibrary()}>{busy && !preview ? 'Checking…' : 'Review local data'}</button></div>
    {preview && <div className="cloud-import-review">
      <p>This PC has <strong>{preview.videos} videos</strong> ({formatSize(preview.totalVideoBytes)} total), <strong>{preview.accounts} account profiles</strong>, <strong>{preview.posts} post plans</strong>, and <strong>{preview.generationDrafts} AI prompts</strong>. {preview.protectedPosts} posts with active, published, or uncertain deliveries will be skipped.</p>
      {preview.videosAboveCloudLimit > 0 && <p className="cloud-import-warning"><strong>{preview.videosAboveCloudLimit} videos exceed this workspace’s {formatSize(preview.cloudPerVideoLimitBytes)} per-video limit.</strong> They will be left on this PC and skipped; plans that need those videos will be copied as drafts.</p>}
      <p>Copying does not delete local data. Account connections must be set up again. Scheduled plans are copied without automatic publishing; posts that cannot keep a valid future schedule are saved as drafts. Cloud storage limits and charges may apply.</p>
      <button className="primary-button" disabled={busy} onClick={() => void copyLibrary()}>{busy ? 'Copying…' : 'Copy local data to this cloud workspace'}</button>
    </div>}
    {progress && <p className="cloud-import-progress" role="status">{progress}</p>}
    {error && <p className="cloud-error" role="alert">{error}</p>}
    {result && <div className="cloud-import-result" role="status"><strong>Local copy finished.</strong><p>{result.videosCopied} videos copied ({result.videosAlreadyPresent} already present, {result.videosSkippedTooLarge} above the cloud size limit); {result.accountsCopied} account profiles copied ({result.accountsAlreadyPresent} already present); {result.postsCopied} post plans copied ({result.postsAlreadyPresent} already present); {result.generationDraftsCopied} AI prompts copied ({result.generationDraftsAlreadyPresent} already present); {result.postsSkippedProtected} protected posts skipped; {result.schedulesSavedAsDrafts} plans saved as drafts.</p></div>}
  </div>
}
