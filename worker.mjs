// Muse Chat worker (v0.4.20).
//
// Runs inside Orca as a trusted worker (a plain Node.js process). It:
//  - keeps the chat log on disk (~/.muse-orca-chat/messages.jsonl),
//  - answers the panel: chat.send / chat.history / chat.info / chat.presence,
//  - pushes Muse's replies, mirrored messages and presence changes to
//    open panels (chat.message / chat.presence),
//  - serves Muse (the cloud agent) over HTTP on 127.0.0.1:8791:
//      GET  /health            -> { ok: true }            (no auth)
//      GET  /pending           -> user messages Muse has not acked yet
//                                 (mirrored messages are excluded)
//      GET  /history?limit=N   -> recent messages, both directions
//      POST /ack    { upTo }            -> mark user messages delivered
//      POST /reply  { text }            -> append a reply from Claude
//      POST /status { state, text }     -> set Muse's activity status
//      POST /mirror { from, text }      -> append a message mirrored from
//                                          the main chat (from: user|muse)
//      POST /reply  { text, receipt }   -> receipt:true marks an instant
//                                          "received" note from the relay
//      POST /identity { name, avatarPngBase64 } -> Muse pushes its current
//                                          display name / avatar so the
//                                          panel matches the main app
//    Everything except /health needs the shared token
//    (Authorization: Bearer <token>), generated on first run and stored in
//    ~/.muse-orca-chat/token.txt. The user copies it to Muse once.
//
// Presence: the worker notes the time of Muse's last authenticated call
// (Muse's side polls /pending every few seconds), so the panel can show
// whether Muse is connected, plus the activity Muse last reported.

import http from 'node:http'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
let hostOrca = null // set in activate(); used for host API calls (settings)

const PORT = 8791
const DATA_DIR = path.join(os.homedir(), '.muse-orca-chat')
const LOG_FILE = path.join(DATA_DIR, 'messages.jsonl')
const STATE_FILE = path.join(DATA_DIR, 'state.json')
const WORKER_LOG = path.join(DATA_DIR, 'worker.log')
const STARTED_AT = Date.now()
function wlog(line) {
  try {
    fs.appendFileSync(WORKER_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // logging must never take the worker down
  }
}
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt')
const AVATAR_EXTS = ['gif', 'png', 'jpg', 'webp']
const AVATAR_STATES = ['idle', 'thinking', 'working', 'researching', 'busy']
function findAvatar(dir, state) {
  if (state && state !== 'idle') {
    for (const e of AVATAR_EXTS) {
      const p = path.join(dir, `avatar-${state}.${e}`)
      if (fs.existsSync(p)) return p
    }
  }
  for (const e of AVATAR_EXTS) {
    const p = path.join(dir, `avatar.${e}`)
    if (fs.existsSync(p)) return p
  }
  return null
}
function avatarMime(p) {
  const ext = path.extname(p).slice(1).toLowerCase()
  return ext === 'gif'
    ? 'image/gif'
    : ext === 'jpg'
      ? 'image/jpeg'
      : ext === 'webp'
        ? 'image/webp'
        : 'image/png'
}
const IMAGES_DIR = path.join(DATA_DIR, 'images')
const MAX_IMAGE_CHARS = 4500000
const imageChunks = new Map() // uploadId -> { parts: [], at }
const CONNECTED_WINDOW_MS = 180000

let token = ''
let messages = [] // { id, ts, from: 'user' | 'muse', text, mirror? }
let state = {
  nextId: 1,
  museCursor: 0,
  activity: { state: 'idle', text: '', at: 0 },
  identity: { name: 'Muse', avatarVer: 0 },
  prefs: { avatarMode: 'both' },
  lastUpdate: null,
  quota: null
}
let lastMuseSeen = 0
let server = null
let orcaRef = null

function loadAll() {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.mkdirSync(IMAGES_DIR, { recursive: true })
  if (fs.existsSync(TOKEN_FILE)) {
    token = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  }
  if (!token) {
    token = crypto.randomBytes(24).toString('hex')
    fs.writeFileSync(TOKEN_FILE, token)
  }
  if (fs.existsSync(STATE_FILE)) {
    try {
      state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }
    } catch {
      // keep defaults
    }
  }
  if (!state.activity) state.activity = { state: 'idle', text: '', at: 0 }
  if (!state.identity) state.identity = { name: 'Muse', avatarVer: 0 }
  if (!state.prefs) state.prefs = { avatarMode: 'both' }
  if (typeof state.lastMuseSeen === 'number' && state.lastMuseSeen > 0) {
    lastMuseSeen = state.lastMuseSeen
  }
  if (fs.existsSync(LOG_FILE)) {
    messages = fs
      .readFileSync(LOG_FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const maxId = messages.reduce((m, x) => Math.max(m, x.id || 0), 0)
    if (state.nextId <= maxId) state.nextId = maxId + 1
  }
}

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state))
}

