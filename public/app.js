import { fingerprint, mergeNodes } from './merge.mjs'
import { childrenByParent, filterParentOptions, parentOptions, reparentNode } from './tree.mjs'
import { createI18n } from './i18n.js'

const i18n = createI18n()
const t = (key, variables) => i18n.t(key, variables)
const $ = (id) => document.getElementById(id)

$('language').onclick = () => i18n.toggle()
i18n.onChange(() => {
  dateLabel = new Intl.DateTimeFormat(i18n.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const filter = $('group-filter')
  for (const group of groups) {
    const option = [...filter.options].find((item) => item.value === group.id)
    if (option) option.text = group.name
  }
  swatches.forEach((swatch, index) => {
    const name = colorPresets[index][0]
    const color = swatch.style.getPropertyValue('--swatch').toUpperCase()
    swatch.title = t('color.names')[name] + ' ' + color
    swatch.setAttribute('aria-label', t('color.names')[name])
  })
  if ($('delete-dialog').open && deleteTarget) confirmRemoval(deleteTarget.id, deleteTarget.name, deleteTarget.purge)
  syncColorFields()
  requestAnimationFrame(() => { render(); renderControls(); renderTrash() })
})

const viewport = $('viewport')
const layer = $('nodes')
const canvas = $('lines')
const paint = canvas.getContext('2d')
const preview = $('preview')
const previewStage = $('preview-stage')
const previewImage = $('full-image')
const imagePopover = $('image-popover')
const hoverImage = $('hover-image')
const imagePanel = $('image-panel')
const panelResize = $('image-panel-resize')
const canvasArea = imagePanel.parentElement
const palette = [
  ['#c3a04e', '#f2e2a6', '#544215'], ['#7e91a8', '#dce6f0', '#334960'],
  ['#6c9888', '#d5e8df', '#2d574a'], ['#ce9070', '#f4dcca', '#75442f'],
  ['#a0809f', '#eddfed', '#674963'], ['#99a983', '#e4ebd9', '#455638']
]
const rootColors = ['#ad563f', '#ad563f', '#ffffff']
const colorPresets = [
  ['红色', '#dc2626'], ['橙色', '#ea580c'], ['琥珀色', '#d97706'],
  ['橄榄绿', '#648526'], ['绿色', '#15803d'], ['青绿色', '#0f766e'],
  ['湖蓝色', '#0284c7'], ['蓝色', '#2563eb'], ['靛蓝色', '#4f46e5'],
  ['紫色', '#9333ea'], ['玫红色', '#db2777'], ['灰色', '#475569']
]
const cache = new Map()
const viewportState = { x: 0, y: 0, zoom: 1 }
let dateLabel = new Intl.DateTimeFormat(i18n.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const branchGap = 29
const branchJoint = 13
let listing = []
let groups = []
let trashItems = []
let trashRequest = 0
let moveTarget
let parentTarget
let active
let selection = 'root'
let editor
let placements = []
let connectorPlacements
let connectorPaths = []
let canvasView
let drawFrame = null
let requestNumber = 0
let loading = true
let listingLoaded = false
let deleteTarget
let notice = ''
let uploadTarget
let dragging
let nodeDrag
let suppressDragClick = false
let user
let teamMode = false
let live
let reconnectTimer
let previewFullscreen
let imagesHidden = false
let hoveredImageNode
let imagePopoverTimer
let panelWidth = 32
let panelDrag
try {
  imagesHidden = localStorage.getItem('mindmap-images-hidden') === 'true'
  const savedWidth = Number(localStorage.getItem('mindmap-image-panel-width'))
  if (savedWidth >= 15 && savedWidth <= 75) panelWidth = savedWidth
} catch { /* browser storage unavailable */ }
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
const sessionSource = randomId()
const canEdit = () => user?.role === 'editor'

async function api(url, options) {
  const response = await fetch(url, options)
  const data = await response.json()
  if (!response.ok) {
    if (response.status === 401 && teamMode && url !== '/api/session') showLogin()
    throw Object.assign(new Error(data.code ? t('errors.' + data.code, data.variables) : (data.message || t('common.failed'))), data, { status: response.status })
  }
  return data
}

const boardUrl = (id) => '/api/boards/' + id
const imageUrl = (name) => '/images/' + name
const jsonRequest = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
const rootOf = (board) => board.nodes[0]
const nodeById = (board, id) => board?.nodes.find((node) => node.id === id)
const draftKey = (id) => (teamMode ? 'mindmap-draft:' + user?.username + ':' : 'mindmap-draft:') + id
const foldsKey = (id) => (teamMode ? 'mindmap-folds:' + user?.username + ':' : 'mindmap-folds:') + id

function loadFolds(id) {
  try {
    const saved = JSON.parse(localStorage.getItem(foldsKey(id)))
    if (Array.isArray(saved)) return new Set(saved)
  } catch { /* browser storage unavailable */ }
  return new Set()
}

function setFold(board, id, collapsed) {
  if (board.folds.has(id) === collapsed) return
  if (collapsed) board.folds.add(id)
  else board.folds.delete(id)
  try {
    if (board.folds.size) localStorage.setItem(foldsKey(board.id), JSON.stringify([...board.folds]))
    else localStorage.removeItem(foldsKey(board.id))
  } catch { /* retain the current view in memory */ }
}

function updateDraft(board) {
  if (!canEdit()) return
  try {
    if (board.dirty) localStorage.setItem(draftKey(board.id), JSON.stringify({ revision: board.revision, nodes: board.nodes, baseNodes: board.baseNodes }))
    else localStorage.removeItem(draftKey(board.id))
    board.draftAvailable = true
  } catch {
    board.draftAvailable = false
  }
}

function register(data) {
  let draft
  if (canEdit()) {
    try { draft = JSON.parse(localStorage.getItem(draftKey(data.id))) } catch { /* browser storage unavailable */ }
  }
  const hasDraft = Array.isArray(draft?.nodes) && draft.nodes.length > 0 && fingerprint(draft.nodes) !== fingerprint(data.nodes)
  const board = {
    ...data, nodes: hasDraft ? draft.nodes : data.nodes, folds: loadFolds(data.id),
    baseNodes: (hasDraft && draft.revision !== data.revision) ? draft.baseNodes : data.nodes,
    revision: hasDraft ? draft.revision : data.revision,
    dirty: hasDraft, draftAvailable: true, past: [], future: [], uploading: new Set()
  }
  if (hasDraft && draft.revision !== data.revision && !board.baseNodes) board.conflict = data
  cache.set(board.id, board)
  updateDraft(board)
  if (hasDraft && !board.conflict) scheduleSave(board)
  return board
}

function setListItem(board) {
  listing = listing.filter((item) => item.id !== board.id)
  listing.push({ id: board.id, title: rootOf(board).text, count: board.nodes.length, updatedAt: board.updatedAt, groupId: board.groupId ?? null })
}

function sortedBoards() {
  return [...listing].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

function groupName(id) {
  return groups.find((group) => group.id === id)?.name || t('group.ungrouped')
}

function setGroupOptions(select, value, includeAll = false) {
  select.replaceChildren(...(includeAll ? [new Option(t('group.all'), 'all')] : []),
    new Option(t('group.ungrouped'), ''), ...groups.map((group) => new Option(group.name, group.id)))
  select.value = value
  if (select.selectedIndex < 0) select.selectedIndex = 0
}

function renderList() {
  const filter = $('group-filter').value
  const query = $('board-search').value.trim().toLowerCase()
  const items = sortedBoards()
    .filter((item) => filter === 'all' || (item.groupId || '') === filter)
    .map((item) => {
      const board = cache.get(item.id)
      return { item, board, name: board ? rootOf(board).text : item.title }
    })
    .filter(({ name }) => !query || name.toLowerCase().includes(query))
  $('total').textContent = items.length
  const empty = $('list-empty')
  empty.hidden = !listingLoaded || items.length > 0 || (!query && filter === 'all')
  if (!empty.hidden) {
    const message = query ? '没有匹配的画板' : '此分组还没有画板'
    if (empty.textContent !== message) empty.textContent = message
  }
  $('boards').replaceChildren(...items.map(({ item, board, name }) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'board-link'
    button.title = name
    if (active?.id === item.id) button.setAttribute('aria-current', 'page')
    const mark = document.createElement('span')
    mark.textContent = '◇'
    mark.setAttribute('aria-hidden', 'true')
    const label = document.createElement('span')
    const title = document.createElement('strong')
    title.textContent = name
    const meta = document.createElement('small')
    meta.textContent = (board?.nodes.length ?? item.count) + ' ' + t('node.topics') + ' · ' + (item.groupId ? groupName(item.groupId) : dateLabel.format(new Date(item.updatedAt)))
    label.append(title, meta)
    button.append(mark, label)
    button.addEventListener('click', () => {
      openBoard(item.id)
      if (matchMedia('(max-width: 700px)').matches) showSidebar(false)
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'board-delete'
    remove.textContent = t('common.delete')
    remove.setAttribute('aria-label', t('node.deleteBoard') + name)
    remove.onclick = () => confirmRemoval(item.id, name, false)
    const move = document.createElement('button')
    move.type = 'button'
    move.className = 'board-move'
    move.textContent = t('group.move')
    move.setAttribute('aria-label', t('node.moveBoard') + name)
    move.onclick = () => {
      if (loading) return
      moveTarget = item.id
      $('move-name').textContent = name
      $('move-error').hidden = true
      setGroupOptions($('move-group'), item.groupId || '')
      $('move-dialog').showModal()
    }
    const row = document.createElement('div')
    row.className = 'board-row'
    row.append(button)
    if (canEdit()) row.append(move, remove)
    return row
  }))
}

function renderStatus() {
  const status = $('save-state')
  const empty = listingLoaded && !listing.length && !loading
  $('empty-boards').hidden = !empty
  status.hidden = empty
  let state = 'saved'
  if (loading) { status.textContent = t('status.opening'); state = 'pending' }
  else if (!active) { status.textContent = t('status.notOpen'); state = 'error' }
  else if (active.conflict) { status.textContent = t('status.newVersion'); state = 'error' }
  else if (active.error) { status.textContent = t('status.saveFailed'); state = 'error' }
  else if (active.uploading.size) { status.textContent = t('status.uploading'); state = 'pending' }
  else if (active.dirty) { status.textContent = t('status.saving'); state = 'pending' }
  else if (!canEdit()) status.textContent = t('status.readOnly')
  else status.textContent = t('status.saved')
  status.dataset.state = state
  $('retry').hidden = empty || (!active?.error && (Boolean(active) || loading))
  const message = active?.conflict
    ? t('status.conflict')
    : (active?.error || notice)
  $('notice-text').textContent = message || ''
  $('notice').hidden = !message
  $('keep-mine').hidden = $('use-server').hidden = !active?.conflict
}

function scheduleSave(board) {
  clearTimeout(board.timer)
  if (!board.deleted && !board.conflict) board.timer = setTimeout(() => save(board), 250)
}

function save(board) {
  clearTimeout(board.timer)
  if (board.saving) return board.saving
  if (!canEdit() || board.deleted || !board.dirty || board.conflict) return
  board.saving = persistBoard(board)
  return board.saving
}

async function persistBoard(board) {
  board.error = ''
  const sent = board.nodes
  renderStatus()
  try {
    const saved = await api(boardUrl(board.id), jsonRequest('PUT', {
      revision: board.revision, baseNodes: board.baseNodes, nodes: sent, source: sessionSource, preferLocal: board.preferLocal
    }))
    if (board.deleted) return
    const newer = board.nodes === sent ? { nodes: saved.nodes } : mergeNodes(sent, board.nodes, saved.nodes)
    board.preferLocal = false
    if (!newer.nodes) {
      board.baseNodes = sent
      board.conflict = saved
      updateDraft(board)
      return
    }
    const mergedRemote = fingerprint(sent) !== fingerprint(saved.nodes)
    board.nodes = newer.nodes
    board.baseNodes = saved.nodes
    board.revision = saved.revision
    board.updatedAt = saved.updatedAt
    board.groupId = saved.groupId
    board.dirty = fingerprint(board.nodes) !== fingerprint(saved.nodes)
    updateDraft(board)
    setListItem(board)
    if (mergedRemote) refreshBoardView(board)
    else if (!editor) renderList()
  } catch (error) {
    if (board.deleted) return
    board.conflict = error.conflict
    if (!board.conflict) board.error = t('status.unsaved')
  } finally {
    board.saving = false
    flushRemote(board)
    renderStatus()
    if (board.dirty && !board.error && !board.conflict) scheduleSave(board)
  }
}

function replaceNodes(board, nodes) {
  board.nodes = nodes
  board.dirty = true
  board.error = ''
  updateDraft(board)
  scheduleSave(board)
  renderStatus()
}

function remember(board, previous) {
  board.past.push(previous)
  if (board.past.length > 50) board.past.shift()
  board.future = []
}

function edit(board, nodes, nextSelection = selection) {
  if (!canEdit() || board.deleted) return
  remember(board, board.nodes)
  replaceNodes(board, nodes)
  if (board === active) {
    selection = nextSelection
    render()
  }
}

async function openBoard(id, supplied) {
  stopNodeDrag()
  finishEditor()
  if (active?.dirty) save(active)
  notice = ''
  const currentRequest = ++requestNumber
  loading = true
  renderStatus()
  try {
    const board = supplied ? register(supplied) : (cache.get(id) || register(await api(boardUrl(id))))
    if (requestNumber !== currentRequest) return
    active = board
    subscribe()
    selection = 'root'
    try { localStorage.setItem('mindmap-active', id) } catch { /* optional preference */ }
    setListItem(board)
    render()
    fit()
  } catch {
    if (requestNumber === currentRequest) notice = t('status.openFailed')
  } finally {
    if (requestNumber === currentRequest) {
      loading = false
      renderControls()
      renderStatus()
    }
  }
}

async function initialize() {
  loading = true
  renderStatus()
  refreshTrash()
  try {
    const { boards, groups: savedGroups } = await api('/api/menu')
    listing = boards
    groups = savedGroups
    listingLoaded = true
    setGroupOptions($('group-filter'), $('group-filter').value, true)
    $('list-error').hidden = true
    renderList()
    let last
    try { last = localStorage.getItem('mindmap-active') } catch { /* optional preference */ }
    const first = listing.find((item) => item.id === last) || listing[0]
    if (first) await openBoard(first.id)
    else {
      loading = false
      render()
    }
  } catch {
    loading = false
    $('list-error').textContent = t('status.listFailed')
    $('list-error').hidden = false
    renderStatus()
  }
}

function refreshBoardView(board) {
  board.past = []
  board.future = []
  if (active !== board) return
  if (editor) {
    board.redrawPending = true
    return
  }
  if (!nodeById(board, selection)) selection = 'root'
  render()
}

function flushRemote(board) {
  const remote = board.remote
  if (!remote || board.saving || editor?.board === board) return
  if (remote.revision <= board.revision) { board.remote = undefined; return }
  if (board.conflict) {
    if (remote.revision > board.conflict.revision) board.conflict = remote
    return
  }
  if (board.dirty) return
  board.remote = undefined
  board.baseNodes = remote.nodes
  Object.assign(board, remote)
  setListItem(board)
  refreshBoardView(board)
}

function subscribe() {
  if (live?.readyState === WebSocket.OPEN) live.send(JSON.stringify({ boardId: active?.id || null }))
}

function connectLive() {
  clearTimeout(reconnectTimer)
  if (!user || (live && live.readyState < WebSocket.CLOSING)) return
  const url = new URL('/live', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  live = socket
  socket.onopen = () => {
    if (socket !== live) return
    $('live-status').textContent = t('status.live')
    subscribe()
    for (const board of cache.values()) if (board.dirty && board.error) save(board)
  }
  socket.onmessage = (event) => {
    if (socket !== live) return
    const message = JSON.parse(event.data)
    if (message.type === 'board' && message.source !== sessionSource) {
      const board = cache.get(message.board.id)
      if (!board || board.deleted || message.board.revision <= board.revision || message.board.revision <= board.remote?.revision) return
      board.remote = message.board
      flushRemote(board)
      renderStatus()
    } else if (message.type === 'removed' && active?.id === message.id) {
      const board = active
      // Leave any local draft on this device in case the team restores the board.
      board.deleted = true
      clearTimeout(board.timer)
      if (editor?.board === board) finishEditor()
      cache.delete(board.id)
      active = undefined
      subscribe()
      initialize()
    }
  }
  socket.onclose = () => {
    if (socket !== live) return
    $('live-status').textContent = t('status.reconnecting')
    if (user) reconnectTimer = setTimeout(async () => {
      if (teamMode) {
        const session = await api('/api/session').catch(() => null)
        if (session && !session.user) { showLogin(); return }
      }
      connectLive()
    }, 1800)
  }
}

function showLogin() {
  stopNodeDrag()
  $('live-status').hidden = true
  if (!$('login-dialog').open) $('login-dialog').showModal()
}

async function start() {
  try {
    const session = await api('/api/session')
    teamMode = session.loginRequired
    user = session.user
    if (!user) { showLogin(); return }
    $('live-status').hidden = !teamMode
    $('live-status').textContent = t('status.connecting')
    $('logout').hidden = !teamMode
    for (const id of ['create', 'create-empty', 'new-group']) $(id).hidden = !canEdit()
    connectLive()
    await initialize()
  } catch {
    loading = false
    notice = t('status.serviceFailed')
    renderStatus()
  }
}

$('login-dialog').addEventListener('cancel', (event) => event.preventDefault())
$('login-form').onsubmit = async (event) => {
  event.preventDefault()
  const submit = event.currentTarget.querySelector('button')
  const errorMessage = $('login-error')
  submit.disabled = true
  errorMessage.hidden = true
  try {
    await api('/api/session', jsonRequest('POST', { username: $('login-name').value.trim(), password: $('login-password').value }))
    location.reload()
  } catch (error) {
    errorMessage.textContent = error.status ? error.message : t('common.connectFailed')
    errorMessage.hidden = false
    submit.disabled = false
  }
}
$('logout').onclick = async () => {
  try {
    await api('/api/session', { method: 'DELETE' })
    location.reload()
  } catch {
    notice = t('status.logoutFailed')
    renderStatus()
  }
}

function customColors(color, depth) {
  const rgb = color.slice(1).match(/../g).map((pair) => Number.parseInt(pair, 16))
  if (depth > 1) {
    const ink = rgb.map((value) => Math.round(value * .48).toString(16).padStart(2, '0')).join('')
    return [color, color, '#' + ink]
  }
  const luminance = rgb.map((value) => value / 255)
    .map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0)
  return [color, color, luminance > .179 ? '#000000' : '#ffffff']
}

function layout(nodes, { folds, expanded = false, hideImages = false } = {}) {
  const children = childrenByParent(nodes)
  const vertices = []
  const dimensions = (node, depth) => {
    paint.font = [ '750 24px', '650 16px', '400 13px' ][Math.min(depth, 2)] + ' "Microsoft YaHei", sans-serif'
    const width = Math.ceil(paint.measureText(node.text).width) + [44, 30, 22][Math.min(depth, 2)]
    const thumbnail = node.image && !hideImages
    const markerWidth = node.image && hideImages ? 24 : 0
    return { width: Math.max(thumbnail ? 142 : 64, expanded ? width : Math.min(depth ? 265 : 388, width)) + markerWidth, height: [54, 39, 33][Math.min(depth, 2)] + (thumbnail ? 72 : 0) }
  }
  function measure(node, depth, parent, side, defaults, inherited) {
    const color = node.color || inherited
    const colors = color ? customColors(color, depth) : defaults
    const collapsed = folds?.has(node.id) || false
    const vertex = { node, depth, parent, side, colors, ...dimensions(node, depth), hasChildren: children.get(node.id).length > 0, collapsed }
    vertex.children = collapsed ? [] : children.get(node.id).map((child) => measure(child, depth + 1, vertex, side, defaults, color))
    vertex.span = Math.max(vertex.height, sum(vertex.children, 6))
    return vertex
  }
  const sum = (items, gap) => items.reduce((total, item) => total + item.span, 0) + Math.max(0, items.length - 1) * gap
  const root = { node: nodes[0], depth: 0, colors: nodes[0].color ? customColors(nodes[0].color, 0) : rootColors, ...dimensions(nodes[0], 0), x: 0, y: 0 }
  vertices.push(root)
  function place(vertex, y) {
    const direction = vertex.side === 'left' ? -1 : 1
    vertex.x = vertex.parent.x + direction * (vertex.parent.width / 2 + (vertex.depth === 1 ? 63 : branchGap) + vertex.width / 2)
    vertex.y = y
    vertices.push(vertex)
    distribute(vertex.children, y, 6)
  }
  function distribute(items, center, gap) {
    let top = center - sum(items, gap) / 2
    for (const item of items) {
      place(item, top + item.span / 2)
      top += item.span + gap
    }
  }
  const branches = children.get('root').map((node, index) => measure(node, 1, root, node.side, palette[index % palette.length]))
  for (const side of ['left', 'right']) distribute(branches.filter((branch) => branch.side === side), 0, 21)
  return vertices
}

function drawChildBranches(parent, direction, stroke) {
  const children = parent.children
  if (!children.length) return
  const start = parent.x + direction * parent.width / 2
  const anchor = parent.y + (parent.depth > 1 ? parent.height / 2 : 0)
  const joint = start + direction * branchJoint
  const tips = children.map((child) => child.y + child.height / 2)
  const first = tips[0]
  const last = tips[tips.length - 1]
  const top = Math.min(anchor, first + 7)
  const bottom = Math.max(anchor, last - 7)

  const paths = new Map([[parent.colors[0], ['M', start, anchor, 'H', joint, 'M', joint, top, 'V', bottom]]])
  children.forEach((child, index) => {
    const color = child.colors[0]
    if (!paths.has(color)) paths.set(color, [])
    const path = paths.get(color)
    const y = tips[index]
    const turn = Math.sign(anchor - y)
    const radius = Math.min(7, Math.abs(anchor - y))
    path.push('M', joint, y + turn * radius)
    if (radius) path.push('Q', joint, y, joint + direction * radius, y)
    path.push('H', child.x + direction * child.width / 2)
  })
  const ends = children.map((child) => child.x + direction * child.width / 2)
  const bounds = {
    left: Math.min(start, joint, ...ends), right: Math.max(start, joint, ...ends),
    top: Math.min(anchor, first), bottom: Math.max(anchor, last)
  }
  for (const [color, path] of paths) stroke(path.join(' '), color, 1.7, bounds)
}

function drawConnectors(vertices, stroke) {
  for (const v of vertices.slice(1)) {
    const sign = v.side === 'left' ? -1 : 1
    if (v.depth === 1) {
      const start = v.parent.x + sign * v.parent.width / 2
      const end = v.x - sign * v.width / 2
      const bend = start + (end - start) * .55
      const y = v.parent.y
      stroke(['M', start, y, 'C', bend, y, bend, v.y, end, v.y].join(' '), v.colors[0], 2.7, {
        left: Math.min(start, end), right: Math.max(start, end),
        top: Math.min(y, v.y), bottom: Math.max(y, v.y)
      })
    }
    drawChildBranches(v, sign, stroke)
  }
}

function draw(reuseCanvas = false) {
  if (drawFrame !== null) {
    cancelAnimationFrame(drawFrame)
    drawFrame = null
  }
  if (connectorPlacements !== placements) {
    connectorPlacements = placements
    connectorPaths = []
    canvasView = undefined
    drawConnectors(placements, (path, color, width, bounds) => {
      connectorPaths.push({ path: new Path2D(path), color, width, bounds })
    })
  }
  const { x, y, zoom } = viewportState
  const ratio = devicePixelRatio || 1
  const width = viewport.clientWidth
  const height = viewport.clientHeight
  const padding = Math.min(192, Math.ceil(Math.min(width, height) / 4))
  const view = canvasView
  // The extra area keeps newly exposed connectors visible while the bitmap moves.
  if (!reuseCanvas || !view || view.zoom !== zoom || view.ratio !== ratio ||
      view.width !== width || view.height !== height ||
      Math.abs(x - view.x) > padding || Math.abs(y - view.y) > padding) {
    const bitmapWidth = width + 2 * padding
    const bitmapHeight = height + 2 * padding
    if (canvas.width !== Math.round(bitmapWidth * ratio) || canvas.height !== Math.round(bitmapHeight * ratio)) {
      canvas.width = Math.round(bitmapWidth * ratio)
      canvas.height = Math.round(bitmapHeight * ratio)
    }
    canvas.style.width = bitmapWidth + 'px'
    canvas.style.height = bitmapHeight + 'px'
    paint.setTransform(1, 0, 0, 1, 0, 0)
    paint.clearRect(0, 0, canvas.width, canvas.height)
    paint.setTransform(zoom * ratio, 0, 0, zoom * ratio, (x + padding) * ratio, (y + padding) * ratio)
    paint.lineCap = 'round'
    const left = (-x - padding) / zoom
    const right = (width - x + padding) / zoom
    const top = (-y - padding) / zoom
    const bottom = (height - y + padding) / zoom
    for (const { path, color, width, bounds } of connectorPaths) {
      const margin = width / 2 + 1 / zoom
      if (bounds.right + margin < left || bounds.left - margin > right ||
          bounds.bottom + margin < top || bounds.top - margin > bottom) continue
      paint.strokeStyle = color
      paint.lineWidth = width
      paint.stroke(path)
    }
    canvasView = { x, y, zoom, ratio, width, height }
  }
  canvas.style.transform = 'translate3d(' + (x - canvasView.x - padding) + 'px,' + (y - canvasView.y - padding) + 'px,0)'
  layer.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + zoom + ')'
  if (editor?.input.isConnected) positionEditor(editor.input)
  const zoomLabel = Math.round(zoom * 100) + '%'
  if ($('zoom-level').textContent !== zoomLabel) $('zoom-level').textContent = zoomLabel
}

function scheduleDraw() {
  if (drawFrame === null) {
    drawFrame = requestAnimationFrame(() => {
      drawFrame = null
      draw(true)
    })
  }
}

function finishPan() {
  if (drawFrame !== null || (canvasView && (canvasView.x !== viewportState.x || canvasView.y !== viewportState.y))) draw()
}

function diagramBounds(vertices) {
  return {
    left: Math.min(...vertices.map((v) => v.x - v.width / 2)),
    right: Math.max(...vertices.map((v) => v.x + v.width / 2)),
    top: Math.min(...vertices.map((v) => v.y - v.height / 2)),
    bottom: Math.max(...vertices.map((v) => v.y + v.height / 2))
  }
}

function fit() {
  if (!placements.length) return
  const bounds = diagramBounds(placements)
  const zoom = Math.max(.15, Math.min(1.16, (viewport.clientWidth - 62) / (bounds.right - bounds.left), (viewport.clientHeight - 62) / (bounds.bottom - bounds.top)))
  Object.assign(viewportState, {
    zoom,
    x: viewport.clientWidth / 2 - zoom * (bounds.left + bounds.right) / 2,
    y: viewport.clientHeight / 2 - zoom * (bounds.top + bounds.bottom) / 2
  })
  draw()
}

function select(id) {
  selection = id
  for (const item of layer.children) item.classList.toggle('selected', item.dataset.id === id)
  renderControls()
}

function focusSelectedNode() {
  const target = layer.querySelector('[data-id="' + selection + '"] .node-label') || viewport
  target.focus({ preventScroll: true })
}

function positionNode(element, v) {
  Object.assign(element.style, { left: v.x - v.width / 2 + 'px', top: v.y - v.height / 2 + 'px', width: v.width + 'px', height: v.height + 'px' })
}

function hideImagePopover() {
  if (!hoveredImageNode) return
  clearTimeout(imagePopoverTimer)
  hoveredImageNode = undefined
  imagePopover.hidden = true
  $('image-preview-empty').hidden = false
}

function scheduleHideImagePopover() {
  clearTimeout(imagePopoverTimer)
  if (panelDrag) return
  imagePopoverTimer = setTimeout(hideImagePopover, 800)
}

function showImagePopover(element, node) {
  if (dragging || nodeDrag || editor || preview.open || loading || document.querySelector('dialog[open]')) return
  clearTimeout(imagePopoverTimer)
  hoveredImageNode = { element, node }
  hoverImage.src = imageUrl(node.image)
  imagePopover.setAttribute('aria-label', t('node.viewImage') + node.text)
  $('image-preview-name').textContent = node.text
  $('image-preview-empty').hidden = true
  imagePopover.hidden = false
}

function openImagePreview(node) {
  hideImagePopover()
  select(node.id)
  resetPreviewImage()
  previewImage.src = imageUrl(node.image)
  previewImage.alt = node.text
  preview.showModal()
  if (!document.fullscreenElement && document.fullscreenEnabled) {
    previewFullscreen = document.documentElement.requestFullscreen().then(() => true, () => false)
  }
}

function renderNode(v) {
  const { node } = v
  const element = document.createElement('div')
  element.className = 'map-node' + (selection === node.id ? ' selected' : '')
  element.dataset.id = node.id
  element.dataset.kind = ['root', 'group', 'leaf'][Math.min(v.depth, 2)]
  if (v.side) element.dataset.side = v.side
  positionNode(element, v)
  for (const [key, color] of ['branch', 'tint', 'ink'].map((key, index) => [key, v.colors[index]])) element.style.setProperty('--' + key, color)
  const label = document.createElement('button')
  label.className = 'node-label'
  label.type = 'button'
  label.title = node.text
  label.textContent = node.text
  label.addEventListener('focus', () => select(node.id))
  label.addEventListener('click', () => {
    select(node.id)
    label.focus({ preventScroll: true })
  })
  label.addEventListener('dblclick', () => startEditor(node.id))
  element.append(label)
  if (node.image) {
    const thumbnail = document.createElement('button')
    thumbnail.type = 'button'
    thumbnail.className = 'node-image'
    thumbnail.setAttribute('aria-label', t('node.viewImage') + node.text)
    thumbnail.addEventListener('click', () => openImagePreview(node))
    if (imagesHidden) {
      element.classList.add('image-hidden')
      thumbnail.className = 'image-marker'
      thumbnail.innerHTML = '<svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="2" y="3" width="14" height="12" rx="2"/><circle cx="6" cy="7" r="1"/><path d="M2 13l4-4 3 3 3-4 4 5"/></svg>'
      element.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'touch' && !event.buttons) showImagePopover(element, node)
      })
      element.addEventListener('pointerleave', () => {
        if (hoveredImageNode?.element === element) scheduleHideImagePopover()
      })
    } else {
      const image = document.createElement('img')
      image.src = imageUrl(node.image)
      image.alt = ''
      thumbnail.append(image)
    }
    element.append(thumbnail)
  }
  if (v.hasChildren) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'fold ' + v.side
    button.setAttribute('aria-expanded', String(!v.collapsed))
    const symbol = v.collapsed ? 'M4.5 9h9 M9 4.5v9' : 'M4.5 9h9'
    button.innerHTML = '<svg viewBox="0 0 18 18" aria-hidden="true" focusable="false">' +
      '<circle cx="9" cy="9" r="8.45" stroke-width="1.1"/><path d="' + symbol + '" stroke-width="1.1"/></svg>'
    button.setAttribute('aria-label', t(v.collapsed ? 'node.expand' : 'node.collapse') + node.text)
    button.addEventListener('click', () => {
      if (loading) return
      finishEditor()
      setFold(active, node.id, !active.folds.has(node.id))
      selection = node.id
      render()
    })
    element.append(button)
  }
  return element
}

