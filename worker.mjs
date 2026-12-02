// Muse Chat worker (v0.2.0).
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
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const PORT = 8791
const DATA_DIR = path.join(os.homedir(), '.muse-orca-chat')
const LOG_FILE = path.join(DATA_DIR, 'messages.jsonl')
const STATE_FILE = path.join(DATA_DIR, 'state.json')
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt')
const AVATAR_FILE = path.join(DATA_DIR, 'avatar.png')
const CONNECTED_WINDOW_MS = 20000

let token = ''
let messages = [] // { id, ts, from: 'user' | 'muse', text, mirror? }
let state = {
  nextId: 1,
  museCursor: 0,
  activity: { state: 'idle', text: '', at: 0 },
  identity: { name: 'Muse', avatarVer: 0 },
  prefs: { avatarMode: 'both' }
}
let lastMuseSeen = 0
let server = null
let orcaRef = null

function loadAll() {
  fs.mkdirSync(DATA_DIR, { recursive: true })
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

function presence() {
  const now = Date.now()
  return {
    connected: lastMuseSeen > 0 && now - lastMuseSeen <= CONNECTED_WINDOW_MS,
    agoMs: lastMuseSeen ? now - lastMuseSeen : null,
    activity: state.activity || { state: 'idle', text: '', at: 0 },
    identity: state.identity || { name: 'Muse', avatarVer: 0 }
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
    if (req.method === 'GET' && url.pathname === '/pending') {
      return send(200, {
        messages: messages.filter(
          (m) => m.from === 'user' && m.id > state.museCursor && !m.mirror
        )
      })
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 50) || 50, 500)
      return send(200, { messages: messages.slice(-limit) })
    }
    if (
      req.method === 'POST' &&
      ['/reply', '/ack', '/status', '/mirror', '/identity'].includes(url.pathname)
    ) {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 256 * 1024) req.destroy()
      })
      req.on('end', () => {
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
        if (url.pathname === '/identity') {
          const name = String(data.name ?? '').trim().slice(0, 40)
          if (name) state.identity.name = name
          const b64 = String(data.avatarPngBase64 ?? '')
          if (b64 && b64.length <= 400 * 1024) {
            try {
              fs.writeFileSync(AVATAR_FILE, Buffer.from(b64, 'base64'))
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
        if (!text) return send(400, { error: 'empty text' })
        if (url.pathname === '/mirror') {
          const from = data.from === 'user' ? 'user' : 'muse'
          const msg = append(from, text, true)
          pushMessage(msg)
          return send(200, { ok: true, message: msg })
        }
        // /reply
        const isReceipt = data.receipt === true
        const msg = append('muse', text, false, isReceipt ? { receipt: true } : {})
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
export default async function activate(orca) {
  orcaRef = orca
  loadAll()
  startServer()

  orca.panels.handle('chat.send', async ({ text } = {}) => {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) throw new Error('empty message')
    const msg = append('user', trimmed)
    setActivity('thinking', 'Muse 正在处理…')
    return msg
  })

  orca.panels.handle('chat.history', async ({ limit } = {}) => {
    const n = Math.min(Number(limit || 100) || 100, 500)
    return { messages: messages.slice(-n) }
  })

  orca.panels.handle('chat.info', async () => ({ token, port: PORT }))

  orca.panels.handle('chat.presence', async () => presence())

  orca.panels.handle('chat.prefs.get', async () => state.prefs || { avatarMode: 'both' })

  orca.panels.handle('chat.prefs.set', async ({ avatarMode } = {}) => {
    const allowed = ['both', 'header', 'inline', 'off']
    if (!state.prefs) state.prefs = { avatarMode: 'both' }
    if (allowed.includes(avatarMode)) {
      state.prefs.avatarMode = avatarMode
      saveState()
    }
    return state.prefs
  })

  orca.panels.handle('chat.identity', async () => {
    let avatarDataUrl = null
    try {
      if (fs.existsSync(AVATAR_FILE)) {
        avatarDataUrl =
          'data:image/png;base64,' + fs.readFileSync(AVATAR_FILE).toString('base64')
      }
    } catch {
      // fall through with the bundled avatar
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
