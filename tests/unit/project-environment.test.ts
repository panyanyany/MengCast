import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readProjectEnvironment } from '../../src/build/project-environment'

it('实例配置保留字面量和引号值，显式进程变量覆盖文件；文件缺失时使用进程值', () => {
  const directory = mkdtempSync(join(tmpdir(), 'project-env-'))
  try {
    const file = join(directory, '.env')
    writeFileSync(file, 'SITE_URL=https://file.example\nSESSION_SECRET="literal$secret#value"\nAPP_ENV=development\n')
    expect(readProjectEnvironment({ SITE_URL: 'https://process.example' }, file)).toEqual({
      SITE_URL: 'https://process.example', SESSION_SECRET: 'literal$secret#value', APP_ENV: 'development',
    })
    expect(readProjectEnvironment({ APP_ENV: 'production' }, join(directory, 'missing'))).toEqual({ APP_ENV: 'production' })
    expect(() => readProjectEnvironment({}, directory)).toThrow()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