function renderControls() {
  const node = nodeById(active, selection)
  const v = placements.find((item) => item.node.id === selection)
  const disabled = loading || !node
  const locked = disabled || !canEdit()
  viewport.classList.toggle('editable', !locked)
  const siblings = locked ? [] : reorderableSiblings(active.nodes, node)
  const index = siblings.indexOf(node)
  $('export').disabled = loading || !active
  imagePanel.hidden = !imagesHidden
  panelResize.hidden = !imagesHidden
  $('hide-images').setAttribute('aria-pressed', String(imagesHidden))
  $('hide-images').dataset.i18n = imagesHidden ? 'image.show' : 'image.hide'
  $('hide-images').textContent = t($('hide-images').dataset.i18n)
  $('node-color').disabled = locked
  $('current-color').style.backgroundColor = v?.colors[0] || ''
  $('add').disabled = locked || active.nodes.length >= 300 || v?.depth >= 12
  $('add-sibling').disabled = locked || node.id === 'root' || active.nodes.length >= 300
  $('rename').disabled = locked
  $('remove').disabled = locked || node.id === 'root'
  $('flip').disabled = locked || node.parent !== 'root'
  $('move-up').disabled = index <= 0
  $('move-down').disabled = index < 0 || index >= siblings.length - 1
  $('change-parent').disabled = locked || node.parent === null || !parentOptions(active.nodes, node.id).length
  $('undo').disabled = locked || !active.past.length
  $('redo').disabled = locked || !active.future.length
  $('upload').disabled = locked || active.uploading.has(node.id)
  $('upload-label').textContent = t(node?.image ? 'image.replace' : 'image.upload')
  $('remove-image').hidden = !node?.image
  $('remove-image').disabled = locked || active.uploading.has(node.id)
}

