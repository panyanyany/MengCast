import type { ApplicationMode } from '../config/pages'

// 由 Vite 按命令注入；声明本身不读取环境变量，也不会将实例配置打入客户端。
declare const __APPLICATION_MODE__: ApplicationMode | undefined

/** 非 Vite 工具和现有单元测试未注入时保留完整模式，不作运行时后端探测。 */
export function applicationMode(): ApplicationMode {
  return typeof __APPLICATION_MODE__ !== 'undefined' && __APPLICATION_MODE__ === 'static' ? 'static' : 'full'
}

/** 功能区在装配前查询能力，纯静态模式不得通过请求失败判断后端是否存在。 */
export function hasBackend(): boolean {
  return applicationMode() === 'full'
}
