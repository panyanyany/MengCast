import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { redactWorkerSecrets, workerEnvironment } from './src/build/worker-environment'
import { readProjectEnvironment } from './src/build/project-environment'
import { staticArtifactsPlugin } from './src/build/static-artifacts'
import { resolveBuildRole, type BuildRole } from './src/build/build-roles'
import { staticPublicStartOptions } from './src/build/static-pages'
import { readWranglerConfig, publicWranglerValues } from './src/build/wrangler-configuration'
import { site } from './src/config/site'
import { validateGoogleAnalytics } from './src/lib/consent'
import { resolvePublicBuildConfiguration, resolveStaticSiteConfiguration } from './src/build/public-configuration'
import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import tailwindcss from '@tailwindcss/vite'
import viteReact from '@vitejs/plugin-react'
import { createLogger, defineConfig, type ConfigEnv, type Plugin } from 'vite'

/** 后端构建保留显式产物配置，不能让插件重定向覆盖默认静态部署入口。 */
export function preserveStaticDeploymentDefault(): Plugin {
  let root = process.cwd()
  return {
    name: 'preserve-static-deployment-default',
    apply: 'build',
    enforce: 'post',
    configResolved(config) { root = config.root },
    closeBundle() { rmSync(join(root, '.wrangler/deploy/config.json'), { force: true }) },
  }
}

// 支付商 sandbox e2e（playwright.sandbox.config.ts）用这两个变量切换支付商和回跳地址，不用改 .env。只对 dev server 生效，不会进构建产物
const sandboxProvider = process.env.SANDBOX_PAYMENT_PROVIDER
const sandboxSiteUrl = process.env.SANDBOX_SITE_URL

// 站点上线后 wrangler.backend.jsonc 的 vars 是生产值；dev server（本地开发、e2e、CI）一律换成这组开发值，
// 否则会按 production 拦掉开发登录和 mock，e2e 的管理员也登不上。要在本地试真实服务商，写进 .env 覆盖。只影响 dev server，不进构建产物
const LOCAL_DEV_VARS = {
  APP_ENV: 'development',
  DEPLOY_TARGET: 'workers',
  API_URL: '',
  R2_ENDPOINT: '',
  R2_BUCKET_NAME: '',
  SITE_URL: 'http://localhost:3000',
  PAYMENT_PROVIDER: 'mock',
  VIDEO_PROVIDER: 'mock',
  MODERATION_PROVIDER: 'mock',
  OUTPUT_MODERATION: 'mock',
  // 支付商一律打 test 环境：.env 放的是 test 凭据，sandbox e2e 也只能用测试卡，不能对着正式环境下单
  WAFFO_ENVIRONMENT: 'test',
  DODO_ENVIRONMENT: 'test',
  STRIPE_ENVIRONMENT: 'test',
  ADMIN_EMAILS: 'admin@example.com',
  // 本地 send_email binding 只模拟发送；站点上线前 EMAIL_FROM 可能留空，e2e 的邮件用例仍要有发件地址
  EMAIL_FROM: 'noreply@example.com',
  GOOGLE_CLIENT_ID: '',
  TURNSTILE_SITE_KEY: '',
}