function render() {
  hideImagePopover()
  stopNodeDrag()
  const restoreFocus = layer.contains(document.activeElement)
  $('board-title').textContent = active ? rootOf(active).text : t('app.title')
  $('node-count').textContent = active ? active.nodes.length + ' ' + t('node.topics') : ''
  placements = active ? layout(active.nodes, { folds: active.folds, hideImages: imagesHidden }) : []
  layer.replaceChildren(...placements.map(renderNode))
  if (restoreFocus) focusSelectedNode()
  draw()
  renderControls()
  renderList()
  renderStatus()
}

function changeNode(id, fields, nextSelection) {
  finishEditor()
  if (active) edit(active, active.nodes.map((node) => node.id === id ? { ...node, ...fields } : node), nextSelection)
}

function reorderableSiblings(nodes, node) {
  return nodes.filter((item) => item.parent === node.parent && item.side === node.side)
}

function moveSibling(direction) {
  finishEditor()
  if ($(direction < 0 ? 'move-up' : 'move-down').disabled) return
  const node = nodeById(active, selection)
  const siblings = reorderableSiblings(active.nodes, node)
  const neighbor = siblings[siblings.indexOf(node) + direction]
  const children = childrenByParent(active.nodes)
  const order = children.get(node.parent)
  const index = order.indexOf(node)
  const neighborIndex = order.indexOf(neighbor)
  order[index] = neighbor
  order[neighborIndex] = node

  const nodes = []
  function visit(item) {
    nodes.push(item)
    for (const child of children.get(item.id)) visit(child)
  }
  visit(rootOf(active))
  edit(active, nodes)
}

