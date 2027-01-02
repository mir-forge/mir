#!/usr/bin/env node
/**
 * 内置终端 shell 选择 / 环境构造 / 内置 git（MinGit + 接枝 bash）路径解析的纯逻辑自测。
 *
 * 为什么需要它：`src/main/pty.ts` 的 Windows 分支（内置 Git Bash → PowerShell → cmd、
 * ConPTY 参数、env 里的 MSYSTEM / PATH / 不设 LC_*）在 macOS 上永远跑不到 ——
 * 而 macOS 是主要开发机。所以把这段逻辑抽成无 electron 依赖的纯函数
 * （`src/main/ptyShell.ts` + `src/shared/shellPaths.ts`），这里用 esbuild 编译后
 * 注入 `platform: 'win32'` 直接断言，不需要 Electron 也不需要 Windows 机器。
 *
 * 跑法：node scripts/pty-shell-selftest.mjs
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
let checks = 0
function ok(msg) {
  checks += 1
  console.log(`PASS  ${msg}`)
}
function bad(msg) {
  checks += 1
  failures += 1
  console.error(`FAIL  ${msg}`)
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) ok(msg)
  else bad(`${msg}\n        期望 ${b}\n        实际 ${a}`)
}

// --- 用 esbuild 把真实源码编译成 cjs（与 pty-spawn-selftest 同一套路） -----------------
const esbuildBin = resolveEsbuildBin(repoRoot)
if (!fs.existsSync(esbuildBin)) {
  console.error(`找不到 esbuild（${esbuildBin}），无法编译 TS 模块`)
  process.exit(1)
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-pty-shell-'))
const outFile = path.join(tmpDir, 'ptyShell.cjs')
try {
  execFileSync(
    esbuildBin,
    [
      path.join(repoRoot, 'src/main/ptyShell.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )
} catch (e) {
  console.error(`ptyShell.ts 编译失败: ${(e.stderr || e.message || '').toString().trim()}`)
  process.exit(1)
}
const shellPathsOut = path.join(tmpDir, 'shellPaths.cjs')
execFileSync(
  esbuildBin,
  [
    path.join(repoRoot, 'src/shared/shellPaths.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${shellPathsOut}`
  ],
  { cwd: repoRoot, stdio: 'pipe' }
)
const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)
const ptyShell = require(outFile)
const shellPaths = require(shellPathsOut)

const existsNo = () => false
const existsYes = () => true

console.log('— 1. POSIX 行为不变（回归保护） —')
eq(
  ptyShell.resolvePtyShell({ platform: 'darwin', envShell: undefined, fileExists: existsNo }),
  { shell: '/bin/zsh', args: ['-l'], kind: 'posix' },
  'POSIX 默认：$SHELL 缺省 → /bin/zsh -l'
)
eq(
  ptyShell.resolvePtyShell({ platform: 'darwin', envShell: '/bin/bash', fileExists: existsNo }),
  { shell: '/bin/bash', args: ['-l'], kind: 'posix' },
  'POSIX 默认：$SHELL=/bin/bash → /bin/bash -l'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'darwin',
    envShell: '/bin/zsh',
    userShell: '/opt/homebrew/bin/fish',
    fileExists: existsYes
  }),
  { shell: '/opt/homebrew/bin/fish', args: ['-l'], kind: 'user' },
  'POSIX 自定义 shell 优先，参数仍是 -l'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'darwin',
    envShell: '/bin/zsh',
    userShell: '/nope/missing',
    fileExists: existsNo
  }),
  { shell: '/bin/zsh', args: ['-l'], kind: 'posix' },
  'POSIX 自定义 shell 不存在 → 回退默认'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'linux',
    envShell: '/bin/bash',
    bundledShell: { path: '/app/resources/mingit/bin/bash.exe', kind: 'bash' },
    fileExists: existsYes
  }),
  { shell: '/bin/bash', args: ['-l'], kind: 'posix' },
  'POSIX 完全忽略 bundledShell（Windows 专用分支）'
)

console.log('— 2. Windows：内置 Git Bash 优先 —')
const bundledBash = { path: 'C:\\MIR\\resources\\mingit\\bin\\bash.exe', kind: 'bash' }
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'win32 默认用内置 Git Bash，参数 --login -i（不是 POSIX 的 -l）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  {
    shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoLogo'],
    kind: 'user'
  },
  'win32 用户自定义 shell 优先于内置 bash，powershell 不带 -l 参数'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'C:\\nope\\missing.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    fileExists: (p) => p === bundledBash.path
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'win32 自定义 shell 不存在 → 回退内置 bash'
)

console.log('— 2b. Windows：裸命令名（powershell.exe / cmd / pwsh）按 PATH + PATHEXT 解析（P2-1） —')
// 设置页 Windows 预设写的是裸命令名；以前用 fs.existsSync('powershell.exe') 判断 → 恒 false
// → 选了 PowerShell 预设也被静默回退成内置 Git Bash。现在按 PATH + PATHEXT 解析成绝对路径。
const winPathEnv = {
  // 真实 Windows 的 PATH 里既有 System32 也有 WindowsPowerShell\v1.0（powershell.exe 就在后者）
  Path: 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;"C:\\Program Files\\PowerShell\\7";C:\\Tools',
  PATHEXT: '.COM;.EXE;.BAT;.CMD'
}
// 模拟文件系统：只认这几个文件（大小写不敏感，像 Windows 一样）
const winFiles = new Set(
  [
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Tools\\mytool.bat',
    bundledBash.path
  ].map((p) => p.toLowerCase())
)
const winExists = (p) => winFiles.has(String(p).toLowerCase())

eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'powershell.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: winPathEnv,
    fileExists: winExists
  }),
  { shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo'], kind: 'user' },
  'P2-1：userShell=powershell.exe（裸名）→ 解析成绝对路径并真正生效（不再静默回退内置 bash）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'cmd.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: winPathEnv,
    fileExists: winExists
  }),
  { shell: 'C:\\Windows\\System32\\cmd.exe', args: [], kind: 'user' },
  'P2-1：userShell=cmd.exe（裸名）→ 解析成绝对路径，参数为空（不带 -l）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'pwsh',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: winPathEnv,
    fileExists: winExists
  }),
  { shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'], kind: 'user' },
  'P2-1：不带扩展名的裸名 pwsh → 按 PATHEXT 补 .exe（PATH 里带引号的目录也能解析）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'mytool.bat',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: winPathEnv,
    fileExists: winExists
  }),
  { shell: 'C:\\Tools\\mytool.bat', args: [], kind: 'user' },
  'P2-1：带扩展名的裸名 mytool.bat → 直接在 PATH 目录里命中'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'not-installed.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: winPathEnv,
    fileExists: winExists
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'P2-1：裸名在 PATH 里找不到 → 回退内置 bash（明确回退，不是假装生效）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'powershell.exe',
    bundledShell: bundledBash,
    systemRoot: 'C:\\Windows',
    env: { Path: '' },
    fileExists: winExists
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'P2-1：PATH 为空时裸名解析不到 → 回退内置 bash'
)
eq(
  ptyShell.resolveWindowsExecutable('powershell.exe', { env: winPathEnv, fileExists: winExists }),
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'resolveWindowsExecutable：PATH + PATHEXT 解析（Path 键大小写不敏感）'
)
eq(
  ptyShell.resolveWindowsExecutable('C:\\Windows\\System32\\cmd.exe', { env: winPathEnv, fileExists: winExists }),
  'C:\\Windows\\System32\\cmd.exe',
  'resolveWindowsExecutable：路径型输入只做存在性判断（不查 PATH）'
)
eq(
  ptyShell.resolveWindowsExecutable('C:\\nope\\x.exe', { env: winPathEnv, fileExists: winExists }),
  null,
  'resolveWindowsExecutable：路径型输入不存在 → null'
)
eq(
  ptyShell.resolveWindowsExecutable('cmd.exe', { env: { PATH: 'C:\\Windows\\System32' }, fileExists: winExists }),
  'C:\\Windows\\System32\\cmd.exe',
  'resolveWindowsExecutable：没有 PATHEXT 时用默认扩展名表（.EXE/.CMD/.BAT/.COM）'
)
eq(
  ptyShell.resolveWindowsExecutable('   ', { env: winPathEnv, fileExists: winExists }),
  null,
  'resolveWindowsExecutable：空白输入 → null'
)
// POSIX 侧一字不变：裸名不做 PATH 解析，仍按 exists(userShell) 判断
eq(
  ptyShell.resolvePtyShell({
    platform: 'darwin',
    envShell: '/bin/zsh',
    userShell: 'powershell.exe',
    env: winPathEnv,
    fileExists: existsYes
  }),
  { shell: 'powershell.exe', args: ['-l'], kind: 'user' },
  'POSIX：userShell 仍按 exists() 判断、参数仍是 -l（不做 Windows 的 PATH 解析）'
)

console.log('— 3. Windows：缺内置包时的回退链 —')
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: null,
    systemRoot: 'C:\\Windows',
    fileExists: (p) => /WindowsPowerShell/i.test(p)
  }),
  {
    // 源码用 path.win32.join 拼（任何平台都得到反斜杠路径）
    shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoLogo'],
    kind: 'powershell'
  },
  'win32 无内置 bash → 系统 PowerShell（-NoLogo）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: null,
    systemRoot: 'C:\\Windows',
    fileExists: existsNo
  }),
  { shell: 'cmd.exe', args: [], kind: 'cmd' },
  'win32 无内置 bash 且找不到 PowerShell → cmd.exe（无参数）'
)
eq(
  ptyShell.resolvePtyShell({ platform: 'win32', bundledShell: null, systemRoot: undefined, fileExists: existsNo }),
  { shell: 'powershell.exe', args: ['-NoLogo'], kind: 'powershell' },
  'win32 拿不到 SystemRoot 时乐观回退 powershell.exe（不直接掉到 cmd）'
)

console.log('— 4. buildPtyEnv：POSIX 保持 UTF-8 强制，Windows 不设 LC_* —')
const posixEnv = ptyShell.buildPtyEnv({
  platform: 'darwin',
  baseEnv: { PATH: '/usr/bin:/bin', SHELL: '/bin/zsh' },
  bundled: null
})
eq(
  [posixEnv.LC_ALL, posixEnv.LANG, posixEnv.LC_CTYPE],
  ['en_US.UTF-8', 'en_US.UTF-8', 'en_US.UTF-8'],
  'POSIX：LC_ALL / LANG / LC_CTYPE 仍是 en_US.UTF-8'
)
eq(posixEnv.PATH, '/usr/bin:/bin', 'POSIX：PATH 不被改写')

const winBase = { Path: 'C:\\Windows\\System32;C:\\Windows', SHELL: '/bin/zsh' }
const winEnv = ptyShell.buildPtyEnv({
  platform: 'win32',
  baseEnv: winBase,
  bundled: {
    root: 'C:\\MIR\\resources\\mingit',
    present: true,
    bash: 'C:\\MIR\\resources\\mingit\\bin\\bash.exe',
    sh: null,
    git: 'C:\\MIR\\resources\\mingit\\cmd\\git.exe',
    cmdDir: 'C:\\MIR\\resources\\mingit\\cmd',
    usrBin: 'C:\\MIR\\resources\\mingit\\usr\\bin',
    ucrtBin: 'C:\\MIR\\resources\\mingit\\ucrt64\\bin'
  }
})
eq(
  [winEnv.LC_ALL, winEnv.LANG, winEnv.LC_CTYPE],
  [undefined, undefined, undefined],
  'win32：不设 LC_ALL / LANG / LC_CTYPE（MSYS2 没有 en_US.UTF-8 locale）'
)
eq(winEnv.MSYSTEM, 'UCRT64', 'win32：MSYSTEM=UCRT64（这一版 Git for Windows 的 MINGW 前缀是 ucrt64）')
eq(winEnv.CHERE_INVOKING, '1', 'win32：CHERE_INVOKING=1（别 cd 到 $HOME，保留用户目录）')
eq(winEnv.TERM, 'xterm-256color', 'win32：TERM 补齐（ConPTY 下 node-pty 不会自动设）')
eq(
  winEnv.Path,
  'C:\\MIR\\resources\\mingit\\cmd;C:\\MIR\\resources\\mingit\\usr\\bin;C:\\Windows\\System32;C:\\Windows',
  'win32：内置 cmd + usr/bin 前置到原有 Path（大小写不敏感地复用同一个键）'
)
eq(
  Object.keys(winEnv).filter((k) => k.toLowerCase() === 'path'),
  ['Path'],
  'win32：不产生 Path + PATH 两个键'
)

const winEnvNoBundled = ptyShell.buildPtyEnv({
  platform: 'win32',
  baseEnv: { PATH: 'C:\\Windows\\System32' },
  bundled: null
})
eq(
  [winEnvNoBundled.MSYSTEM, winEnvNoBundled.CHERE_INVOKING, winEnvNoBundled.PATH],
  [undefined, undefined, 'C:\\Windows\\System32'],
  'win32 无内置包：不注入 MSYSTEM / CHERE_INVOKING / 不改 PATH'
)

const winEnvUserMsystem = ptyShell.buildPtyEnv({
  platform: 'win32',
  baseEnv: { PATH: 'C:\\Windows', MSYSTEM: 'MINGW64', CHERE_INVOKING: '0' },
  bundled: {
    root: 'C:\\MIR\\resources\\mingit',
    present: true,
    bash: 'C:\\MIR\\resources\\mingit\\bin\\bash.exe',
    sh: null,
    git: null,
    cmdDir: 'C:\\MIR\\resources\\mingit\\cmd',
    usrBin: 'C:\\MIR\\resources\\mingit\\usr\\bin',
    ucrtBin: 'C:\\MIR\\resources\\mingit\\ucrt64\\bin'
  }
})
eq(
  [winEnvUserMsystem.MSYSTEM, winEnvUserMsystem.CHERE_INVOKING],
  ['MINGW64', '0'],
  'win32：用户已设的 MSYSTEM / CHERE_INVOKING 不被覆盖'
)

console.log('— 5. windowsShellArgs —')
eq(ptyShell.windowsShellArgs('C:\\MIR\\resources\\mingit\\bin\\bash.exe'), ['--login', '-i'], 'bash.exe → --login -i')
eq(ptyShell.windowsShellArgs('C:\\MIR\\resources\\mingit\\bin\\sh.exe'), ['--login', '-i'], 'sh.exe → --login -i')
eq(ptyShell.windowsShellArgs('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoLogo'], 'powershell.exe → -NoLogo')
eq(ptyShell.windowsShellArgs('pwsh.exe'), ['-NoLogo'], 'pwsh.exe → -NoLogo')
eq(ptyShell.windowsShellArgs('C:\\Windows\\System32\\cmd.exe'), [], 'cmd.exe → 无参数（-l 在 cmd 上非法）')

console.log('— 6. shellPaths：内置 git（MinGit + 接枝 bash）路径解析 —')
const fakeResources = path.join(tmpDir, 'resources')
const mingit = path.join(fakeResources, 'mingit')
fs.mkdirSync(path.join(mingit, 'bin'), { recursive: true })
fs.mkdirSync(path.join(mingit, 'cmd'), { recursive: true })
fs.mkdirSync(path.join(mingit, 'usr', 'bin'), { recursive: true })
fs.writeFileSync(path.join(mingit, 'bin', 'bash.exe'), '')
fs.writeFileSync(path.join(mingit, 'cmd', 'git.exe'), '')
fs.writeFileSync(path.join(mingit, 'usr', 'bin', 'sh.exe'), '')
const resolved = shellPaths.resolveBundledMingit(fakeResources)
eq(
  [resolved.present, resolved.bash !== null, resolved.git !== null, resolved.sh !== null],
  [true, true, true, true],
  'resolveBundledMingit：bin/bash.exe、cmd/git.exe、usr/bin/sh.exe 都解析到'
)
eq(
  resolved.ucrtBin,
  path.join(mingit, 'ucrt64', 'bin'),
  'resolveBundledMingit：ucrtBin 指向 ucrt64/bin（P3-2：不再是历史遗留的 mingw64/bin）'
)
eq(
  shellPaths.MINGIT_RELATIVE_PATHS.ucrtBin,
  path.join('ucrt64', 'bin'),
  'MINGIT_RELATIVE_PATHS 里是 ucrtBin（ucrt64/bin），没有 mingwBin 遗留'
)
eq(
  'mingwBin' in shellPaths.MINGIT_RELATIVE_PATHS,
  false,
  'MINGIT_RELATIVE_PATHS 不再有 mingwBin（P3-2 清理）'
)
eq(
  shellPaths.resolveBundledMingitShell(fakeResources),
  { path: path.join(mingit, 'bin', 'bash.exe'), kind: 'bash' },
  'resolveBundledMingitShell：优先 bash（kind=bash）'
)
eq(
  shellPaths.resolveBundledMingitShellInApp({ appPath: tmpDir, resourcesPath: path.join(tmpDir, 'nope') }),
  { path: path.join(mingit, 'bin', 'bash.exe'), kind: 'bash' },
  'resolveBundledMingitShellInApp：打包路径缺失时回退 <appPath>/resources'
)
eq(
  shellPaths.resolveBundledMingitInApp({ resourcesPath: fakeResources, appPath: '/nope' }).root,
  mingit,
  'resolveBundledMingitInApp：优先 resourcesPath（打包版）'
)
eq(
  shellPaths.resolveBundledMingitInApp({ resourcesPath: '/nope', appPath: '/nope' }),
  null,
  '缺包时返回 null（不抛错）'
)
fs.rmSync(path.join(mingit, 'bin', 'bash.exe'))
eq(
  shellPaths.resolveBundledMingitShell(fakeResources),
  { path: path.join(mingit, 'usr', 'bin', 'sh.exe'), kind: 'sh' },
  'bash 缺失时回退 usr/bin/sh.exe（kind=sh）'
)
eq(
  shellPaths.resolveBundledBashFromEnv({ MIR_BUNDLED_BASH: path.join(mingit, 'bin', 'bash.exe') }),
  null,
  'resolveBundledBashFromEnv：路径不存在时返回 null（过期环境变量不算数）'
)
fs.writeFileSync(path.join(mingit, 'bin', 'bash.exe'), '')
eq(
  shellPaths.resolveBundledBashFromEnv({ MIR_BUNDLED_BASH: path.join(mingit, 'bin', 'bash.exe') }),
  path.join(mingit, 'bin', 'bash.exe'),
  'resolveBundledBashFromEnv：存在即返回（agent 子进程侧拿内置 bash）'
)
eq(shellPaths.resolveBundledBashFromEnv({}), null, 'resolveBundledBashFromEnv：没设环境变量 → null')

console.log('— 7. Windows Agent Shell 选择：resolveSystemGitBash —')
const winCase = (paths) => {
  const set = new Set(paths.map((p) => String(p).toLowerCase()))
  return (p) => set.has(String(p).toLowerCase())
}
eq(
  shellPaths.resolveSystemGitBash(
    { ProgramFiles: 'C:\\Program Files' },
    winCase(['C:\\Program Files\\Git\\bin\\bash.exe'])
  ),
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'resolveSystemGitBash：ProgramFiles 命中 bin\\bash.exe'
)
eq(
  shellPaths.resolveSystemGitBash(
    { ProgramFiles: 'C:\\Program Files' },
    winCase(['C:\\Program Files\\Git\\usr\\bin\\bash.exe'])
  ),
  'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  'resolveSystemGitBash：ProgramFiles 回退 usr\\bin\\bash.exe'
)
eq(
  shellPaths.resolveSystemGitBash(
    { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    winCase(['C:\\Program Files (x86)\\Git\\bin\\bash.exe'])
  ),
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  'resolveSystemGitBash：ProgramFiles(x86) 命中'
)
eq(
  shellPaths.resolveSystemGitBash(
    { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    winCase(['C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'])
  ),
  'C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
  'resolveSystemGitBash：LOCALAPPDATA\\Programs\\Git 命中'
)
eq(
  shellPaths.resolveSystemGitBash(
    { Path: 'C:\\Tools;C:\\Users\\u\\scoop\\apps\\git\\current\\cmd' },
    winCase([
      'C:\\Users\\u\\scoop\\apps\\git\\current\\cmd\\git.exe',
      'C:\\Users\\u\\scoop\\apps\\git\\current\\bin\\bash.exe'
    ])
  ),
  'C:\\Users\\u\\scoop\\apps\\git\\current\\bin\\bash.exe',
  'resolveSystemGitBash：PATH 上 git.exe（cmd\\git.exe）→ 推导 <root>\\bin\\bash.exe（Path 键大小写不敏感）'
)
eq(
  shellPaths.resolveSystemGitBash(
    { PATH: 'C:\\Git\\bin;C:\\Windows\\System32' },
    winCase(['C:\\Git\\bin\\bash.exe'])
  ),
  'C:\\Git\\bin\\bash.exe',
  'resolveSystemGitBash：PATH 上 bash.exe 兜底（大写 PATH 也命中）'
)
eq(
  shellPaths.resolveSystemGitBash(
    { PATH: 'C:\\Windows\\System32;C:\\Windows' },
    winCase(['C:\\Windows\\System32\\bash.exe'])
  ),
  null,
  'resolveSystemGitBash：PATH 上的非 Git 目录 bash.exe（如 WSL）不被误选 → null'
)
eq(
  shellPaths.resolveSystemGitBash(
    { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\L' },
    existsNo
  ),
  null,
  'resolveSystemGitBash：全无 → null'
)

console.log('— 8. Windows Agent Shell 选择：resolveAgentBashPath —')
const bundledBashPath = path.join(mingit, 'bin', 'bash.exe')
eq(
  shellPaths.resolveAgentBashPath('bundled', { resourcesPath: fakeResources }, {}, existsNo),
  { path: bundledBashPath, source: 'bundled', fallback: false },
  'resolveAgentBashPath：bundled → 内置 MinGit bash'
)
eq(
  shellPaths.resolveAgentBashPath(
    'system',
    { resourcesPath: fakeResources },
    { ProgramFiles: 'C:\\Program Files' },
    winCase(['C:\\Program Files\\Git\\bin\\bash.exe'])
  ),
  { path: 'C:\\Program Files\\Git\\bin\\bash.exe', source: 'system', fallback: false },
  'resolveAgentBashPath：system + 有系统 Git Bash → system'
)
eq(
  shellPaths.resolveAgentBashPath('system', { resourcesPath: fakeResources }, {}, existsNo),
  { path: bundledBashPath, source: 'bundled', fallback: true },
  'resolveAgentBashPath：system + 无系统 Git Bash → 回退内置且 fallback=true'
)
eq(
  shellPaths.resolveAgentBashPath('bundled', { resourcesPath: '/nope', appPath: '/nope' }, {}, existsNo),
  { path: null, source: 'none', fallback: false },
  'resolveAgentBashPath：两者皆无 → none'
)
eq(
  shellPaths.resolveAgentBashPath('system', { resourcesPath: '/nope', appPath: '/nope' }, {}, existsNo),
  { path: null, source: 'none', fallback: false },
  'resolveAgentBashPath：system + 两者皆无 → none（不标 fallback）'
)

console.log('— 9. resolvePtyShell：bashPreference=system —')
const systemBash = { path: 'C:\\Program Files\\Git\\bin\\bash.exe', kind: 'bash' }
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: bundledBash,
    bashPreference: 'system',
    systemShell: systemBash,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  { shell: systemBash.path, args: ['--login', '-i'], kind: 'bash' },
  'win32：bashPreference=system + systemShell → 系统 Git Bash（--login -i）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: bundledBash,
    bashPreference: 'system',
    systemShell: null,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'win32：bashPreference=system 但 systemShell=null → 回退内置 bash'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    userShell: 'C:\\Windows\\System32\\cmd.exe',
    bundledShell: bundledBash,
    bashPreference: 'system',
    systemShell: systemBash,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  { shell: 'C:\\Windows\\System32\\cmd.exe', args: [], kind: 'user' },
  'win32：用户自定义 shell 仍最高优先于 system bash'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'win32',
    bundledShell: bundledBash,
    bashPreference: 'bundled',
    systemShell: systemBash,
    systemRoot: 'C:\\Windows',
    fileExists: existsYes
  }),
  { shell: bundledBash.path, args: ['--login', '-i'], kind: 'bash' },
  'win32：bashPreference=bundled 时忽略 systemShell → 内置 bash（默认行为不变）'
)
eq(
  ptyShell.resolvePtyShell({
    platform: 'darwin',
    envShell: '/bin/zsh',
    bundledShell: bundledBash,
    bashPreference: 'system',
    systemShell: systemBash,
    fileExists: existsYes
  }),
  { shell: '/bin/zsh', args: ['-l'], kind: 'posix' },
  'POSIX：bashPreference / systemShell 完全被忽略（行为零变化）'
)

console.log('— 10. buildPtyEnv：usingBundled=false（系统 bash 生效） —')
const winEnvSystem = ptyShell.buildPtyEnv({
  platform: 'win32',
  baseEnv: { Path: 'C:\\Windows\\System32' },
  bundled: {
    root: 'C:\\MIR\\resources\\mingit',
    present: true,
    bash: 'C:\\MIR\\resources\\mingit\\bin\\bash.exe',
    sh: null,
    git: 'C:\\MIR\\resources\\mingit\\cmd\\git.exe',
    cmdDir: 'C:\\MIR\\resources\\mingit\\cmd',
    usrBin: 'C:\\MIR\\resources\\mingit\\usr\\bin',
    ucrtBin: 'C:\\MIR\\resources\\mingit\\ucrt64\\bin'
  },
  usingBundled: false
})
eq(
  [winEnvSystem.MSYSTEM, winEnvSystem.CHERE_INVOKING, winEnvSystem.Path, winEnvSystem.TERM],
  [undefined, undefined, 'C:\\Windows\\System32', 'xterm-256color'],
  'win32 系统 bash 生效：不注入 MSYSTEM / CHERE_INVOKING / 不改 PATH，仍补 TERM'
)
eq(
  winEnv.MSYSTEM,
  'UCRT64',
  'win32 未传 usingBundled 时行为不变（仍注入 MSYSTEM）'
)

console.log('— 11. 源码级接线断言（防止只改纯函数没接线） —')
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
eq(
  readSrc('src/main/acp/agentProcess.ts').includes('agentBash') &&
    readSrc('src/main/acp/agentProcess.ts').includes('resolveAgentBashPath'),
  true,
  'agentProcess.ts win32 分支读取 settings.agentBash 并调用 resolveAgentBashPath'
)
eq(
  readSrc('src/main/pty.ts').includes('agentBash') && readSrc('src/main/pty.ts').includes('bashPreference'),
  true,
  'pty.ts 读取 settings.agentBash 并把 bashPreference 传给 resolvePtyShell'
)
eq(
  readSrc('src/renderer/src/settings/registry.ts').includes("id: 'terminal.agentBash'"),
  true,
  'settings registry 含 terminal.agentBash'
)
eq(
  /workspace[\s\S]*?'agentBash'[\s\S]*?gitExecutable/.test(
    readSrc('src/renderer/src/components/settings/pages/SystemPage.vue')
  ),
  true,
  'SystemPage.vue workspace 重置域包含 agentBash'
)
for (const locale of ['zh-CN', 'en']) {
  const json = JSON.parse(readSrc(`src/renderer/src/i18n/locales/${locale}.json`))
  eq(
    [
      'agentBashLabel',
      'agentBashDesc',
      'agentBashBundled',
      'agentBashSystem',
      'agentBashFallbackHint'
    ].every((k) => typeof json.settingsV2?.terminal?.[k] === 'string'),
    true,
    `${locale}.json settingsV2.terminal 含 5 个 agentBash* key`
  )
}
eq(
  readSrc('src/renderer/src/components/settings/pages/TerminalPage.vue').includes('v-if="IS_WIN"') &&
    readSrc('src/renderer/src/components/settings/pages/TerminalPage.vue').includes(
      'agentBashFallbackHint'
    ),
  true,
  'TerminalPage.vue Agent Shell 行仅 Windows 显示且含 fallback 提示'
)

fs.rmSync(tmpDir, { recursive: true, force: true })

console.log('')
if (failures) {
  console.error(`✗ pty-shell selftest 失败：${failures}/${checks} 项`)
  process.exit(1)
}
console.log(`✓ pty-shell selftest 全部通过（${checks} 项）`)