// 显式工厂让静态前端与后端共享公开配置注入，不用增加运行时环境开关。
export function createProjectViteConfig(role: BuildRole) {
  return ({ command, mode, isPreview }: ConfigEnv) => {
    validateGoogleAnalytics(site.analytics)
    const staticSite = role === 'static-site'
    // 纯静态入口不读取实例环境、后端绑定或密钥；只有公开 SITE_URL 可覆盖站点地址。
    const environment = staticSite ? {} : readProjectEnvironment()
    const file = mode === 'staging' ? 'wrangler.staging.jsonc' : 'wrangler.backend.jsonc'
    const wranglerConfiguration = staticSite ? undefined : readWranglerConfig(file)
    const publicValues = wranglerConfiguration ? publicWranglerValues(wranglerConfiguration) : undefined
    const legacyDevelopment = command === 'serve' && role === 'legacy'
    const sandboxOverrides = sandboxProvider && sandboxSiteUrl
      ? { PAYMENT_PROVIDER: sandboxProvider, SITE_URL: sandboxSiteUrl } : {}
    let siteUrl = environment.SITE_URL ?? publicValues?.SITE_URL
    if (legacyDevelopment) siteUrl = sandboxOverrides.SITE_URL ?? environment.SITE_URL ?? LOCAL_DEV_VARS.SITE_URL
    // 只将三个明确公开的构建覆盖投影给纯合同；不传播完整process.env。
    const fullConfiguration = staticSite ? undefined : resolvePublicBuildConfiguration({
      SITE_URL: siteUrl!,
      API_URL: (environment.API_URL ?? publicValues!.API_URL)?.trim() || undefined,
      DEPLOY_TARGET: environment.DEPLOY_TARGET ?? publicValues!.DEPLOY_TARGET,
    })
    const publicConfiguration = fullConfiguration ?? resolveStaticSiteConfiguration(process.env.SITE_URL ?? `https://${site.domain}`)
    const buildRole = resolveBuildRole(role, fullConfiguration ?? publicConfiguration)
    // serve 使用一次解析后的值；禁止 Wrangler 再按 dotenv-expand 重新解释密钥。
    const development = command === 'serve' && buildRole.cloudflare
      ? workerEnvironment(wranglerConfiguration!.vars, environment) : undefined
    if (development) process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false'
    const logger = createLogger()
    // Vite 的 bindings 快捷键会展示 vars；内存中的密钥必须在输出前脱敏。
    if (development) for (const method of ['info', 'warn', 'warnOnce', 'error'] as const) {
      const original = logger[method].bind(logger)
      logger[method] = (message, options) => original(redactWorkerSecrets(message, development.secretValues, development.secretNames), options)
    }
    return {
      envDir: false as const,
      customLogger: development ? logger : undefined,
      preview: buildRole.preview,
      build: buildRole.build,
      environments: buildRole.environments,
      define: { __APPLICATION_MODE__: JSON.stringify(staticSite ? 'static' : 'full'), __PUBLIC_CONFIGURATION__: JSON.stringify(publicConfiguration), __BACKEND_ONLY__: JSON.stringify(role === 'workers-backend') },
      resolve: { tsconfigPaths: true },
      // .tmp 下有 Playwright HTML report，不忽略的话写报告会触发页面整页刷新，干扰正在跑的 e2e
      server: { watch: { ignored: ['**/.tmp/**'] } },
      plugins: [
        // vite build --mode staging 改用 workers.dev 预发配置；产物里的 dist/server/wrangler.json 随之切换，wrangler deploy 直接读取它
        ...(buildRole.cloudflare ? [cloudflare({
          viteEnvironment: { name: 'ssr' },
          configPath: file,
          config: worker => {
            if (command === 'serve') {
              return { vars: { ...worker.vars, ...LOCAL_DEV_VARS, ...development?.values, ...sandboxOverrides } }
            }
            if (role === 'workers-backend' && fullConfiguration) {
              // 编译公开地址必须与实际Worker变量相同；不投影其它构建环境变量。
              return {
                vars: { ...worker.vars, DEPLOY_TARGET: 'workers', SITE_URL: publicConfiguration.siteUrl, API_URL: fullConfiguration.apiUrl },
                assets: { ...worker.assets, run_worker_first: true },
              }
            }
            return {}
          },
        })] : []),
        ...(buildRole.cloudflare ? [preserveStaticDeploymentDefault()] : []),
        tailwindcss(),
        tanstackStart(buildRole.prerender ? { ...staticPublicStartOptions(staticSite ? 'static' : 'full'),
          // 预渲染内部preview也用serve，必须沿构建入口，不能加载未编译的开发文件。
          ...(role === 'app-frontend' && command === 'serve' && !isPreview ? { server: { entry: 'build/development-server' } } : {}),
        } : role === 'dynamic-share' ? { server: { entry: 'build/dynamic-share-server' } } : undefined),
        viteReact(),
        ...(role === 'app-frontend' || staticSite ? [staticArtifactsPlugin(fullConfiguration ? { mode: 'full', ...fullConfiguration } : { mode: 'static', siteUrl: publicConfiguration.siteUrl })] : []),
      ],
    }
  }
}

export default defineConfig(createProjectViteConfig('legacy'))