function append(from, text, mirror = false, extra = {}) {
  const msg = { id: state.nextId++, ts: Date.now(), from, text: String(text ?? ''), ...extra }
  if (mirror) msg.mirror = true
  messages.push(msg)
  fs.appendFileSync(LOG_FILE, JSON.stringify(msg) + '\n')
  saveState()
  return msg
}

function cleanCard(c) {
  if (!c || typeof c !== 'object') return null
  const url = String(c.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) return null
  const card = {
    url: url.slice(0, 500),
    title: String(c.title ?? '').trim().slice(0, 120),
    desc: String(c.desc ?? '').trim().slice(0, 300)
  }
  const imageUrl = String(c.imageUrl ?? '').trim()
  if (/^https?:\/\//i.test(imageUrl)) card.imageUrl = imageUrl.slice(0, 500)
  return card
}

// A local-file attachment on a Muse reply: the panel renders an
// "open file" button; clicking it asks this worker (RPC chat.openLocal)
// to open the file with the system default app. Paths are validated
// strictly: absolute Windows path, no shell metacharacters.
function cleanOpenFile(f) {
  if (!f || typeof f !== 'object') return null
  const p = String(f.path ?? '').trim()
  if (!p || p.length > 300) return null
  if (!/^[A-Za-z]:[\\/]/.test(p)) return null
  if (/["&|<>^%`\r\n]/.test(p)) return null
  const label = String(f.label ?? '').trim().slice(0, 80) || p.split(/[\\/]/).pop() || p
  return { path: p, label }
}

function cleanOptions(o) {
  if (!Array.isArray(o)) return null
  const list = o
    .map((x) => String(x ?? '').trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 6)
  return list.length ? list : null
}

async function fetchImageDataUrl(url) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' })
    clearTimeout(timer)
    if (!res.ok) return undefined
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim()
    if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) return undefined
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > 150 * 1024) return undefined
    return `data:${type};base64,${buf.toString('base64')}`
  } catch {
    return undefined
  }
}

function pluginVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8')).version || ''
  } catch {
    return ''
  }
}

function presence() {
  const now = Date.now()
  return {
    connected: lastMuseSeen > 0 && now - lastMuseSeen <= CONNECTED_WINDOW_MS,
    agoMs: lastMuseSeen ? now - lastMuseSeen : null,
    activity: state.activity || { state: 'idle', text: '', at: 0 },
    identity: state.identity || { name: 'Muse', avatarVer: 0 },
    version: pluginVersion(),
    lastUpdate: state.lastUpdate || null,
    quota: state.quota || null
  }
}

function postPresence() {
  try {
    orcaRef?.panels.post('chat.presence', presence())
  } catch {
    // best-effort; the panel also polls presence
  }
}

function setActivity(stateName, text) {
  state.activity = { state: stateName, text: text || '', at: Date.now() }
  saveState()
  postPresence()
}

function pushMessage(msg) {
  try {
    orcaRef?.panels.post('chat.message', msg)
  } catch {
    // panel push is best-effort; the panel also polls history
  }
}

function authed(req) {
  const header = req.headers['authorization'] || ''
  const presented = String(
    header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-chat-token'] || ''
  )
  if (!presented || presented.length !== token.length) return false
  return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(token))
}

