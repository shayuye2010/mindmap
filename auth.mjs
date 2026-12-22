import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

const lifetime = 12 * 60 * 60
const cookieName = 'mindmap_session'
const hashPassword = promisify(scrypt)

export async function createAuth(file, secure) {
  const users = new Map()
  if (file) {
    const records = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(records) || !records.length) throw new Error('账号文件必须包含至少一个账号')
    for (const { username, password, role } of records) {
      if (typeof username !== 'string' || !username || username !== username.trim() || username.length > 80 || users.has(username) ||
          typeof password !== 'string' || password.length < 6 || password.length > 200 || !['editor', 'viewer'].includes(role)) {
        throw new Error('账号文件中的用户名、密码或角色无效')
      }
      const salt = randomBytes(16)
      users.set(username, { username, role, salt, hash: await hashPassword(password, salt, 32) })
    }
  }
  const sessions = new Map()
  const local = { username: '本机', role: 'editor' }
  const token = (request) => /(?:^|;\s*)mindmap_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1]
  const cookie = (value, duration) => cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + duration + (secure ? '; Secure' : '')

  return {
    enabled: Boolean(file),
    user(request) {
      if (!file) return local
      const session = sessions.get(token(request))
      return session?.expires > Date.now() ? session.user : undefined
    },
    async login(request, body) {
      const { username, password } = body || {}
      const user = users.get(username)
      if (!user || typeof password !== 'string' || password.length > 200) return
      if (!timingSafeEqual(await hashPassword(password, user.salt, 32), user.hash)) return
      for (const [key, session] of sessions) if (session.expires <= Date.now()) sessions.delete(key)
      sessions.delete(token(request))
      const key = randomBytes(32).toString('hex')
      sessions.set(key, { user: { username, role: user.role }, expires: Date.now() + lifetime * 1000 })
      return cookie(key, lifetime)
    },
    logout(request) {
      sessions.delete(token(request))
      return cookie('', 0)
    }
  }
}
