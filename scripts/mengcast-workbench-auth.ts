import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie } from 'hono/cookie'
import type { Hono } from 'hono'
import { draftPagePath } from './mengcast-drafts.ts'

type Language = 'zh' | 'en'
type AuthOptions = {
  address: string
  origin?: string
  username?: string
  passwordHash?: string
  renderLogin: (language: Language, failed: boolean, next?: string) => string
  now?: () => number
}

const sessionCookie = 'mengcast_studio_session'
const sessionDuration = 8 * 60 * 60 * 1000
const attemptWindow = 60_000
const maxAttempts = 8
const maxLoginClients = 256
const maxConcurrentChecks = 3
const maxSessions = 24

/** 从精确 HTTPS 来源和回环地址建立允许的 Host，避免采信转发标头。 */
function workbenchHosts(address: string, configuredOrigin?: string) {
  const loopback = new URL(`http://${address}`)
  const localAlias = `localhost:${loopback.port}`
  const hosts = new Map([[address, loopback], [localAlias, new URL(`http://${localAlias}`)]])
  if (!configuredOrigin) return hosts
  const publicAddress = URL.parse(configuredOrigin)
  if (!publicAddress || publicAddress.protocol !== 'https:' || publicAddress.origin !== configuredOrigin) {
    throw new Error('工作台的公网地址必须是完整的 HTTPS 来源。')
  }
  if (hosts.has(publicAddress.host)) throw new Error('工作台的公网地址不能覆盖回环地址。')
  hosts.set(publicAddress.host, publicAddress)
  return hosts
}

