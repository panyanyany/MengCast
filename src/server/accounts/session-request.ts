import { parse } from 'hono/utils/cookie'
import { nowIso, sha256Hex } from '../util'
import type { SessionStore } from './session-store'
import type { UserRow } from '../domain/rows'

/** HTTP读取只接普通cookie策略及原生会话能力，不识别平台绑定。 */
export interface SessionRequestDependencies {
  sessions: SessionStore
  cookieName: string
  now?: string
}

/** 精确读取指定策略cookie，不回退名称；存储故障原样上抛，不能转成匿名。 */
export async function readSessionUser(request: Request, deps: SessionRequestDependencies): Promise<UserRow | null> {
  const token = parse(request.headers.get('cookie') ?? '', deps.cookieName)[deps.cookieName]
  if (!token) return null
  return deps.sessions.load(await sha256Hex(token), deps.now ?? nowIso())
}