function renderParentOptions() {
  const { board, id } = parentTarget
  const select = $('parent-select')
  const selected = select.value
  const options = filterParentOptions(parentOptions(board.nodes, id), $('parent-search').value)
  select.replaceChildren(...options.map(({ id, label }) => new Option(label, id)))
  select.value = selected
  $('parent-results').textContent = options.length ? t('parent.results', { count: options.length }) : t('parent.noResults')
  $('parent-submit').disabled = !select.value
  $('parent-error').hidden = true
}

function showParentDialog() {
  finishEditor()
  if ($('change-parent').disabled) return
  const node = nodeById(active, selection)
  parentTarget = { board: active, id: node.id }
  $('parent-node-name').textContent = node.text
  $('parent-search').value = ''
  $('parent-select').replaceChildren()
  renderParentOptions()
  $('parent-dialog').showModal()
  $('parent-search').focus()
}

function moveNodeToParent(board, id, parent) {
  const nodes = board === active && !loading && canEdit() && !board.deleted && reparentNode(board.nodes, id, parent)
  if (!nodes) return false
  for (let node = nodeById(board, parent); node; node = nodeById(board, node.parent)) setFold(board, node.id, false)
  if ($('parent-dialog').open) $('parent-dialog').close()
  edit(board, nodes, id)
  const v = placements.find((item) => item.node.id === id)
  const { x, y, zoom } = viewportState
  if (v && ((v.x - v.width / 2) * zoom + x < 20 || (v.x + v.width / 2) * zoom + x > viewport.clientWidth - 20 ||
      (v.y - v.height / 2) * zoom + y < 20 || (v.y + v.height / 2) * zoom + y > viewport.clientHeight - 20)) {
    viewportState.x = viewport.clientWidth / 2 - v.x * zoom
    viewportState.y = viewport.clientHeight / 2 - v.y * zoom
    draw()
  }
  focusSelectedNode()
  return true
}

function changeParent(event) {
  event.preventDefault()
  const { board, id } = parentTarget
  if (!moveNodeToParent(board, id, $('parent-select').value)) {
    $('parent-error').textContent = t('parent.invalid')
    $('parent-error').hidden = false
  }
}

function addNode(sibling) {
  finishEditor()
  const node = nodeById(active, selection)
  const button = $(sibling ? 'add-sibling' : 'add')
  if (button.disabled) return
  const parent = sibling ? node.parent : node.id
  const child = { id: randomId(), parent, text: t('node.new') }
  if (parent === 'root') {
    const branches = active.nodes.filter((item) => item.parent === 'root')
    const left = branches.filter((item) => item.side === 'left').length
    child.side = sibling ? node.side : left < branches.length - left ? 'left' : 'right'
  }
  setFold(active, parent, false)
  const nodes = [...active.nodes]
  const index = sibling ? nodes.findIndex((item) => item.id === node.id) + 1 : nodes.length
  nodes.splice(index, 0, child)
  edit(active, nodes, child.id)
  const v = placements.find((item) => item.node.id === child.id)
  const { x, y, zoom } = viewportState
  if (v.x * zoom + x < 55 || v.x * zoom + x > viewport.clientWidth - 55 || v.y * zoom + y < 30 || v.y * zoom + y > viewport.clientHeight - 30) fit()
  startEditor(child.id)
}

function positionEditor(input) {
  const { x, zoom } = viewportState
  const node = input.parentElement
  const inset = 8
  const availableWidth = Math.max(0, viewport.clientWidth - 2 * inset)
  const width = Math.min(availableWidth, Math.max(320, node.offsetWidth * zoom - 2 * inset))
  const nodeLeft = node.offsetLeft * zoom + x
  const left = inset + Math.max(0, Math.min(nodeLeft, availableWidth - width))
  input.style.width = width + 'px'
  input.style.left = (left - nodeLeft) / zoom + 'px'
  hideImagePopover()
  input.style.transform = 'scale(' + 1 / zoom + ')'
}

