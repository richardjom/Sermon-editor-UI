// VITE_API_BASE points a local build at a local backend; production uses Railway.
const BASE = import.meta.env.VITE_API_BASE || 'https://sermon-editor-production.up.railway.app'

// ---- Auth ---------------------------------------------------------------
// Every call to our API carries the signed-in user's Clerk session token so
// the backend knows who's asking (staff vs. which church). AuthGate sets the
// getter once Clerk has a session; when Clerk isn't configured the getter
// stays null and requests go out without a token, exactly as before.
//
// Only requests to BASE get the header — never presigned R2 URLs, which R2
// would reject if they carried an unexpected Authorization header.
let getAuthToken = null

export function setAuthTokenGetter(fn) {
  getAuthToken = fn
}

async function authHeaders() {
  if (!getAuthToken) return {}
  try {
    const token = await getAuthToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
  } catch {
    return {}
  }
}

async function apiFetch(url, options = {}) {
  return fetch(url, { ...options, headers: { ...(options.headers || {}), ...(await authHeaders()) } })
}

// Download a file from our API (e.g. a PDF) with the auth header attached.
// A plain <a href> can't send headers, so fetch it, then save the blob.
export async function downloadApiFile(url, fallbackName = 'download') {
  const res = await apiFetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const disposition = res.headers.get('Content-Disposition') || ''
  const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)
  const name = match ? decodeURIComponent(match[1]) : fallbackName
  const blobUrl = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = blobUrl
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10000)
}

