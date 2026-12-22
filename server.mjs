import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sampleNodes } from './sample.mjs'
import { boardSummary, openStorage } from './storage.mjs'
import { WebSocket, WebSocketServer } from 'ws'
import { createAuth } from './auth.mjs'
import { fingerprint, mergeNodes } from './public/merge.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const data = resolve(process.env.MINDMAP_DATA_DIR || join(root, 'data'))
const images = join(data, 'images')
const port = Number(process.env.MINDMAP_PORT || 4317)
const host = process.env.MINDMAP_HOST || '127.0.0.1'
const externalOrigins = (process.env.MINDMAP_ORIGIN || '').split(',').map((value) => value.trim()).filter(Boolean).map((value) => new URL(value))
const external = externalOrigins[0]
if (externalOrigins.some((url) => !['http:', 'https:'].includes(url.protocol) || url.protocol !== external.protocol)) {
  throw new Error('MINDMAP_ORIGIN 必须是协议一致的 HTTP 或 HTTPS 地址')
}
const localAccounts = join(root, 'accounts.json')
const allowAnonymousEditing = process.env.MINDMAP_LOGIN_REQUIRED === 'false'
const accountFile = allowAnonymousEditing ? undefined
  : process.env.MINDMAP_ACCOUNTS_FILE || (existsSync(localAccounts) ? localAccounts : undefined)
const auth = await createAuth(accountFile, external?.protocol === 'https:')
if ((host !== '127.0.0.1' || external) && (!external || (!auth.enabled && !allowAnonymousEditing))) {
  throw new Error('团队访问必须配置 MINDMAP_ORIGIN，并配置账号文件或设置 MINDMAP_LOGIN_REQUIRED=false')
}
const origins = new Set(external ? externalOrigins.map((url) => url.origin) : ['http://127.0.0.1:' + port, 'http://localhost:' + port])
const hosts = new Set([...origins].map((origin) => new URL(origin).host))
const assets = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/i18n.js': ['i18n.js', 'text/javascript'],
  '/i18n.js.map': ['i18n.js', 'text/javascript'],
  '/merge.mjs': ['merge.mjs', 'text/javascript'],
  '/tree.mjs': ['tree.mjs', 'text/javascript'],
  '/style.css': ['style.css', 'text/css']
}

function newBoard(title, nodes = [{ id: 'root', parent: null, text: title }]) {
  return { id: randomUUID(), revision: 0, updatedAt: new Date().toISOString(), nodes }
}

await mkdir(data, { recursive: true })
await mkdir(images, { recursive: true })
const store = await openStorage(data, () => [newBoard('板材行业管理系统', sampleNodes)])

function failure(status, code, variables) {
  return Object.assign(new Error(code), { status, code, variables })
}

async function readJson(request, limit = 256_000) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw failure(415, 'INVALID_JSON')
  }
  const bytes = await readBytes(request, limit, 'PAYLOAD_TOO_LARGE')
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw failure(400, 'INVALID_BODY')
  }
}

async function readBytes(request, limit, message) {
  if (Number(request.headers['content-length']) > limit) throw failure(413, message)
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw failure(413, message)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const imageTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }
const imagePattern = /^[a-f0-9]{64}\.(png|jpg|webp)$/

async function uploadImage(request) {
  const bytes = await readBytes(request, 5 * 1024 * 1024, 'IMAGE_TOO_LARGE')
  let extension
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') extension = 'png'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') extension = 'jpg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') extension = 'webp'
  if (!extension) throw failure(415, 'INVALID_IMAGE')
  const name = createHash('sha256').update(bytes).digest('hex') + '.' + extension
  const temporary = join(images, randomUUID() + '.tmp')
  try {
    await writeFile(temporary, bytes)
    await rename(temporary, join(images, name))
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  return name
}

function validText(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 120
}

function validateNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 300) {
    throw failure(400, 'INVALID_NODES')
  }
  const depths = new Map()
  return nodes.map((node, index) => {
    if (!node || typeof node.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(node.id) ||
        !validText(node.text) || depths.has(node.id) ||
        (index === 0 ? node.id !== 'root' || node.parent !== null : !depths.has(node.parent))) {
      throw failure(400, 'INVALID_NODE')
    }
    const depth = index === 0 ? 0 : depths.get(node.parent) + 1
    if (depth > 12 || (depth === 1 && !['left', 'right'].includes(node.side))) {
      throw failure(400, 'INVALID_BRANCH')
    }
    depths.set(node.id, depth)
    const normalized = { id: node.id, parent: node.parent, text: node.text.trim() }
    if (depth === 1) normalized.side = node.side
    if (node.image !== undefined) {
      if (typeof node.image !== 'string' || !imagePattern.test(node.image)) throw failure(400, 'INVALID_IMAGE_REF')
      normalized.image = node.image
    }
    if (node.color !== undefined) {
      if (typeof node.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(node.color)) throw failure(400, 'INVALID_COLOR')
      normalized.color = node.color.toLowerCase()
    }
    return normalized
  })
}

