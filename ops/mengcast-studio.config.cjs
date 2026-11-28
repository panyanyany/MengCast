const { resolve } = require('node:path')

// PM2 只运行构建后的工作台，凭据由 Node 在启动时加载。
module.exports = {
  apps: [{
    name: 'mengcast-studio',
    cwd: resolve(__dirname, '..'),
    script: 'dist/workbench/bin/studio.mjs',
    node_args: ['--env-file-if-exists=.env'],
    args: ['4178'],
    env: { NODE_ENV: 'production' },
    time: true,
  }],
}