/** 守住整个工作台及媒体入口，认证信息不进入节目或资源接口。 */
export function mountWorkbenchAuth(app: Hono, options: AuthOptions) {
  const hosts = workbenchHosts(options.address, options.origin)
  const password = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/iu.exec(options.passwordHash ?? '')
  const salt = password && Buffer.from(password[1], 'hex')
  const expected = password && Buffer.from(password[2], 'hex')
  const username = options.username?.trim() || 'admin'
  const now = options.now ?? Date.now
  const sessions = new Map<string, { until: number; origin: string }>()
  const loginWindows = new Map<string, { attempts: number; until: number }>()
  let pruneAt = 0
  let checks = 0

  /** 公网反代须覆盖 X-Real-IP，回环请求始终共用自身的限速窗口。 */
  function loginClient(origin: URL, forwardedAddress: string, time: number) {
    if (time >= pruneAt) {
      for (const [client, window] of loginWindows) {
        if (window.until <= time) loginWindows.delete(client)
      }
      pruneAt = time + attemptWindow
    }
    if (origin.protocol !== 'https:') return 'loopback'
    if (!isIP(forwardedAddress)) return 'unattributed'
    if (loginWindows.has(forwardedAddress) || loginWindows.size < maxLoginClients) return forwardedAddress
    return 'overflow'
  }

  /** 在派生散列前限制每个客户端的尝试次数和工作台的校验并发。 */
  async function checkPassword(input: unknown, salt: Buffer) {
    if (typeof input !== 'string' || input.length < 1 || input.length > 512) return
    checks++
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        scrypt(input, salt, 32, (error, derived) => {
          if (error) reject(error)
          else resolve(derived)
        })
      })
    } finally {
      checks--
    }
  }

  /** 让登录失败和退出仍保留用户当前的界面语言。 */
  function language(value: unknown): Language {
    return value === 'en' ? 'en' : 'zh'
  }

  /** 回跳只接受本站的节目草稿路径，不接受其他 URL 或查询参数。 */
  function nextDraft(value: unknown) {
    return typeof value === 'string' && draftPagePath.test(value) ? value : undefined
  }

  /** 会话仅能在创建它的来源使用，并受服务端过期时间限制。 */
  function getSession(token: string | undefined, origin: string) {
    if (!token) return undefined
    const session = sessions.get(token)
    if (!session) return undefined
    if (session.until <= now()) {
      sessions.delete(token)
      return undefined
    }
    return session.origin === origin ? token : undefined
  }

  app.use('*', async (c, next) => {
    const origin = hosts.get(c.req.header('host') ?? '')?.origin
    if (!origin) return c.text('工作台不接受此主机。', 403)
    const method = c.req.method
    if (method !== 'GET' && method !== 'HEAD' && c.req.header('origin') !== origin) {
      return c.text('请求来源无效。', 403)
    }
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Cache-Control', 'no-store')

    const path = c.req.path
    // 退出表单已受上方严格同源 Origin 校验保护；会话过期或进程重启后仍应直接清 Cookie 跳回登录页。
    if (path === '/login' || path === '/health.json' || (path === '/logout' && method === 'POST')) return next()
    if (getSession(getCookie(c, sessionCookie), origin)) return next()
    const destination = nextDraft(path)
    if ((path === '/' || destination) && (method === 'GET' || method === 'HEAD')) {
      const query = new URLSearchParams()
      if (c.req.query('lang') === 'en') query.set('lang', 'en')
      if (destination) query.set('next', destination)
      return c.redirect(query.size ? '/login?' + query : '/login', 303)
    }
    return c.json({ code: 'authentication-required', error: '请先登录工作台。' }, 401)
  })

  app.get('/health.json', c => c.json({ ok: true }))
  app.get('/login', c => c.html(options.renderLogin(language(c.req.query('lang')), false, nextDraft(c.req.query('next')))))
  app.post('/login', bodyLimit({ maxSize: 2048 }), async c => {
    const form = await c.req.parseBody().catch(() => null)
    const locale = language(form?.lang ?? c.req.query('lang'))
    const next = nextDraft(form?.next)
    if (!salt || !expected) return c.html(options.renderLogin(locale, true, next), 503)

    const time = now()
    const origin = hosts.get(c.req.header('host') ?? '')!
    const client = loginClient(origin, c.req.header('x-real-ip') ?? '', time)
    let window = loginWindows.get(client)
    if (!window || time >= window.until) {
      window = { attempts: 0, until: time + attemptWindow }
      loginWindows.set(client, window)
    }
    if (window.attempts >= maxAttempts) {
      c.header('Retry-After', String(Math.ceil((window.until - time) / 1000)))
      return c.html(options.renderLogin(locale, true, next), 429)
    }
    if (checks >= maxConcurrentChecks) {
      c.header('Retry-After', '1')
      return c.html(options.renderLogin(locale, true, next), 429)
    }
    window.attempts++
    const derived = await checkPassword(form?.password, salt)
    if (!derived || !timingSafeEqual(derived, expected) || form?.username !== username) {
      return c.html(options.renderLogin(locale, true, next), 401)
    }
    if (loginWindows.get(client) === window) loginWindows.delete(client)

    const previous = getSession(getCookie(c, sessionCookie), origin.origin)
    if (previous) sessions.delete(previous)
    for (const [token, session] of sessions) {
      if (session.until <= time) sessions.delete(token)
    }
    if (sessions.size >= maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest) sessions.delete(oldest)
    }
    const token = randomBytes(32).toString('hex')
    sessions.set(token, { until: time + sessionDuration, origin: origin.origin })
    setCookie(c, sessionCookie, token, {
      path: '/', httpOnly: true, sameSite: 'Strict', secure: origin.protocol === 'https:', maxAge: sessionDuration / 1000,
    })
    return c.redirect(`${next ?? '/'}?lang=${locale}`, 303)
  })

  app.post('/logout', bodyLimit({ maxSize: 2048 }), async c => {
    const token = getCookie(c, sessionCookie)
    const form = await c.req.parseBody().catch(() => null)
    if (token) sessions.delete(token)
    setCookie(c, sessionCookie, '', {
      path: '/', httpOnly: true, sameSite: 'Strict', secure: c.req.header('origin')?.startsWith('https:') ?? false, maxAge: 0,
    })
    return c.redirect(`/login?lang=${language(form?.lang ?? c.req.query('lang'))}`, 303)
  })
}