function startServer() {
  server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true })
    }
    if (!authed(req)) return send(401, { error: 'unauthorized' })
    lastMuseSeen = Date.now()
    if (lastMuseSeen - (state.lastMuseSeen || 0) > 10000) {
      state.lastMuseSeen = lastMuseSeen
      saveState()
    }
    if (req.method === 'GET' && url.pathname === '/pending') {
      return send(200, {
        messages: messages.filter(
          (m) => m.from === 'user' && m.id > state.museCursor && !m.mirror
        )
      })
    }
    if (req.method === 'GET' && url.pathname === '/image') {
      const file = String(url.searchParams.get('file') || '')
      if (!/^images\/[\w.-]+$/.test(file)) return send(400, { error: 'bad file' })
      const full = path.join(DATA_DIR, file)
      if (!full.startsWith(DATA_DIR) || !fs.existsSync(full)) {
        return send(404, { error: 'not found' })
      }
      const ext = path.extname(full).toLowerCase()
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
      res.writeHead(200, { 'content-type': type })
      return res.end(fs.readFileSync(full))
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 50) || 50, 500)
      return send(200, { messages: messages.slice(-limit) })
    }
    if (req.method === 'GET' && url.pathname === '/diag') {
      let logTail = ''
      try {
        logTail = fs.readFileSync(WORKER_LOG, 'utf8').trim().split('\n').slice(-30).join('\n')
      } catch {
        // no log yet
      }
      return send(200, {
        ok: true,
        version: pluginVersion(),
        startedAt: STARTED_AT,
        lastUpdate: state.lastUpdate || null,
        activity: state.activity || null,
        quota: state.quota || null,
        log: logTail
      })
    }
    if (
      req.method === 'POST' &&
      ['/reply', '/ack', '/status', '/mirror', '/identity', '/quota'].includes(url.pathname)
    ) {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 2 * 1024 * 1024) req.destroy()
      })
      req.on('end', async () => {
        let data = {}
        try {
          data = JSON.parse(body || '{}')
        } catch {
          return send(400, { error: 'bad json' })
        }
        if (url.pathname === '/ack') {
          if (Number.isFinite(data.upTo)) {
            state.museCursor = Math.max(state.museCursor, data.upTo)
            saveState()
          }
          return send(200, { ok: true, museCursor: state.museCursor })
        }
        if (url.pathname === '/status') {
          const allowed = ['idle', 'thinking', 'working', 'researching', 'busy']
          const s = allowed.includes(data.state) ? data.state : 'busy'
          setActivity(s, String(data.text ?? '').slice(0, 120))
          return send(200, { ok: true, activity: state.activity })
        }
        if (url.pathname === '/quota') {
          // Muse's side pushes a quota snapshot (weekly usage of the Muse
          // subscription) for display in the panel header.
          const usedPct = Number.isFinite(data.usedPct) ? data.usedPct : null
          state.quota = {
            usedPct,
            resetsText: String(data.resetsText ?? '').slice(0, 40),
            at: Date.now()
          }
          saveState()
          postPresence()
          return send(200, { ok: true, quota: state.quota })
        }
        if (url.pathname === '/identity') {
          const name = String(data.name ?? '').trim().slice(0, 40)
          if (name) state.identity.name = name
          // Optional per-state avatar: state 'idle' (or absent) replaces the
          // generic avatar; other states replace avatar-<state>.<ext>.
          const st = AVATAR_STATES.includes(data.state) ? data.state : 'idle'
          const stem = st === 'idle' ? 'avatar' : `avatar-${st}`
          const b64 = String(data.avatarPngBase64 ?? '')
          if (b64 && b64.length <= 1400000) {
            try {
              const buf = Buffer.from(b64, 'base64')
              let ext = 'png'
              if (buf.length > 3 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
                ext = 'gif'
              } else if (buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) {
                ext = 'jpg'
              }
              for (const e of AVATAR_EXTS) {
                const p = path.join(DATA_DIR, `${stem}.${e}`)
                if (e !== ext && fs.existsSync(p)) fs.rmSync(p)
              }
              fs.writeFileSync(path.join(DATA_DIR, `${stem}.${ext}`), buf)
              state.identity.avatarVer += 1
            } catch {
              // ignore a bad avatar payload; the name still applies
            }
          }
          saveState()
          postPresence()
          return send(200, { ok: true, identity: state.identity })
        }
        const text = String(data.text ?? '').trim()
        if (!text && !(url.pathname === '/reply' && (data.card || data.openFile || data.image || data.images))) {
          return send(400, { error: 'empty text' })
        }
        if (url.pathname === '/mirror') {
          const from = data.from === 'user' ? 'user' : 'muse'
          const msg = append(from, text, true)
          pushMessage(msg)
          return send(200, { ok: true, message: msg })
        }
        // /reply
        const isReceipt = data.receipt === true
        const extras = {}
        if (!isReceipt) {
          const card = cleanCard(data.card)
          if (card) {
            if (card.imageUrl) {
              const dataUrl = await fetchImageDataUrl(card.imageUrl)
              if (dataUrl) card.image = dataUrl
              delete card.imageUrl
            }
            extras.card = card
          }
          const options = cleanOptions(data.options)
          if (options) extras.options = options
          const openFile = cleanOpenFile(data.openFile)
          if (openFile) extras.openFile = openFile
          // Muse sends images (v0.4.11 single {base64, ext}; v0.4.16 also
          // an `images` array, up to 6) -> stored in the same images/ store
          // as user pastes; the panel renders msg.images (msg.image = first).
          const imgInputs = []
          if (data.image && typeof data.image === 'object') imgInputs.push(data.image)
          if (Array.isArray(data.images)) {
            for (const im of data.images) if (im && typeof im === 'object') imgInputs.push(im)
          }
          const imgRefs = []
          for (const im of imgInputs.slice(0, 6)) {
            const ext = String(im.ext ?? 'png').toLowerCase().replace(/[^a-z]/g, '')
            const b64 = String(im.base64 ?? '')
            if (!['png', 'jpeg', 'jpg', 'gif', 'webp'].includes(ext) || !b64) continue
            try {
              const bytes = Buffer.from(b64, 'base64')
              if (bytes.length > 0 && bytes.length <= 3500000) {
                fs.mkdirSync(IMAGES_DIR, { recursive: true })
                const suffix = imgInputs.length === 1 ? '' : `-${imgRefs.length}`
                const ref = `images/${state.nextId}${suffix}.${ext === 'jpg' ? 'jpeg' : ext}`
                fs.writeFileSync(path.join(DATA_DIR, ref), bytes)
                imgRefs.push(ref)
              }
            } catch {
              // a bad image payload never blocks the text reply
            }
          }
          if (imgRefs.length) {
            extras.images = imgRefs
            extras.image = imgRefs[0]
          }
        }
        const msg = append('muse', text, false, isReceipt ? { receipt: true } : extras)
        pushMessage(msg)
        if (!isReceipt) setActivity('idle', '')
        return send(200, { ok: true, message: msg })
      })
      return
    }
    return send(404, { error: 'not found' })
  })
  server.on('error', (err) => {
    try {
      orcaRef?.log?.error?.(`muse-chat http server: ${err.message}`)
    } catch {
      // ignore
    }
  })
  server.listen(PORT, '127.0.0.1')
}