function startEditor(id = selection) {
  if (!canEdit() || loading || editor?.id === id) return
  finishEditor()
  const board = active
  const original = nodeById(board, id)
  if (!original) return
  select(id)
  const label = layer.querySelector('[data-id="' + id + '"] .node-label')
  if (!label) return
  const input = document.createElement('input')
  input.className = 'node-editor'
  input.setAttribute('aria-label', t('node.name'))
  input.value = original.text
  input.maxLength = 120
  editor = { board, id, input, before: board.nodes }
  label.replaceWith(input)
  positionEditor(input)
  function applyText(text) {
    const current = nodeById(board, id)
    if (!text || !current || current.text === text) return
    replaceNodes(board, board.nodes.map((item) => item.id === id ? { ...item, text } : item))
    if (id === 'root' && board === active) $('board-title').textContent = text
  }
  input.addEventListener('input', (event) => { if (!event.isComposing) applyText(input.value.trim()) })
  input.addEventListener('compositionend', () => applyText(input.value.trim()))
  input.addEventListener('change', () => applyText(input.value.trim()))
  input.addEventListener('blur', () => finishEditor(false))
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !$('add').disabled) {
      event.preventDefault()
      if (!event.repeat) {
        applyText(input.value.trim())
        addNode(false)
      }
      return
    }
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault()
      if (event.repeat) return
      if (event.key === 'Escape') applyText(original.text)
      else applyText(input.value.trim())
      finishEditor()
    }
  })
  input.focus({ preventScroll: true })
  input.select()
}

function finishEditor(redraw = true) {
  if (!editor) return
  const { board, before, id, input } = editor
  editor = undefined
  if (!board.redrawPending && fingerprint(before) !== fingerprint(board.nodes)) remember(board, before)
  if (redraw || board.redrawPending) {
    board.redrawPending = false
    render()
    flushRemote(board)
    return
  }
  placements = layout(board.nodes, { folds: board.folds, hideImages: imagesHidden })
  const vertices = new Map(placements.map((v) => [v.node.id, v]))
  const vertex = vertices.get(id)
  const replacement = renderNode(vertex)
  input.parentElement.replaceWith(replacement)
  for (const element of layer.children) positionNode(element, vertices.get(element.dataset.id))
  draw()
  renderControls()
  flushRemote(board)
}

function deleteNode() {
  finishEditor()
  const node = nodeById(active, selection)
  if ($('remove').disabled) return
  const removed = new Set([node.id])
  const remaining = active.nodes.filter((item) => {
    if (removed.has(item.parent)) removed.add(item.id)
    return !removed.has(item.id)
  })
  edit(active, remaining, node.parent)
}

function history(back) {
  finishEditor()
  if (!active) return
  const from = back ? active.past : active.future
  const to = back ? active.future : active.past
  if (!from.length) return
  to.push(active.nodes)
  replaceNodes(active, from.pop())
  if (!nodeById(active, selection)) selection = 'root'
  render()
  if (!placements.some((v) => v.node.id === selection)) select('root')
}

function zoomAt(multiplier, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2, nextX = x, nextY = y) {
  hideImagePopover()
  const old = viewportState.zoom
  const zoom = Math.max(.15, Math.min(2.8, old * multiplier))
  viewportState.x = nextX - (x - viewportState.x) * zoom / old
  viewportState.y = nextY - (y - viewportState.y) * zoom / old
  viewportState.zoom = zoom
  scheduleDraw()
}

function showSidebar(visible) {
  $('sidebar').hidden = !visible
  $('toggle-boards').setAttribute('aria-expanded', String(visible))
}

function markdownOutline(nodes) {
  const children = childrenByParent(nodes)
  const escape = (text) => text.replace(/[\r\n\t]+/g, ' ').replace(/[\\*_~#\[\]<>|!\x60]/g, '\\$&')
  const lines = ['# ' + escape(nodes[0].text), '']
  function writeChildren(parent, depth) {
    for (const node of children.get(parent)) {
      lines.push('  '.repeat(depth) + '- ' + escape(node.text))
      writeChildren(node.id, depth + 1)
    }
  }
  writeChildren('root', 0)
  return new Blob([lines.join('\n') + '\n'], { type: 'text/markdown;charset=utf-8' })
}

function xmlText(text) {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

async function imageDataUrl(name) {
  const response = await fetch(imageUrl(name))
  if (!response.ok) throw new Error(t('image.fetchFailed'))
  const blob = await response.blob()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error(t('image.readFailed')))
    reader.readAsDataURL(blob)
  })
}

async function diagramSvg(nodes) {
  const vertices = layout(nodes, { expanded: true })
  const { left, top, right, bottom } = diagramBounds(vertices)
  const margin = 28
  const width = Math.ceil(right - left) + margin * 2
  const height = Math.ceil(bottom - top) + margin * 2
  const images = new Map()
  for (const { image } of nodes) {
    if (image && !images.has(image)) images.set(image, await imageDataUrl(image))
  }
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + width + '" height="' + height + '">',
    '<title>' + xmlText(nodes[0].text) + '</title><rect width="100%" height="100%" fill="#fcfbf7"/>',
    '<g transform="translate(' + (margin - left) + ' ' + (margin - top) + ')">'
  ]
  drawConnectors(vertices, (d, color, weight) => {
    parts.push('<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + weight + '" stroke-linecap="round"/>')
  })
  parts.push('<g font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif">')
  for (const v of vertices) {
    const level = Math.min(v.depth, 2)
    const x = v.x - v.width / 2
    const y = v.y - v.height / 2
    const labelHeight = v.height - (v.node.image ? 72 : 0)
    if (level < 2) {
      parts.push('<rect x="' + x + '" y="' + y + '" width="' + v.width + '" height="' + v.height + '" rx="' + (level ? 8 : 13) + '" fill="' + v.colors[1] + '"/>')
    }
    const textX = level < 2 ? v.x : v.side === 'left' ? x + v.width - 10 : x + 10
    const anchor = level < 2 ? 'middle' : v.side === 'left' ? 'end' : 'start'
    parts.push('<text x="' + textX + '" y="' + (y + labelHeight / 2) + '" dominant-baseline="central" text-anchor="' + anchor + '" fill="' + v.colors[2] + '" font-size="' + [24, 16, 13][level] + '" font-weight="' + [750, 650, 400][level] + '">' + xmlText(v.node.text) + '</text>')
    if (v.node.image) {
      parts.push('<image x="' + (x + 6) + '" y="' + (y + labelHeight) + '" width="' + (v.width - 12) + '" height="67" xlink:href="' + images.get(v.node.image) + '"/>')
    }
  }
  parts.push('</g></g></svg>')
  return { blob: new Blob(parts, { type: 'image/svg+xml;charset=utf-8' }), width, height }
}

async function rasterize({ blob, width, height }) {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(20_000_000 / (width * height)))
    const output = document.createElement('canvas')
    output.width = Math.ceil(width * scale)
    output.height = Math.ceil(height * scale)
    output.getContext('2d').drawImage(image, 0, 0, output.width, output.height)
    return output
  } finally {
    URL.revokeObjectURL(url)
  }
}

function encodeCanvas(output, type) {
  return new Promise((resolve, reject) => {
    output.toBlob((result) => result ? resolve(result) : reject(new Error(t('image.generateFailed'))), type, .94)
  })
}

async function diagramPdf(output) {
  const image = await encodeCanvas(output, 'image/jpeg')
  const landscape = output.width > output.height
  const pageWidth = landscape ? 842 : 595
  const pageHeight = landscape ? 595 : 842
  const scale = Math.min((pageWidth - 48) / output.width, (pageHeight - 48) / output.height)
  const width = (output.width * scale).toFixed(2)
  const height = (output.height * scale).toFixed(2)
  const x = ((pageWidth - Number(width)) / 2).toFixed(2)
  const y = ((pageHeight - Number(height)) / 2).toFixed(2)
  const contents = 'q\n' + width + ' 0 0 ' + height + ' ' + x + ' ' + y + ' cm\n/Diagram Do\nQ\n'
  const objects = [
    ['<< /Type /Catalog /Pages 2 0 R >>'],
    ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    ['<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageWidth + ' ' + pageHeight + '] /Resources << /XObject << /Diagram 5 0 R >> >> /Contents 4 0 R >>'],
    ['<< /Length ' + contents.length + ' >>\nstream\n', contents, 'endstream'],
    ['<< /Type /XObject /Subtype /Image /Width ' + output.width + ' /Height ' + output.height + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + image.size + ' >>\nstream\n', image, '\nendstream']
  ]
  // Cross-reference offsets count bytes. All strings here are ASCII.
  const parts = ['%PDF-1.4\n', new Uint8Array([37, 226, 227, 207, 211, 10])]
  let offset = parts[0].length + parts[1].length
  const entries = ['0000000000 65535 f \n']
  objects.forEach((object, index) => {
    entries.push(String(offset).padStart(10, '0') + ' 00000 n \n')
    const block = [index + 1 + ' 0 obj\n', ...object, '\nendobj\n']
    parts.push(...block)
    offset += block.reduce((length, part) => length + (typeof part === 'string' ? part.length : part.size), 0)
  })
  parts.push('xref\n0 ' + entries.length + '\n', entries.join(''), 'trailer\n<< /Size ' + entries.length + ' /Root 1 0 R >>\nstartxref\n' + offset + '\n%%EOF\n')
  return new Blob(parts, { type: 'application/pdf' })
}

async function exportBoard(nodes, format) {
  if (format === 'md') return markdownOutline(nodes)
  const diagram = await diagramSvg(nodes)
  if (format === 'svg') return diagram.blob
  const output = await rasterize(diagram)
  return format === 'pdf' ? diagramPdf(output) : encodeCanvas(output, 'image/png')
}

