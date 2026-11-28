import { createCloudflareFrontend, type FrontendEnvironment } from './runtime/cloudflare-frontend'

const applications = new WeakMap<FrontendEnvironment, ReturnType<typeof createCloudflareFrontend>>()

/** 同一绑定复用已校验manifest；初始化失败移除缓存，后续请求仍可重新初始化。 */
export default {
  async fetch(request: Request, env: FrontendEnvironment) {
    let application = applications.get(env)
    if (!application) {
      application = createCloudflareFrontend(env)
      applications.set(env, application)
      application.catch(() => applications.delete(env))
    }
    return (await application)(request)
  },
}