/** @type {import('orca/worker').Activate} */
let processHooksInstalled = false
function installProcessHooks() {
  if (processHooksInstalled) return
  processHooksInstalled = true
  process.on('uncaughtException', (e) => {
    wlog(`uncaughtException: ${e && e.stack ? e.stack.split('\n')[0] : String(e)}`)
  })
  process.on('unhandledRejection', (e) => {
    wlog(`unhandledRejection: ${String(e).slice(0, 300)}`)
  })
  process.on('exit', (code) => {
    wlog(`exit code=${code}`)
  })
}

export default async function activate(orca) {
  hostOrca = orca
  orcaRef = orca
  installProcessHooks()
  wlog(`start version=${pluginVersion()} pid=${process.pid}`)
  loadAll()
  startServer()

  // Publish the connection token into Orca's plugin settings
  // (Settings → Plugins → Muse Chat → 连接令牌) so the panel header
  // can stay clean. Best effort; the file on disk stays the source of truth.
  try {
    if (hostOrca.host.has('settings.set')) {
      await hostOrca.host.call('settings.set', { key: 'connectToken', value: token })
    }
  } catch {
    // settings API unavailable; the header no longer shows the token
  }

  orca.panels.handle('chat.send', async ({ text, imageUploadId, imageUploadIds } = {}) => {
    const trimmed = String(text ?? '').trim()
    const upIds = []
    if (Array.isArray(imageUploadIds)) {
      for (const u of imageUploadIds) if (u) upIds.push(String(u))
    }
    if (imageUploadId) upIds.push(String(imageUploadId))
    const imgRefs = []
    for (const key of upIds.slice(0, 6)) {
      const entry = imageChunks.get(key)
      imageChunks.delete(key)
      if (!entry) throw new Error('image upload missing or expired')
      const dataUrl = entry.parts.join('')
      const m = /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(dataUrl)
      if (!m) throw new Error('bad image data')
      const bytes = Buffer.from(m[2], 'base64')
      if (bytes.length === 0 || bytes.length > 3500000) throw new Error('image too large')
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
      fs.mkdirSync(IMAGES_DIR, { recursive: true })
      const suffix = upIds.length === 1 ? '' : `-${imgRefs.length}`
      const ref = `images/${state.nextId}${suffix}.${ext}`
      fs.writeFileSync(path.join(DATA_DIR, ref), bytes)
      imgRefs.push(ref)
    }
    if (!trimmed && !imgRefs.length) throw new Error('empty message')
    const msg = append('user', trimmed, false, imgRefs.length ? { images: imgRefs, image: imgRefs[0] } : {})
    setActivity('thinking', `${state.identity.name} 正在处理…`)
    return msg
  })

  orca.panels.handle('chat.wake', async () => {
    // Avatar-click wake: an empty user entry flagged wake:true. It rides the
    // normal /pending queue, so it wakes Muse like any user message; the
    // panel never renders it, and Muse answers it with a status push only.
    const msg = append('user', '', false, { wake: true })
    wlog(`wake ping id=${msg.id}`)
    return { ok: true, id: msg.id }
  })

  orca.panels.handle('chat.image.chunk', async ({ uploadId, idx, chunk } = {}) => {
    const id = String(uploadId || '')
    if (!id) throw new Error('missing uploadId')
    const now = Date.now()
    for (const [k, v] of imageChunks) {
      if (now - v.at > 10 * 60 * 1000) imageChunks.delete(k)
    }
    let entry = imageChunks.get(id)
    if (!entry) {
      entry = { parts: [], at: now }
      imageChunks.set(id, entry)
    }
    entry.at = now
    entry.parts[Number(idx) || 0] = String(chunk || '')
    const total = entry.parts.reduce((n, p) => n + (p ? p.length : 0), 0)
    if (total > MAX_IMAGE_CHARS) {
      imageChunks.delete(id)
      throw new Error('image too large')
    }
    return { ok: true, received: total }
  })

  orca.panels.handle('chat.image.get', async ({ file } = {}) => {
    const f = String(file || '')
    if (!/^images\/[\w.-]+$/.test(f)) throw new Error('bad file')
    const full = path.join(DATA_DIR, f)
    if (!full.startsWith(DATA_DIR) || !fs.existsSync(full)) throw new Error('not found')
    const ext = path.extname(full).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    return { dataUrl: `data:${mime};base64,` + fs.readFileSync(full).toString('base64') }
  })

  // Copy a stored chat image to the Windows clipboard (v0.4.13).
  orca.panels.handle('chat.image.copy', async ({ file } = {}) => {
    const f = String(file || '')
    if (!/^images\/[\w.-]+$/.test(f)) return { ok: false, error: 'bad file' }
    const full = path.join(DATA_DIR, f)
    if (!full.startsWith(DATA_DIR) || !fs.existsSync(full)) return { ok: false, error: 'not found' }
    const psPath = full.replace(/'/g, "''")
    const ps = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Drawing.Image]::FromFile('${psPath}'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()`
    try {
      await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], (err) =>
          err ? reject(err) : resolve()
        )
      })
      wlog(`imageCopy ok: ${f}`)
      return { ok: true }
    } catch (e) {
      wlog(`imageCopy failed: ${f} :: ${String(e).slice(0, 200)}`)
      return { ok: false, error: 'copy failed' }
    }
  })

  // Save a stored chat image into the user's Downloads folder (v0.4.13).
  orca.panels.handle('chat.image.save', async ({ file } = {}) => {
    const f = String(file || '')
    if (!/^images\/[\w.-]+$/.test(f)) return { ok: false, error: 'bad file' }
    const full = path.join(DATA_DIR, f)
    if (!full.startsWith(DATA_DIR) || !fs.existsSync(full)) return { ok: false, error: 'not found' }
    const dest = path.join(os.homedir(), 'Downloads', 'muse-chat-' + path.basename(f))
    try {
      fs.copyFileSync(full, dest)
      wlog(`imageSave ok: ${dest}`)
      return { ok: true, path: dest }
    } catch (e) {
      wlog(`imageSave failed: ${f} :: ${String(e).slice(0, 200)}`)
      return { ok: false, error: 'save failed' }
    }
  })

  orca.panels.handle('chat.history', async ({ limit } = {}) => {
    const n = Math.min(Number(limit || 100) || 100, 500)
    return { messages: messages.slice(-n) }
  })

  orca.panels.handle('chat.info', async () => ({ token, port: PORT }))

  // Open a local file with the system default application (v0.4.7).
  // Uses rundll32's FileProtocolHandler so no shell ever parses the path.
  orca.panels.handle('chat.openLocal', async ({ filePath } = {}) => {
    const f = cleanOpenFile({ path: filePath })
    if (!f) return { ok: false, error: 'bad path' }
    if (!fs.existsSync(f.path)) return { ok: false, error: 'not found' }
    try {
      await new Promise((resolve, reject) => {
        execFile('rundll32.exe', ['url.dll,FileProtocolHandler', f.path], (err) =>
          err ? reject(err) : resolve()
        )
      })
      wlog(`openLocal ok: ${f.path}`)
      return { ok: true }
    } catch (e) {
      wlog(`openLocal failed: ${f.path} :: ${String(e).slice(0, 200)}`)
      return { ok: false, error: 'open failed' }
    }
  })

  // Read a local text file so the panel can display it inline (v0.4.8) —
  // the reliable path when the OS has no default app for the extension.
  const TEXT_EXTS = new Set(['md', 'txt', 'json', 'log', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm', 'js', 'mjs', 'ts', 'py', 'sh', 'ps1'])
  const READ_CAP = 180 * 1024
  orca.panels.handle('chat.readLocal', async ({ filePath } = {}) => {
    const f = cleanOpenFile({ path: filePath })
    if (!f) return { ok: false, error: 'bad path' }
    const ext = (f.path.split('.').pop() || '').toLowerCase()
    if (!TEXT_EXTS.has(ext)) return { ok: false, error: 'not a text file' }
    try {
      const st = fs.statSync(f.path)
      if (!st.isFile()) return { ok: false, error: 'not a file' }
      const buf = fs.readFileSync(f.path)
      const slice = buf.subarray(0, READ_CAP)
      wlog(`readLocal ok: ${f.path} (${slice.length} of ${buf.length} bytes)`)
      return { ok: true, text: slice.toString('utf8'), truncated: buf.length > READ_CAP }
    } catch (e) {
      wlog(`readLocal failed: ${f.path} :: ${String(e).slice(0, 200)}`)
      return { ok: false, error: 'read failed' }
    }
  })

  orca.panels.handle('chat.presence', async () => presence())

  orca.panels.handle('chat.prefs.get', async () => {
    // Source of truth: the plugin's own Orca setting (Settings → Plugins →
    // Muse Chat), contributed via contributes.settings. Fall back to the
    // last panel-chosen value, then the default.
    try {
      if (hostOrca && hostOrca.host && hostOrca.host.has('settings.get')) {
        const r = await hostOrca.host.call('settings.get', {})
        const v = r && r.settings ? r.settings.avatarMode : undefined
        if (['both', 'header', 'inline', 'off'].includes(v)) return { avatarMode: v }
      }
    } catch {
      // settings unavailable (older Orca / not granted); use the fallback
    }
    return state.prefs || { avatarMode: 'both' }
  })

  orca.panels.handle('chat.prefs.set', async ({ avatarMode } = {}) => {
    const allowed = ['both', 'header', 'inline', 'off']
    if (!state.prefs) state.prefs = { avatarMode: 'both' }
    if (allowed.includes(avatarMode)) {
      state.prefs.avatarMode = avatarMode
      saveState()
    }
    return state.prefs
  })

  orca.panels.handle('chat.identity', async ({ state } = {}) => {
    const st = AVATAR_STATES.includes(state) ? state : 'idle'
    let avatarDataUrl = null
    try {
      const p = findAvatar(DATA_DIR, st) || findAvatar(PLUGIN_DIR, st)
      if (p) {
        avatarDataUrl = `data:${avatarMime(p)};base64,` + fs.readFileSync(p).toString('base64')
      }
    } catch {
      // fall through with no avatar override
    }
    return { ...state.identity, avatarDataUrl }
  })
}

export async function deactivate() {
  if (server) {
    await new Promise((resolve) => server.close(resolve))
    server = null
  }
}