function downloadBoard(blob, title, format) {
  const safeTitle = title.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || t('export.defaultName')
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  link.href = url
  link.download = safeTitle + '.' + format
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

$('export').onclick = () => {
  finishEditor()
  $('export-status').hidden = true
  $('export-dialog').showModal()
}
$('export-formats').onclick = async (event) => {
  const button = event.target.closest('button[data-format]')
  if (!button || button.disabled || !active) return
  const { format } = button.dataset
  const nodes = active.nodes
  const status = $('export-status')
  const buttons = [...$('export-formats').querySelectorAll('button')]
  buttons.forEach((item) => { item.disabled = true })
  status.hidden = false
  status.dataset.error = 'false'
  status.textContent = t('export.generating')
  try {
    downloadBoard(await exportBoard(nodes, format), nodes[0].text, format)
    status.textContent = t('export.generated')
  } catch (error) {
    status.dataset.error = 'true'
    status.textContent = error.message.endsWith('。') || error.message.endsWith('.') ? error.message : t('export.failed')
  } finally {
    buttons.forEach((item) => { item.disabled = false })
  }
}

$('toggle-boards').onclick = () => showSidebar($('sidebar').hidden)
$('add').onclick = () => addNode(false)
$('add-sibling').onclick = () => addNode(true)
$('rename').onclick = () => startEditor()
$('remove').onclick = deleteNode
$('undo').onclick = () => history(true)
$('redo').onclick = () => history(false)
$('move-up').onclick = () => moveSibling(-1)
$('move-down').onclick = () => moveSibling(1)
$('change-parent').onclick = showParentDialog
$('parent-search').oninput = (event) => { if (!event.isComposing) renderParentOptions() }
$('parent-search').addEventListener('compositionend', renderParentOptions)
$('parent-search').onkeydown = (event) => {
  if (event.isComposing) return
  if (event.key === 'Enter' || event.key === 'ArrowDown') {
    event.preventDefault()
    const select = $('parent-select')
    if (!select.options.length) return
    select.focus()
    if (!select.value) select.selectedIndex = 0
    $('parent-submit').disabled = false
  }
}
$('parent-select').onchange = () => { $('parent-submit').disabled = !$('parent-select').value }
$('parent-form').onsubmit = changeParent
$('flip').onclick = () => {
  const node = nodeById(active, selection)
  changeNode(node.id, { side: node.side === 'left' ? 'right' : 'left' })
  fit()
}
$('retry').onclick = () => active ? save(active) : user ? initialize() : start()
$('fit').onclick = fit
$('hide-images').onclick = () => {
  finishEditor()
  imagesHidden = !imagesHidden
  try { localStorage.setItem('mindmap-images-hidden', String(imagesHidden)) } catch { /* retain the current view in memory */ }
  render()
  fit()
}
function setPanelWidth(width) {
  panelWidth = Math.max(15, Math.min(75, Math.round(width)))
  canvasArea.style.setProperty('--image-panel-width', panelWidth + '%')
  panelResize.setAttribute('aria-valuenow', String(panelWidth))
  panelResize.setAttribute('aria-valuetext', panelWidth + '%')
}

function savePanelWidth() {
  try { localStorage.setItem('mindmap-image-panel-width', String(panelWidth)) } catch { /* retain the current view in memory */ }
}

setPanelWidth(panelWidth)
panelResize.addEventListener('pointerdown', (event) => {
  if (!event.isPrimary || event.button !== 0 || panelDrag) return
  event.preventDefault()
  clearTimeout(imagePopoverTimer)
  panelDrag = { id: event.pointerId, x: event.clientX, width: imagePanel.offsetWidth }
  panelResize.setPointerCapture(event.pointerId)
  canvasArea.classList.add('resizing-image-panel')
})
panelResize.addEventListener('pointermove', (event) => {
  if (panelDrag?.id !== event.pointerId) return
  const width = panelDrag.width + panelDrag.x - event.clientX
  setPanelWidth(width / canvasArea.clientWidth * 100)
})
function finishPanelResize(event) {
  if (panelDrag?.id !== event.pointerId) return
  panelDrag = undefined
  canvasArea.classList.remove('resizing-image-panel')
  if (panelResize.hasPointerCapture(event.pointerId)) panelResize.releasePointerCapture(event.pointerId)
  savePanelWidth()
  if (!imagePanel.matches(':hover') && !hoveredImageNode?.element.matches(':hover')) scheduleHideImagePopover()
}
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) panelResize.addEventListener(type, finishPanelResize)
panelResize.addEventListener('keydown', (event) => {
  const widths = { ArrowLeft: panelWidth + 3, ArrowRight: panelWidth - 3, Home: 15, End: 75 }
  if (!Object.hasOwn(widths, event.key)) return
  event.preventDefault()
  setPanelWidth(widths[event.key])
  savePanelWidth()
})
panelResize.addEventListener('dblclick', () => { setPanelWidth(32); savePanelWidth() })
imagePanel.addEventListener('pointerenter', () => clearTimeout(imagePopoverTimer))
$('image-panel').addEventListener('pointerleave', scheduleHideImagePopover)
imagePopover.addEventListener('click', () => {
  if (hoveredImageNode?.element.isConnected) openImagePreview(hoveredImageNode.node)
})
window.addEventListener('pointerdown', (event) => {
  if (hoveredImageNode && !imagePanel.contains(event.target) && !panelResize.contains(event.target) && !hoveredImageNode.element.contains(event.target)) hideImagePopover()
}, { capture: true })
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideImagePopover()
})
$('zoom-in').onclick = () => zoomAt(1.2)
$('zoom-out').onclick = () => zoomAt(1 / 1.2)
function showCreateDialog() {
  $('create-form').reset()
  $('create-error').hidden = true
  $('create-dialog').showModal()
  $('new-title').focus()
}
$('create').onclick = showCreateDialog
$('create-empty').onclick = showCreateDialog
$('cancel').onclick = () => $('create-dialog').close()
$('create-form').onsubmit = async (event) => {
  event.preventDefault()
  if ($('submit').disabled) return
  const title = $('new-title').value.trim()
  $('submit').disabled = true
  $('cancel').disabled = true
  try {
    const filter = $('group-filter').value
    const groupId = filter === 'all' ? null : filter || null
    const board = await api('/api/boards', jsonRequest('POST', { title, groupId }))
    $('create-dialog').close()
    await openBoard(board.id, board)
    if (matchMedia('(max-width: 700px)').matches) showSidebar(false)
  } catch (error) {
    $('create-error').hidden = false
    $('create-error').textContent = error.message
  } finally {
    $('submit').disabled = false
    $('cancel').disabled = false
  }
}
$('create-dialog').addEventListener('cancel', (event) => { if ($('submit').disabled) event.preventDefault() })

$('group-filter').onchange = renderList
$('board-search').oninput = (event) => {
  if (event.isComposing) return
  renderList()
  $('boards').scrollTop = 0
}
$('new-group').onclick = () => {
  $('group-form').reset()
  $('group-error').hidden = true
  $('group-dialog').showModal()
  $('group-name').focus()
}

for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => $(button.dataset.close).close()
}

function submitDialog(formId, errorId, operation) {
  const form = $(formId)
  form.onsubmit = async (event) => {
    event.preventDefault()
    const buttons = [...form.querySelectorAll('button')]
    if (buttons.some((button) => button.disabled)) return
    $(errorId).hidden = true
    buttons.forEach((button) => { button.disabled = true })
    try {
      await operation()
      form.parentElement.close()
    } catch (error) {
      $(errorId).textContent = error.message === 'Failed to fetch' ? t('common.connectFailed') : error.message
      $(errorId).hidden = false
    } finally {
      buttons.forEach((button) => { button.disabled = false })
    }
  }
  form.parentElement.addEventListener('cancel', (event) => {
    if (form.querySelector('button:disabled')) event.preventDefault()
  })
}

submitDialog('group-form', 'group-error', async () => {
  const group = await api('/api/groups', jsonRequest('POST', { name: $('group-name').value.trim() }))
  groups.push(group)
  setGroupOptions($('group-filter'), group.id, true)
  renderList()
})
submitDialog('move-form', 'move-error', async () => {
  const groupId = $('move-group').value || null
  const moved = await api(boardUrl(moveTarget), jsonRequest('PATCH', { groupId }))
  const board = cache.get(moved.id)
  if (board) {
    board.groupId = moved.groupId
    setListItem(board)
  } else listing = listing.map((item) => item.id === moved.id ? moved : item)
  if ($('group-filter').value !== 'all') $('group-filter').value = moved.groupId || ''
  renderList()
})

function showTrashStatus(message, failed = false) {
  const status = $('trash-status')
  status.textContent = message
  status.hidden = !message
  status.dataset.error = String(failed)
}

function renderTrash() {
  $('trash-count').textContent = '（' + trashItems.length + '）'
  $('trash-count').hidden = false
  if (!$('trash-dialog').open) return
  showTrashStatus(trashItems.length ? '' : t('trash.empty'))
  $('trash-list').replaceChildren(...trashItems.map((item) => {
    const row = document.createElement('div')
    row.className = 'trash-row'
    const label = document.createElement('div')
    const title = document.createElement('strong')
    title.textContent = item.title
    const details = document.createElement('small')
    details.textContent = groupName(item.groupId) + ' · ' + dateLabel.format(new Date(item.trashedAt))
    label.append(title, details)
    const restore = document.createElement('button')
    restore.type = 'button'
    restore.textContent = t('board.restore')
    restore.setAttribute('aria-label', t('node.restoreBoard') + item.title)
    const purge = document.createElement('button')
    purge.type = 'button'
    purge.className = 'board-delete'
    purge.textContent = t('board.purge')
    purge.setAttribute('aria-label', t('node.purgeBoard') + item.title)
    purge.onclick = () => confirmRemoval(item.id, item.title, true)
    restore.onclick = async () => {
      restore.disabled = purge.disabled = true
      try {
        const restored = await api(boardUrl(item.id) + '/restore', { method: 'POST' })
        trashItems = trashItems.filter((entry) => entry.id !== restored.id)
        listing = [restored, ...listing.filter((entry) => entry.id !== restored.id)]
        if ($('group-filter').value !== 'all') $('group-filter').value = restored.groupId || ''
        renderTrash()
        renderList()
        if (!active) await openBoard(restored.id)
      } catch {
        showTrashStatus(t('trash.restoreFailed'), true)
        restore.disabled = purge.disabled = false
      }
    }
    row.append(label)
    if (canEdit()) row.append(restore, purge)
    return row
  }))
}