let writes = Promise.resolve()
function changeWorkspace(update) {
  const task = writes.then(async () => {
    const result = await update()
    await store.flushMenu()
    return result
  })
  writes = task.catch(() => {})
  return task
}

async function getBoard(id, includeTrash = false) {
  const board = await store.readBoard(id)
  if (!board || (!includeTrash && board.trashedAt)) throw failure(404, 'BOARD_MISSING')
  return board
}

function checkGroup(id) {
  if (id !== null && !store.groups.some((group) => group.id === id)) throw failure(400, 'GROUP_MISSING')
  return id
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

function listBoards(trash = false) {
  return store.list(trash).sort((a, b) => (b.trashedAt || b.updatedAt).localeCompare(a.trashedAt || a.updatedAt))
}

const sockets = new WebSocketServer({ noServer: true, maxPayload: 2048 })
function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 1_000_000) socket.send(JSON.stringify(message))
  else if (socket.readyState === WebSocket.OPEN) socket.close(1013)
}

function broadcast(id, message) {
  for (const socket of sockets.clients) {
    if (!auth.user(socket.request)) socket.close(1008)
    else if (socket.boardId === id) send(socket, message)
  }
}

const server = createServer(async (request, response) => {
  try {
    if (!hosts.has(request.headers.host) || (request.headers.origin && !origins.has(request.headers.origin))) {
      throw failure(403, 'BAD_HOST')
    }
    const { pathname, searchParams } = new URL(request.url, 'http://localhost')
    const method = request.method
    if (method === 'GET' && Object.hasOwn(assets, pathname)) {
      const [file, type] = assets[pathname]
      const content = await readFile(join(root, 'public', file))
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' })
      response.end(content)
      return
    }
    if (pathname === '/api/session' && method === 'GET') {
      json(response, 200, { loginRequired: auth.enabled, user: auth.user(request) || null })
      return
    }
    if (pathname === '/api/session' && method === 'POST' && auth.enabled) {
      const cookie = await auth.login(request, await readJson(request, 4000))
      if (!cookie) throw failure(401, 'BAD_CREDENTIALS')
      response.setHeader('Set-Cookie', cookie)
      json(response, 200, { signedIn: true })
      return
    }
    if (pathname === '/api/session' && method === 'DELETE' && auth.enabled) {
      response.setHeader('Set-Cookie', auth.logout(request))
      for (const socket of sockets.clients) if (!auth.user(socket.request)) socket.close(1008)
      json(response, 200, { signedOut: true })
      return
    }
    const user = auth.user(request)
    if (!user) throw failure(401, 'LOGIN_REQUIRED')
    if (method !== 'GET' && user.role !== 'editor') throw failure(403, 'READ_ONLY')
    if (pathname === '/api/menu' && method === 'GET') {
      json(response, 200, { groups: store.groups, boards: listBoards() })
      return
    }
    if (pathname === '/api/boards' && method === 'GET') {
      json(response, 200, listBoards(searchParams.get('trash') === '1'))
      return
    }
    if (pathname === '/api/boards' && method === 'POST') {
      const body = await readJson(request)
      if (!validText(body?.title)) throw failure(400, 'INVALID_TITLE')
      const item = await changeWorkspace(() => {
        const board = { ...newBoard(body.title.trim()), groupId: checkGroup(body.groupId ?? null) }
        return store.saveBoard(board)
      })
      json(response, 201, item)
      return
    }
    if (pathname === '/api/groups' && method === 'GET') {
      json(response, 200, store.groups)
      return
    }
    if (pathname === '/api/groups' && method === 'POST') {
      const body = await readJson(request)
      if (!validText(body?.name)) throw failure(400, 'INVALID_GROUP_NAME')
      const group = await changeWorkspace(async () => {
        const name = body.name.trim()
        if (store.groups.some((item) => item.name === name)) throw failure(409, 'DUPLICATE_GROUP')
        const group = { id: randomUUID(), name }
        await store.saveGroups([...store.groups, group])
        return group
      })
      json(response, 201, group)
      return
    }
    if (pathname === '/api/images' && method === 'POST') {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(request.headers['content-type'])) {
        throw failure(415, 'INVALID_IMAGE')
      }
      json(response, 201, { image: await uploadImage(request) })
      return
    }
    const image = pathname.startsWith('/images/') && imagePattern.exec(pathname.slice(8))
    if (image && method === 'GET') {
      const bytes = await readFile(join(images, image[0])).catch((error) => {
        if (error.code === 'ENOENT') throw failure(404, 'IMAGE_MISSING')
        throw error
      })
      response.writeHead(200, { 'Content-Type': imageTypes[image[1]], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable' })
      response.end(bytes)
      return
    }
    const match = /^\/api\/boards\/([\da-f-]{36})$/.exec(pathname)
    if (match && method === 'GET') {
      json(response, 200, await getBoard(match[1]))
      return
    }
    if (match && method === 'DELETE') {
      const board = await changeWorkspace(async () => {
        const current = await getBoard(match[1], true)
        if (current.trashedAt) return current
        return store.saveBoard({ ...current, trashedAt: new Date().toISOString() })
      })
      broadcast(board.id, { type: 'removed', id: board.id })
      json(response, 200, boardSummary(board))
      return
    }
    if (match && method === 'PATCH') {
      const body = await readJson(request)
      const board = await changeWorkspace(async () => {
        const current = await getBoard(match[1])
        return store.saveBoard({ ...current, groupId: checkGroup(body?.groupId) })
      })
      json(response, 200, boardSummary(board))
      return
    }
    if (match && method === 'PUT') {
      const body = await readJson(request, 512_000)
      const nodes = validateNodes(body?.nodes)
      const base = body.baseNodes === undefined ? undefined : validateNodes(body.baseNodes)
      const source = typeof body.source === 'string' && /^[a-f0-9]{32}$/.test(body.source) ? body.source : undefined
      const result = await changeWorkspace(async () => {
        const current = await getBoard(match[1])
        if (fingerprint(nodes) === fingerprint(current.nodes)) return current
        let next = nodes
        if (body.revision !== current.revision) {
          if (!base) return { conflict: current }
          const merged = mergeNodes(base, nodes, current.nodes, body.preferLocal === true)
          if (!merged.nodes) return { conflict: current, conflicts: merged.conflicts }
          next = validateNodes(merged.nodes)
        }
        return store.saveBoard({ ...current, nodes: next, revision: current.revision + 1, updatedAt: new Date().toISOString() })
      })
      if (!result.conflict) broadcast(result.id, { type: 'board', board: result, source })
      json(response, result.conflict ? 409 : 200, result)
      return
    }
    const trash = /^\/api\/boards\/([\da-f-]{36})\/(restore|purge)$/.exec(pathname)
    if (trash?.[2] === 'restore' && method === 'POST') {
      const board = await changeWorkspace(async () => {
        const current = await getBoard(trash[1], true)
        if (!current.trashedAt) return current
        return store.saveBoard({ ...current, trashedAt: undefined })
      })
      json(response, 200, boardSummary(board))
      return
    }
    if (trash?.[2] === 'purge' && method === 'DELETE') {
      await changeWorkspace(async () => {
        const current = await store.readBoard(trash[1])
        if (!current) return
        if (!current.trashedAt) throw failure(409, 'NOT_TRASHED')
        await store.purgeBoard(current.id)
      })
      json(response, 200, { deleted: true })
      return
    }
    throw failure(404, 'NOT_FOUND')
  } catch (error) {
    if (!error.status) console.error(error)
    if (!response.headersSent) json(response, error.status || 500, { code: error.status ? error.message : 'SERVICE_UNAVAILABLE', variables: error.variables })
  }
})

server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/live' || !hosts.has(request.headers.host) || !origins.has(request.headers.origin) || !auth.user(request)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  sockets.handleUpgrade(request, socket, head, (client) => {
    client.request = request
    client.alive = true
    client.on('pong', () => { client.alive = true })
    client.on('error', () => client.terminate())
    client.on('message', async (raw) => {
      if (!auth.user(request)) return client.close(1008)
      let boardId
      try {
        boardId = JSON.parse(raw.toString())?.boardId
        if (boardId === null) { client.boardId = null; return }
        if (typeof boardId !== 'string' || !/^[a-f0-9-]{36}$/.test(boardId)) return
        client.boardId = boardId
        const board = await getBoard(boardId)
        if (client.boardId === boardId) send(client, { type: 'board', board })
      } catch (error) {
        if (error.status === 404 && client.boardId === boardId) send(client, { type: 'removed', id: boardId })
      }
    })
  })
})
const heartbeat = setInterval(() => {
  for (const socket of sockets.clients) {
    if (!socket.alive || !auth.user(socket.request)) socket.terminate()
    else {
      socket.alive = false
      socket.ping()
    }
  }
}, 30_000)
heartbeat.unref()

server.listen(port, host, () => console.log(external?.origin || ('脑图工作台 http://' + host + ':' + port)))
