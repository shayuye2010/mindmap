import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function writeJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(value), 'utf8')
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

export function boardSummary({ id, nodes, updatedAt, groupId, trashedAt }) {
  return { id, title: nodes[0].text, updatedAt, count: nodes.length, groupId: groupId ?? null, trashedAt }
}

async function migrate(data, workspace, seedBoards) {
  let legacy
  try {
    legacy = await readJson(join(data, 'boards.json'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    legacy = { boards: seedBoards(), groups: [] }
  }
  const boards = Array.isArray(legacy) ? legacy : legacy.boards
  const groups = Array.isArray(legacy) ? [] : legacy.groups
  if (!Array.isArray(boards) || !Array.isArray(groups)) throw new Error('旧版画板数据格式无效')
  const summaries = new Map()
  for (const board of boards) {
    if (!uuid.test(board?.id) || summaries.has(board.id)) throw new Error('旧版画板 ID 无效或重复')
    summaries.set(board.id, boardSummary(board))
  }

  // Publish the new directory only after every file has been written.
  const staging = await mkdtemp(join(data, '.workspace-'))
  const boardDir = join(staging, 'boards')
  const files = [join(staging, 'menu.json')]
  try {
    await mkdir(boardDir)
    await writeJson(files[0], { groups, boards: [...summaries.values()] })
    for (const board of boards) {
      const file = join(boardDir, board.id + '.json')
      files.push(file)
      await writeJson(file, board)
    }
    await rename(staging, workspace)
  } catch (error) {
    for (const file of files) await rm(file, { force: true }).catch(() => {})
    await rmdir(boardDir).catch(() => {})
    await rmdir(staging).catch(() => {})
    // Leave the original data untouched so the next start can retry the migration.
    throw error
  }
}

export async function openStorage(data, seedBoards) {
  const workspace = join(data, 'workspace')
  const boardDir = join(workspace, 'boards')
  const menuFile = join(workspace, 'menu.json')
  const pendingFile = join(workspace, '.menu-pending')
  if (!(await exists(workspace))) await migrate(data, workspace, seedBoards)

  let menu
  try {
    menu = await readJson(menuFile)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    menu = { groups: await readJson(join(workspace, 'groups.json')) }
  }
  let groups = menu.groups
  let pending = await exists(pendingFile)
  const index = new Map((menu.boards || []).map((summary) => [summary.id, summary]))
  const fileFor = (id) => {
    if (!uuid.test(id)) throw new Error('画板 ID 无效')
    return join(boardDir, id + '.json')
  }
  const writeMenu = (nextGroups) => writeJson(menuFile, { groups: nextGroups, boards: [...index.values()] })
  async function flushMenu() {
    if (!pending) return
    await writeMenu(groups)
    await rm(pendingFile, { force: true })
    pending = false
  }
  async function markPending() {
    if (pending) return
    await writeFile(pendingFile, '')
    pending = true
  }

  // The marker lets startup rebuild the menu if a board write was interrupted.
  if (pending || !menu.boards) {
    index.clear()
    for (const file of await readdir(boardDir)) {
      if (!file.endsWith('.json') || !uuid.test(file.slice(0, -5))) continue
      const board = await readJson(join(boardDir, file))
      if (file !== board.id + '.json') throw new Error('画板文件名与 ID 不一致：' + file)
      index.set(board.id, boardSummary(board))
    }
    await markPending()
    await flushMenu()
  }

  return {
    get groups() { return groups },
    flushMenu,
    list(trash) {
      return [...index.values()].filter((item) => Boolean(item.trashedAt) === trash)
    },
    async readBoard(id) {
      if (!uuid.test(id)) return undefined
      try {
        return await readJson(fileFor(id))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return undefined
      }
    },
    async saveBoard(board) {
      const summary = boardSummary(board)
      await markPending()
      await writeJson(fileFor(board.id), board)
      index.set(board.id, summary)
      return board
    },
    async purgeBoard(id) {
      await markPending()
      await rm(fileFor(id), { force: true })
      index.delete(id)
    },
    async saveGroups(next) {
      await writeMenu(next)
      groups = next
    }
  }
}