async function refreshTrash() {
  const request = ++trashRequest
  try {
    const items = await api('/api/boards?trash=1')
    if (request !== trashRequest) return
    trashItems = items
    renderTrash()
  } catch {
    if (request === trashRequest && $('trash-dialog').open) showTrashStatus(t('trash.loadFailed'), true)
  }
}

$('open-trash').onclick = () => {
  $('trash-list').replaceChildren()
  showTrashStatus(t('trash.opening'))
  $('trash-dialog').showModal()
  refreshTrash()
}

function confirmRemoval(id, name, purge) {
  if (loading && !purge) return
  deleteTarget = { id, name, purge }
  const action = purge ? t('board.purge') : t('board.moveToTrash')
  $('delete-heading').textContent = action
  $('delete-submit').textContent = action
  $('delete-message').textContent = purge ? t('confirm.purge', { name }) : t('confirm.trash', { name })
  $('delete-error').hidden = true
  $('delete-dialog').showModal()
}

$('delete-cancel').onclick = () => $('delete-dialog').close()
$('delete-dialog').addEventListener('cancel', (event) => { if ($('delete-submit').disabled) event.preventDefault() })
$('delete-form').onsubmit = async (event) => {
  event.preventDefault()
  const submit = $('delete-submit')
  const cancel = $('delete-cancel')
  if (submit.disabled || !deleteTarget) return
  const { id, purge } = deleteTarget
  submit.disabled = cancel.disabled = true
  $('delete-error').hidden = true
  try {
    if (purge) {
      await api(boardUrl(id) + '/purge', { method: 'DELETE' })
      trashItems = trashItems.filter((item) => item.id !== id)
      try {
        localStorage.removeItem(draftKey(id))
        localStorage.removeItem(foldsKey(id))
      } catch { /* browser storage unavailable */ }
      $('delete-dialog').close()
      renderTrash()
      return
    }
    const board = cache.get(id)
    if (board?.uploading.size) throw new Error(t('image.uploading'))
    while (board?.dirty && !board.conflict) {
      await save(board)
      if (board.error) break
    }
    if (board?.dirty) throw new Error(t('error.dirtyTrash'))
    const trashed = await api(boardUrl(id), { method: 'DELETE' })
    trashItems = [trashed, ...trashItems.filter((item) => item.id !== id)]
    renderTrash()
    refreshTrash()
    if (board) {
      board.deleted = true
      board.dirty = false
      clearTimeout(board.timer)
    }
    cache.delete(id)
    listing = listing.filter((item) => item.id !== id)
    try { localStorage.removeItem(draftKey(id)) } catch { /* optional draft */ }
    $('delete-dialog').close()
    if (active?.id === id) {
      active = undefined
      subscribe()
      notice = ''
      try { localStorage.removeItem('mindmap-active') } catch { /* optional preference */ }
      render()
      const next = sortedBoards()[0]
      if (next) {
        if ($('group-filter').value !== 'all' && $('group-filter').value !== (next.groupId || '')) $('group-filter').value = 'all'
        await openBoard(next.id)
      }
      else $('create-empty').focus()
    } else {
      renderList()
      $('boards').querySelector('[aria-current]')?.focus()
    }
  } catch (error) {
    $('delete-error').textContent = error.message.endsWith('。') || error.message.endsWith('.') ? error.message : t('error.deleteFailed')
    $('delete-error').hidden = false
  } finally {
    submit.disabled = cancel.disabled = false
  }
}
$('use-server').onclick = () => {
  const board = active
  const server = board.conflict
  clearTimeout(board.timer)
  Object.assign(board, server, { baseNodes: server.nodes, conflict: undefined, dirty: false, error: '', past: [], future: [] })
  updateDraft(board)
  setListItem(board)
  selection = 'root'
  render()
  fit()
}
$('keep-mine').onclick = () => {
  if (active.baseNodes) active.preferLocal = true
  else active.revision = active.conflict.revision
  active.conflict = undefined
  updateDraft(active)
  save(active)
}
$('upload').onclick = () => {
  uploadTarget = { board: active, id: selection }
  $('image-file').click()
}
$('image-file').onchange = async (event) => {
  const file = event.target.files[0]
  const target = uploadTarget
  event.target.value = ''
  uploadTarget = undefined
  if (file && target) await uploadImage(file, target.board, target.id)
}

document.addEventListener('paste', (event) => {
  const { target, clipboardData } = event
  if (event.defaultPrevented || !clipboardData || $('upload').disabled || document.querySelector('dialog[open]')) return
  if (target.closest('input, textarea, select') || target.isContentEditable) return
  const file = Array.from(clipboardData.files).find((item) => item.type.startsWith('image/'))
    || Array.from(clipboardData.items || []).find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
  if (!file) return
  event.preventDefault()
  uploadImage(file, active, selection)
})

async function uploadImage(file, board, id) {
  if (!canEdit() || board.deleted || !nodeById(board, id) || board.uploading.has(id)) return
  notice = ''
  board.uploading.add(id)
  renderControls()
  renderStatus()
  try {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error(t('image.select'))
    if (file.size > 5 * 1024 * 1024) throw new Error(t('image.tooLarge'))
    const bitmap = await createImageBitmap(file).catch(() => { throw new Error(t('image.unreadable')) })
    bitmap.close()
    const { image } = await api('/api/images', { method: 'POST', headers: { 'Content-Type': file.type }, body: file })
    if (editor?.board === board) finishEditor()
    if (nodeById(board, id)) edit(board, board.nodes.map((node) => node.id === id ? { ...node, image } : node))
  } catch (error) {
    if (board === active) notice = t('image.uploadFailed') + (error.message === 'Failed to fetch' ? t('image.retryUpload') : error.message)
  } finally {
    board.uploading.delete(id)
    renderControls()
    renderStatus()
  }
}
$('remove-image').onclick = () => changeNode(selection, { image: undefined })
const previewView = { scale: 1, x: 0, y: 0 }
let previousPreviewTouch

function drawPreviewImage() {
  const { clientWidth: width, clientHeight: height } = previewStage
  const { naturalWidth, naturalHeight } = previewImage
  if (!width || !height || !naturalWidth || !naturalHeight) return
  const fit = Math.min(width / naturalWidth, height / naturalHeight)
  const maxX = Math.max(0, (naturalWidth * fit * previewView.scale - width) / 2)
  const maxY = Math.max(0, (naturalHeight * fit * previewView.scale - height) / 2)
  previewView.x = Math.max(-maxX, Math.min(maxX, previewView.x))
  previewView.y = Math.max(-maxY, Math.min(maxY, previewView.y))
  previewImage.style.transform = 'translate(' + previewView.x + 'px, ' + previewView.y + 'px) scale(' + previewView.scale + ')'
}

function resetPreviewImage() {
  Object.assign(previewView, { scale: 1, x: 0, y: 0 })
  previousPreviewTouch = undefined
  previewImage.style.transform = ''
}

function previewTouch(event) {
  const [first, second] = Array.from(event.touches).filter((touch) => previewStage.contains(touch.target))
  if (!first) return
  const { left, top, width, height } = previewStage.getBoundingClientRect()
  return {
    x: (first.clientX + (second?.clientX ?? first.clientX)) / 2 - left - width / 2,
    y: (first.clientY + (second?.clientY ?? first.clientY)) / 2 - top - height / 2,
    distance: second ? Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)) : 0
  }
}

previewStage.addEventListener('touchmove', (event) => {
  if (event.cancelable) event.preventDefault()
  const touch = previewTouch(event)
  const previous = previousPreviewTouch
  previousPreviewTouch = touch
  if (!touch || !previous || !previewImage.naturalWidth) return
  const scale = touch.distance && previous.distance
    ? Math.max(1, Math.min(6, previewView.scale * touch.distance / previous.distance))
    : previewView.scale
  const ratio = scale / previewView.scale
  previewView.x = touch.x - (previous.x - previewView.x) * ratio
  previewView.y = touch.y - (previous.y - previewView.y) * ratio
  previewView.scale = scale
  drawPreviewImage()
}, { passive: false })
for (const type of ['touchstart', 'touchend', 'touchcancel']) {
  previewStage.addEventListener(type, (event) => { previousPreviewTouch = previewTouch(event) }, { passive: true })
}
new ResizeObserver(drawPreviewImage).observe(previewStage)

$('close-preview').onclick = () => preview.close()
preview.addEventListener('close', async () => {
  const fullscreen = previewFullscreen
  previewFullscreen = undefined
  if (await fullscreen && !preview.open && document.fullscreenElement === document.documentElement) {
    await document.exitFullscreen().catch(() => {})
  }
})
document.addEventListener('fullscreenchange', () => {
  if (preview.open && previewFullscreen && !document.fullscreenElement) preview.close()
})

const hexInput = $('hex-color')
const colorPicker = $('color-picker')
const swatches = colorPresets.map(([name, color]) => {
  const button = document.createElement('button')
  button.type = 'button'
  button.style.setProperty('--swatch', color)
  button.title = t('color.names')[name] + ' ' + color.toUpperCase()
  button.setAttribute('aria-label', t('color.names')[name])
  button.onclick = () => {
    hexInput.value = color.toUpperCase()
    syncColorFields()
  }
  return button
})
$('color-swatches').append(...swatches)

