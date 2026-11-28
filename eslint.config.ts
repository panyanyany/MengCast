import type { ESLint } from 'eslint'
import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// 只检查维护的源码；框架生成文件、依赖和测试工件不参与 lint。
export default defineConfig(
  globalIgnores(['node_modules/', 'dist/', '.wrangler/', '.tmp/', '.local/', '.tanstack/', 'public/**/vendor/**', 'src/routeTree.gen.ts', 'worker-configuration.d.ts']),
  {
    files: ['**/*.{js,mjs,ts,mts,tsx}'],
    extends: [js.configs.recommended],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: { 'no-empty': ['error', { allowEmptyCatch: true }] },
  },
  {
    files: ['**/*.{ts,mts,tsx}'],
    extends: [tseslint.configs.recommended],
    // 插件携带嵌套预设，旧声明与 ESLint 10 的配置类型不一致。
    plugins: { 'react-hooks': reactHooks as unknown as ESLint.Plugin },
    rules: {
      // 未声明变量、未使用声明由严格模式的 tsc 检查，避免重复诊断。
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      // 保留现有服务商与测试替身的 any；check 继续执行独立的严格类型检查。
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // 脚手架精确匹配配置缩进，连续空格属于匹配内容。
    files: ['scripts/new-site.ts'],
    rules: { 'no-regex-spaces': 'off' },
  },
  {
    // 这些初始值会在分支或重试中赋值；保留现有控制流程。
    files: ['scripts/webhook-proxy.ts', 'src/server/redeem.ts'],
    rules: { 'no-useless-assignment': 'off' },
  },
  {
    // 重定向校验必须拒绝控制字符，不能移除对应正则。
    files: ['src/lib/redirect.ts'],
    rules: { 'no-control-regex': 'off' },
  },
  {
    // 原始网络异常可能包含带 token 的 URL，故意不保留 cause。
    files: ['src/server/chat-notify.ts'],
    rules: { 'preserve-caught-error': 'off' },
  },
  {
    // Playwright 必须保留第一个 fixture 解构参数，才能读取 testInfo。
    files: ['tests/e2e/**/*.ts'],
    rules: { 'no-empty-pattern': ['error', { allowObjectPatternsAsParameters: true }] },
  },
  {
    // 保留现有 hooks 抑制说明；当前 lint 未启用 hooks 的行为检查。
    files: ['src/routes/{-$locale}/checkout/success.tsx'],
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
)
