/**
 * 跨平台的 esbuild 可执行文件路径（selftest 共用）。
 *
 * 为什么需要：几十个 selftest 直接 `execFileSync(join(root, 'node_modules/.bin/esbuild'), …)`。
 * POSIX 上那是 npm 生成的 sh 包装脚本，能直接 exec；**Windows 上 npm 生成的是
 * `esbuild.cmd` + 一个无扩展名的 sh 脚本**，CreateProcess 起不了它（ENOEXEC / EINVAL），
 * 整批 selftest 在 windows-latest 上会直接红。
 *
 * esbuild 的 npm 包按平台分发真实二进制（见 esbuild/install.js）：
 *   - win32：`node_modules/@esbuild/win32-<arch>/esbuild.exe`
 *   - 其他 ：`node_modules/@esbuild/<platform>-<arch>/bin/esbuild`
 * 直接返回这个真实可执行文件，调用方「把路径喂给 execFileSync」的写法两个平台通用。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function resolveEsbuildBin(root) {
  const platformPkg = `@esbuild/${process.platform}-${process.arch}`
  const platformBin =
    process.platform === 'win32'
      ? join(root, 'node_modules', platformPkg, 'esbuild.exe')
      : join(root, 'node_modules', platformPkg, 'bin', 'esbuild')
  if (existsSync(platformBin)) return platformBin
  // 兜底：平台包缺失（非常规安装布局）时退回 npm 的 .bin 包装 —— POSIX 可用，
  // Windows 上会拿到 .cmd（Node 22 不允许无 shell 直接 exec，但至少报错位置明确）。
  return join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
}