function syncColorFields() {
  const color = hexInput.value.trim().toLowerCase().replace(/^#?/, '#')
  const valid = /^#[a-f0-9]{6}$/.test(color)
  hexInput.setCustomValidity(valid ? '' : t('color.invalid'))
  if (valid) colorPicker.value = color
  swatches.forEach((button, i) => button.setAttribute('aria-pressed', String(colorPresets[i][1] === color)))
  return valid ? color : undefined
}

$('node-color').onclick = () => {
  finishEditor()
  const node = nodeById(active, selection)
  if (!node) return
  const vertex = placements.find((v) => v.node.id === node.id)
  $('color-node-name').textContent = node.text
  $('reset-color').disabled = !node.color
  hexInput.value = (node.color || vertex?.colors[0] || rootColors[0]).toUpperCase()
  syncColorFields()
  $('color-dialog').showModal()
}
hexInput.addEventListener('input', syncColorFields)
colorPicker.addEventListener('input', () => {
  hexInput.value = colorPicker.value.toUpperCase()
  syncColorFields()
})
$('color-form').onsubmit = (event) => {
  event.preventDefault()
  const color = syncColorFields()
  if (!color) return hexInput.reportValidity()
  if (nodeById(active, selection)?.color !== color) changeNode(selection, { color })
  $('color-dialog').close()
}
$('reset-color').onclick = () => {
  changeNode(selection, { color: undefined })
  $('color-dialog').close()
}
$('cancel-color').onclick = () => $('color-dialog').close()

function stopNodeDrag() {
  if (!nodeDrag) return
  const { pointerId, source, target, ghost } = nodeDrag
  nodeDrag = undefined
  source.classList.remove('drag-source')
  target?.classList.remove('drop-target')
  ghost?.remove()
  viewport.classList.remove('node-dragging')
  if (viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId)
}

function nodeDragAllowed(drag) {
  return drag.board === active && !loading && !editor && canEdit() && !drag.board.deleted && drag.source.isConnected
}

function nodeDropTarget(event, drag) {
  const hit = document.elementFromPoint(event.clientX, event.clientY)
  const target = hit?.closest('.map-node')
  return target?.parentElement === layer && !hit.closest('.fold') && drag.validTargets.has(target.dataset.id) ? target : undefined
}

function moveNodeDrag(event) {
  const drag = nodeDrag
  if (drag?.pointerId !== event.pointerId) return
  if (!(event.buttons & 1) || !nodeDragAllowed(drag)) return stopNodeDrag()
  if (!drag.ghost) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return
    drag.validTargets = new Set(parentOptions(drag.board.nodes, drag.source.dataset.id).map(({ id }) => id))
    if (!drag.validTargets.size) return stopNodeDrag()
    suppressDragClick = true
    hideImagePopover()
    drag.ghost = document.createElement('div')
    drag.ghost.className = 'node-drag-ghost'
    drag.ghost.textContent = nodeById(drag.board, drag.source.dataset.id).text
    drag.ghost.setAttribute('aria-hidden', 'true')
    viewport.append(drag.ghost)
    drag.source.classList.add('drag-source')
    viewport.classList.add('node-dragging')
    viewport.setPointerCapture(event.pointerId)
  }
  event.preventDefault()
  const bounds = viewport.getBoundingClientRect()
  drag.ghost.style.transform = 'translate3d(' + (event.clientX - bounds.left + 12) + 'px,' + (event.clientY - bounds.top + 12) + 'px,0)'
  const target = nodeDropTarget(event, drag)
  if (target !== drag.target) {
    drag.target?.classList.remove('drop-target')
    drag.target = target
    target?.classList.add('drop-target')
  }
  drag.ghost.classList.toggle('valid', Boolean(target))
}

function dropNode(event) {
  const drag = nodeDrag
  if (drag?.pointerId !== event.pointerId) return
  const target = drag.ghost && nodeDragAllowed(drag) && nodeDropTarget(event, drag)
  stopNodeDrag()
  if (target) moveNodeToParent(drag.board, drag.source.dataset.id, target.dataset.id)
}

window.addEventListener('pointerdown', (event) => {
  if (!nodeDrag || nodeDrag.pointerId === event.pointerId || event.pointerType === 'touch') {
    stopNodeDrag()
    suppressDragClick = false
  }
}, { capture: true })
for (const type of ['click', 'dblclick']) {
  viewport.addEventListener(type, (event) => {
    if (suppressDragClick && event.detail) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }, { capture: true })
}
window.addEventListener('pointermove', moveNodeDrag, { capture: true })
window.addEventListener('pointerup', dropNode, { capture: true })
window.addEventListener('pointercancel', (event) => {
  if (nodeDrag?.pointerId === event.pointerId) stopNodeDrag()
}, { capture: true })
viewport.addEventListener('lostpointercapture', (event) => {
  if (event.target === viewport && nodeDrag?.pointerId === event.pointerId) stopNodeDrag()
})
window.addEventListener('keydown', (event) => {
  if (!nodeDrag) return
  if (event.key === 'Escape' || nodeDrag.ghost) {
    if (event.key === 'Escape') stopNodeDrag()
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}, { capture: true })

viewport.addEventListener('keydown', (event) => {
  if (!canEdit() || event.target instanceof HTMLInputElement || !active || loading || event.isComposing) return
  const onNode = event.target === viewport || event.target.matches('.node-label')
  if (onNode && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    if (event.key === 'Tab' && !$('add').disabled) {
      event.preventDefault()
      if (!event.repeat) addNode(false)
      return
    }
    if (event.key === 'Enter' && !$('add-sibling').disabled) {
      event.preventDefault()
      if (!event.repeat) addNode(true)
      return
    }
  }
  let action
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') action = () => history(!event.shiftKey)
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') action = () => history(false)
  if (event.key === 'F2') action = () => startEditor()
  if (event.key === 'Delete') action = deleteNode
  if (action) {
    event.preventDefault()
    action()
  }
})
viewport.addEventListener('wheel', (event) => {
  stopNodeDrag()
  event.preventDefault()
  const bounds = viewport.getBoundingClientRect()
  zoomAt(event.deltaY > 0 ? 1 / 1.12 : 1.12, event.clientX - bounds.left, event.clientY - bounds.top)
}, { passive: false })
function stopCanvasDrag() {
  if (!dragging) return
  const { id } = dragging
  dragging = undefined
  viewport.classList.remove('dragging')
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id)
  finishPan()
}

viewport.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'touch' || event.button !== 0 || nodeDrag) return
  const label = event.target.closest('.node-label')
  const source = label?.parentElement
  if (!dragging && event.isPrimary && source?.parentElement === layer && source.dataset.id !== 'root' &&
      active && !loading && !editor && canEdit() && !active.deleted) {
    nodeDrag = { pointerId: event.pointerId, board: active, source, x: event.clientX, y: event.clientY }
    return
  }
  if (event.target !== viewport) return
  if (dragging && dragging.id !== event.pointerId) return
  viewport.focus({ preventScroll: true })
  event.preventDefault()
  dragging = { id: event.pointerId, x: event.clientX, y: event.clientY }
  viewport.setPointerCapture(event.pointerId)
  viewport.classList.add('dragging')
})
// Window listeners keep panning even if the viewport loses pointer capture.
window.addEventListener('pointermove', (event) => {
  if (dragging?.id !== event.pointerId) return
  if (!(event.buttons & 1)) return stopCanvasDrag()
  viewportState.x += event.clientX - dragging.x
  viewportState.y += event.clientY - dragging.y
  dragging.x = event.clientX
  dragging.y = event.clientY
  scheduleDraw()
}, { capture: true })
for (const type of ['pointerup', 'pointercancel']) {
  window.addEventListener(type, (event) => {
    if (dragging?.id === event.pointerId) stopCanvasDrag()
  }, { capture: true })
}
window.addEventListener('blur', () => {
  hideImagePopover()
  stopNodeDrag()
  stopCanvasDrag()
  previousCanvasTouch = undefined
  finishPan()
})
let previousCanvasTouch

function canvasTouch(event) {
  const [first, second] = Array.from(event.touches).filter((touch) =>
    viewport.contains(touch.target) && !touch.target.closest('input'))
  if (!first) return
  const { left, top } = viewport.getBoundingClientRect()
  return {
    x: (first.clientX + (second?.clientX ?? first.clientX)) / 2 - left,
    y: (first.clientY + (second?.clientY ?? first.clientY)) / 2 - top,
    distance: second ? Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)) : 0,
    canPan: first.target === viewport
  }
}

for (const type of ['touchstart', 'touchend', 'touchcancel']) {
  viewport.addEventListener(type, (event) => {
    const touch = canvasTouch(event)
    if (touch && (touch.distance || previousCanvasTouch?.distance || previousCanvasTouch?.canPan)) touch.canPan = true
    previousCanvasTouch = touch
    if (!touch) finishPan()
  }, { passive: true })
}
viewport.addEventListener('touchmove', (event) => {
  const touch = canvasTouch(event)
  const previous = previousCanvasTouch
  if (touch && previous?.canPan) touch.canPan = true
  previousCanvasTouch = touch
  if (!touch || !previous) return
  if (touch.distance && previous.distance) {
    if (event.cancelable) event.preventDefault()
    zoomAt(touch.distance / previous.distance, previous.x, previous.y, touch.x, touch.y)
  } else if (!touch.distance && !previous.distance && touch.canPan) {
    if (event.cancelable) event.preventDefault()
    viewportState.x += touch.x - previous.x
    viewportState.y += touch.y - previous.y
    scheduleDraw()
  }
}, { passive: false })

window.addEventListener('beforeunload', (event) => {
  if ([...cache.values()].some((board) => board.uploading.size || (board.dirty && !board.draftAvailable))) {
    event.preventDefault()
    event.returnValue = true
  }
})
// Fullscreen transitions also resize the viewport; keep the current pan and zoom.
new ResizeObserver(() => draw()).observe(viewport)
showSidebar(!matchMedia('(max-width: 700px)').matches)
renderControls()
start()
