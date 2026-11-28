import type { AnchorHTMLAttributes, MouseEvent } from 'react'
import type { ClientConfig } from './api'
import { currentAttributionSignal } from './attribution'
import { publicApiHref } from './public-configuration'

type LoginConfig = Pick<ClientConfig, 'googleClientId'> | null

// 保留可复制的 GET 登录地址；普通点击另用表单传递网站归因。
export function signInHref(config: LoginConfig, redirect: string, signInPath: string) {
  if (config?.googleClientId) return publicApiHref(`/api/auth/google/start?redirect=${encodeURIComponent(redirect)}`)
  return `${signInPath}?redirect=${encodeURIComponent(redirect)}`
}

// 顶层表单导航可携带归因，不扩大 Cookie 域，也不把营销字段放入 URL。
export function beginSignIn(config: LoginConfig, redirect: string, signInPath: string) {
  const href = signInHref(config, redirect, signInPath)
  if (!config?.googleClientId) {
    location.assign(href)
    return
  }
  const form = document.createElement('form')
  form.method = 'post'
  form.action = href
  form.hidden = true
  const attribution = document.createElement('input')
  attribution.type = 'hidden'
  attribution.name = 'attribution'
  attribution.value = currentAttributionSignal()
  form.appendChild(attribution)
  document.body.appendChild(form)
  form.submit()
}

type SignInLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  config: LoginConfig
  redirect: string
  signInPath: string
}

// 修饰键和新窗口保留原生链接行为，普通点击使用短期归因上下文。
export function SignInLink({ config, redirect, signInPath, onClick, ...props }: SignInLinkProps) {
  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event)
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || props.target && props.target !== '_self' || !config?.googleClientId) return
    event.preventDefault()
    beginSignIn(config, redirect, signInPath)
  }
  return <a {...props} href={signInHref(config, redirect, signInPath)} onClick={navigate} />
}
