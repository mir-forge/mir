#!/usr/bin/env node
/**
 * 跨平台开发 / 构建启动器（取代 package.json 里 4 条 POSIX-only 的 npm script）。
 *
 * 原来的写法在 Windows 的 cmd / PowerShell 下直接失败：
 *   - `env -u ELECTRON_RUN_AS_NODE electron-vite dev` —— `env` 是 POSIX 命令；
 *   - `MIR_DEV=1 vite build …` —— `KEY=VALUE cmd` 是 POSIX 前缀赋值语法；
 *   - `nohup env -u … > /dev/null 2>&1 &` —— 全靠 POSIX shell 的后台与重定向。
 *
 * 这里用 Node 复刻同样的语义，并用 `process.execPath` 直接跑依赖包里的 JS 入口，
 * 不依赖 `node_modules/.bin` 的 .cmd shim（Windows 上 shim 走 cmd.exe，多一层转义坑）。
 *
 * 用法：
 *   node scripts/run-dev.mjs dev             # = env -u ELECTRON_RUN_AS_NODE electron-vite dev
 *   node scripts/run-dev.mjs preview         # = env -u ELECTRON_RUN_AS_NODE electron-vite preview
 *   node scripts/run-dev.mjs dev-quiet       # = nohup env -u … electron-vite dev > /dev/null 2>&1 &
 *   node scripts/run-dev.mjs build-plugins   # = MIR_DEV=1 vite build --config plugins-src/com.mir.agent-manager/vite.config.ts
 *   node scripts/run-dev.mjs <mode> --dry-run # 只打印将要执行的命令与环境变量，不真的启动
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

/** 解析依赖包 package.json 里声明的 bin 入口（JS 文件绝对路径）。 */
function resolveBin(pkgName) {
  const pkgJsonPath = require.resolve(`${pkgName}/package.json`)
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin || {})[0]
  if (!bin) throw new Error(`${pkgName} 没有声明 bin 入口`)
  return path.join(path.dirname(pkgJsonPath), bin)
}

/** 复刻 `env -u ELECTRON_RUN_AS_NODE`：Electron 打包后的环境里可能带着它，会让 electron 变成纯 Node。 */
function envWithoutElectronRunAsNode(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

const MODES = {
  dev: () => ({ bin: 'electron-vite', args: ['dev'], env: envWithoutElectronRunAsNode(), background: false }),
  preview: () => ({ bin: 'electron-vite', args: ['preview'], env: envWithoutElectronRunAsNode(), background: false }),
  'dev-quiet': () => ({ bin: 'electron-vite', args: ['dev'], env: envWithoutElectronRunAsNode(), background: true }),
  'build-plugins': () => ({
    bin: 'vite',
    args: ['build', '--config', 'plugins-src/com.mir.agent-manager/vite.config.ts'],
    env: { ...process.env, MIR_DEV: '1' },
    background: false
  })
}

const mode = process.argv[2]
const dryRun = process.argv.includes('--dry-run')
const build = MODES[mode]
if (!build) {
  console.error(`usage: node scripts/run-dev.mjs <${Object.keys(MODES).join('|')}> [--dry-run]`)
  process.exit(1)
}

const { bin, args, env, background } = build()
const binPath = resolveBin(bin)

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        mode,
        command: `${process.execPath} ${binPath} ${args.join(' ')}`,
        cwd: ROOT,
        background,
        ELECTRON_RUN_AS_NODE: env.ELECTRON_RUN_AS_NODE ?? null,
        MIR_DEV: env.MIR_DEV ?? null
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (background) {
  // 对应 `nohup … > /dev/null 2>&1 &`：完全脱离父进程，立即返回。
  const child = spawn(process.execPath, [binPath, ...args], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
    detached: true,
    windowsHide: true
  })
  child.unref()
  console.log(`[run-dev] started ${bin} ${args.join(' ')} in background (pid ${child.pid})`)
  process.exit(0)
}

const child = spawn(process.execPath, [binPath, ...args], {
  cwd: ROOT,
  env,
  stdio: 'inherit'
})
child.on('error', (e) => {
  console.error(`[run-dev] failed to start ${bin}: ${e.message}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig)
  })
}
