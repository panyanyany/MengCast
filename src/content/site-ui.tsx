import type { ComponentType } from 'react'

/** 站点 UI 仅供页面装配读取；构建工具和后端继续只读取纯文案。 */
export const siteUi: { Home?: ComponentType; Nav?: ComponentType; Footer?: ComponentType } = {}