// Audio-only pipeline (legacy). Kept for backward compatibility.
export async function submitSermon({ client_id, sermon_title, sermon_date, file_url, service_datetime }) {
  const body = { client_id, sermon_title, sermon_date, file_url }
  if (service_datetime) body.service_datetime = service_datetime
  const res = await apiFetch(`${BASE}/process-sermon`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Video pipeline (Phase 4). render_options is optional; when provided,
// each field is independently optional and defaults to safe values.
//
// Shape of render_options:
//   {
//     vertical: boolean,             // 9:16 reframe
//     face_tracking: boolean,        // follow speaker with AI (vertical only)
//     crop_lower_third: boolean,     // drop bottom 30% before reframe
//     // brand_color, logo_url come in PR 2/3
//   }
export async function submitSermonVideo({
  client_id, sermon_title, sermon_date, file_url, render_options, service_datetime,
}) {
  const body = { client_id, sermon_title, sermon_date, file_url }
  if (render_options) body.render_options = render_options
  if (service_datetime) body.service_datetime = service_datetime
  const res = await apiFetch(`${BASE}/process-sermon-video`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function getSermon(id) {
  const res = await apiFetch(`${BASE}/sermon/${id}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function getClientSermons(clientId) {
  const res = await apiFetch(`${BASE}/clients/${clientId}/sermons`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function reprocessSermon(id) {
  const res = await apiFetch(`${BASE}/admin/reprocess/${id}`, { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Render-on-demand for a single clip. Two main uses:
//   - "Render now" on an un-rendered clip → no options
//   - Trim → pass new in/out as start_seconds + end_seconds
// Backend queues a background task and returns immediately; poll
// GET /sermon/{sermon_id} for completion (rendered_video_url appears).
export async function renderClip(clipId, { startSeconds, endSeconds, captionTemplate, captionPosition, captionOutline, captionFont, captionUppercase, captionBold, captionHighlight, manualFrameX, vertical } = {}) {
  const body = {}
  if (typeof startSeconds === 'number') body.start_seconds = startSeconds
  if (typeof endSeconds === 'number') body.end_seconds = endSeconds
  // Caption editor per-clip overrides. Omitted → backend uses the
  // sermon template/render_options exactly as before.
  // "none" = render with no captions at all; any other value picks a template.
  if (typeof captionTemplate === 'string' && captionTemplate) body.caption_template = captionTemplate
  if (typeof captionPosition === 'number') body.caption_position = captionPosition
  if (typeof captionOutline === 'number') body.caption_outline = captionOutline
  if (typeof captionFont === 'string' && captionFont) body.caption_font = captionFont
  if (typeof captionUppercase === 'boolean') body.caption_uppercase = captionUppercase
  if (typeof captionBold === 'boolean') body.caption_bold = captionBold
  // Karaoke active-word highlight: "none" disables the pop, "#RRGGBB" recolors it.
  if (typeof captionHighlight === 'string' && captionHighlight) body.caption_highlight = captionHighlight
  // Manual framing (0-100, 50=center) for vertical output; skips face tracking.
  if (typeof manualFrameX === 'number') body.manual_frame_x = manualFrameX
  // Per-clip export aspect (9:16 vs 16:9) from the caption editor toggle.
  if (typeof vertical === 'boolean') body.vertical = vertical
  const res = await apiFetch(`${BASE}/clip/${clipId}/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Rewrite a single clip's social caption with a fresh, post-ready draft
// (hook line + takeaway + engagement ask + hashtags) instead of the
// transcript-ish default. Runs synchronously and returns the new caption.
export async function regenerateCaption(clipId) {
  const res = await apiFetch(`${BASE}/clip/${clipId}/regenerate-caption`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json() // { clip_id, suggested_caption }
}

// Send a finished (rendered) clip to Cues: it lands on the church's weekly
// "Sermon clip" task there. Waits while Cues copies the video in. Throws
// with the backend's message (e.g. "Render the clip first.").
export async function sendClipToCues(clipId) {
  const res = await apiFetch(`${BASE}/clip/${clipId}/send-to-cues`, { method: 'POST' })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).detail || msg } catch {}
    throw new Error(msg)
  }
  return res.json() // { clip_id, cues: {url, version, sent_at, stale}, task_name, due, board }
}

// Create a custom clip on an existing sermon at a user-supplied
// time range. The backend snaps start/end to the nearest word
// boundaries when the sermon has word_transcript_json. Set
// render=true to queue an immediate render of the new clip.
export async function createCustomClip(sermonId, {
  startSeconds, endSeconds, title, suggestedHook, suggestedCaption,
  transcript, whyItWorks, strength, render,
} = {}) {
  const body = {
    start_seconds: startSeconds,
    end_seconds: endSeconds,
  }
  if (title) body.title = title
  if (suggestedHook) body.suggested_hook = suggestedHook
  if (suggestedCaption) body.suggested_caption = suggestedCaption
  if (transcript) body.transcript = transcript
  if (whyItWorks) body.why_it_works = whyItWorks
  if (strength) body.strength = strength
  if (typeof render === 'boolean') body.render = render
  const res = await apiFetch(`${BASE}/sermons/${sermonId}/clips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${text || 'create-clip failed'}`)
  }
  return res.json()
}

// Bulk-render every unrendered clip on a sermon, sequentially.
// Backend queues a single background task so concurrent ffmpeg
// renders don't OOM Railway.
export async function renderAllClips(sermonId, { onlyHigh = false } = {}) {
  const res = await apiFetch(`${BASE}/sermons/${sermonId}/render-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ only_high: onlyHigh }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Partial-update of a sermon's render_options. Only fields present
// in the `patch` object are written; absent fields keep their
// existing value. Used by the post-submit "Render settings" tab so
// the user can edit options after seeing the clips, rather than
// committing at submit time.
//
// Examples:
//   updateRenderOptions(id, { vertical: true })            // turn vertical on
//   updateRenderOptions(id, { face_tracking: false })      // disable face tracking
//   updateRenderOptions(id, { crop_lower_third: null })    // back to auto-detect
export async function updateRenderOptions(sermonId, patch) {
  const res = await apiFetch(`${BASE}/sermon/${sermonId}/render-options`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch || {}),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${text || 'render-options update failed'}`)
  }
  return res.json()
}

// Dashboard backbone (VE1 deadline-queue spec)
// -------------------------------------------------------------------
// These power the upcoming Deadline Queue dashboard. listJobs is the
// primary feed; listClients / clientsSummary / workload power the
// secondary cards; updateDeadline + markDelivered / unmarkDelivered
// let the editor adjust scheduling without leaving the row.

export async function listJobs({ active = true, limit = 100 } = {}) {
  const qs = new URLSearchParams({ active: String(active), limit: String(limit) })
  const res = await apiFetch(`${BASE}/jobs?${qs}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Single-call dashboard payload — equivalent to listJobs +
// clientsSummary + workload, but one HTTP round-trip instead of
// three. Returns { jobs, now, clients, workload: { days } }.
export async function getDashboard({ active = true, jobsLimit = 200, workloadDays = 7 } = {}) {
  const qs = new URLSearchParams({
    active: String(active),
    jobs_limit: String(jobsLimit),
    workload_days: String(workloadDays),
  })
  const res = await apiFetch(`${BASE}/dashboard?${qs}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function listClients() {
  const res = await apiFetch(`${BASE}/clients`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function updateClient(clientId, patch) {
  const res = await apiFetch(`${BASE}/clients/${clientId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch || {}),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function clientsSummary() {
  const res = await apiFetch(`${BASE}/clients/summary`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function workload({ days = 7 } = {}) {
  const res = await apiFetch(`${BASE}/workload?days=${days}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function updateDeadline(sermonId, serviceDatetime) {
  // Pass null to clear, ISO string to reschedule.
  const body = { service_datetime: serviceDatetime }
  const res = await apiFetch(`${BASE}/sermon/${sermonId}/deadline`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function markDelivered(sermonId) {
  const res = await apiFetch(`${BASE}/sermon/${sermonId}/mark-delivered`, { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function unmarkDelivered(sermonId) {
  const res = await apiFetch(`${BASE}/sermon/${sermonId}/unmark-delivered`, { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}


// Hard-delete a sermon, its clips, and its R2 storage. Notion clip
// pages are intentionally NOT touched; archive those manually if
// needed.
export async function deleteSermon(sermonId) {
  const res = await apiFetch(`${BASE}/sermon/${sermonId}`, { method: 'DELETE' })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${text || 'delete failed'}`)
  }
  return res.json()
}

// ----- PDF export URL builders -----
// These return URLs that the browser can hit directly (the backend
// sends Content-Disposition: attachment so the browser shows a Save
// dialog). No fetch+blob roundtrip needed — just `window.location.href
// = transcriptPdfUrl(id)` or an <a href download>.

export function transcriptPdfUrl(sermonId) {
  return `${BASE}/sermon/${sermonId}/transcript.pdf`
}

// `clipIds` is the array of clip IDs the user wants in the doc — pass
// the IDs of the currently visible/filtered clips. Omit to export every
// clip in the sermon.
export function clipsPdfUrl(sermonId, clipIds) {
  if (!clipIds || !clipIds.length) {
    return `${BASE}/sermon/${sermonId}/clips.pdf`
  }
  const qs = new URLSearchParams({ ids: clipIds.join(',') }).toString()
  return `${BASE}/sermon/${sermonId}/clips.pdf?${qs}`
}

// ----- Direct-to-R2 upload -----
// Two-step flow: mint a presigned PUT URL from our backend, then PUT
// the file directly to R2. The browser never touches Railway with the
// file bytes — Railway has request-body / timeout limits that would
// kill a multi-GB sermon upload. See app/services/storage.py and the
// /uploads/presign endpoint for the backend side.

export async function presignUpload({ filename, contentType }) {
  const res = await apiFetch(`${BASE}/uploads/presign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, content_type: contentType || 'video/mp4' }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${text || 'presign failed'}`)
  }
  return res.json()  // { r2_key, put_url, get_url }
}

// Upload a File to a presigned PUT URL using XHR (so we can report
// progress — fetch() doesn't expose upload progress events natively).
// Returns a Promise that resolves when the upload completes; calls
// onProgress(0..1) periodically while running. Abortable via the
// returned `abort()` function.
export function uploadFileToR2(file, putUrl, { onProgress, contentType } = {}) {
  const xhr = new XMLHttpRequest()
  const done = new Promise((resolve, reject) => {
    xhr.open('PUT', putUrl, true)
    // Must match the Content-Type the URL was signed with, or R2 rejects
    // the PUT with a signature-mismatch error.
    xhr.setRequestHeader('Content-Type', contentType || file.type || 'application/octet-stream')
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(new Error(`R2 PUT failed: HTTP ${xhr.status} ${xhr.responseText?.slice(0, 200) || ''}`))
    }
    // Network-level failure (transfer dropped, host blocked, etc.). Tagged
    // so the caller can fall back to the server-side upload path. NOT
    // necessarily CORS — that used to be the assumption but is verified
    // working; this fires for large-file/transfer/environment failures too.
    xhr.onerror = () => {
      const err = new Error('Direct upload failed (network/transfer error)')
      err.code = 'direct_upload_failed'
      reject(err)
    }
    xhr.onabort = () => reject(new Error('Upload cancelled'))
    xhr.send(file)
  })
  return { done, abort: () => xhr.abort() }
}

// Server-side upload fallback: POST the file to our backend, which streams
// it to R2. Use when the direct presigned PUT fails. Returns { get_url }
// (usable as file_url), same shape the presign flow ends with. Abortable.
export function uploadFileViaBackend(file, { onProgress } = {}) {
  const xhr = new XMLHttpRequest()
  // XHR (not fetch) for upload progress, so attach the auth header by hand.
  const done = authHeaders().then(headers => new Promise((resolve, reject) => {
    xhr.open('POST', `${BASE}/uploads/file`, true)
    if (headers.Authorization) xhr.setRequestHeader('Authorization', headers.Authorization)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)) }
        catch { reject(new Error('Upload succeeded but response was unreadable')) }
      } else {
        reject(new Error(`Server upload failed: HTTP ${xhr.status} ${xhr.responseText?.slice(0, 200) || ''}`))
      }
    }
    xhr.onerror = () => reject(new Error('Server upload network error (could not reach the app backend)'))
    xhr.onabort = () => reject(new Error('Upload cancelled'))
    const form = new FormData()
    form.append('file', file, file.name)
    xhr.send(form)
  }))
  return { done, abort: () => xhr.abort() }
}

// ── Church portal ───────────────────────────────────────────────────────────
// /me says who the API thinks we are (staff / church / member), which routes
// the signed-in user to the producer dashboard or the church portal. The
// /portal/* endpoints return only church-safe fields (see app/portal.py).

export async function getMe() {
  const res = await apiFetch(`${BASE}/me`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// clientId only matters for staff previewing a church; a church member
// always gets their own church.
export async function getPortalSermons(clientId) {
  const qs = clientId ? `?client_id=${encodeURIComponent(clientId)}` : ''
  const res = await apiFetch(`${BASE}/portal/sermons${qs}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function getPortalSermon(sermonId) {
  const res = await apiFetch(`${BASE}/portal/sermon/${sermonId}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// status: 'approved' | 'changes' (note required) | 'none' (clear)
export async function reviewClip(clipId, status, note) {
  const res = await apiFetch(`${BASE}/portal/clip/${clipId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status, note }),
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).detail || msg } catch {}
    throw new Error(msg)
  }
  return res.json()
}

// Replace a clip's post caption (the text pasted into the post, not the
// captions burned into the video).
export async function updateClipCaption(clipId, caption) {
  const res = await apiFetch(`${BASE}/portal/clip/${clipId}/caption`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ caption }),
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).detail || msg } catch {}
    throw new Error(msg)
  }
  return res.json()
}
