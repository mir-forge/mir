/**
 * MinGit（+ bash 接枝）裁剪规则（`scripts/fetch-mingit.mjs` 在解压/接枝之后调用）。
 *
 * 背景：上一版内置的是 PortableGit（裁剪后 333.5MB），用户明确否决了体积。现改为
 * **MinGit（122MB） + 从同版本 PortableGit 接枝 3 个小文件（2.5MB）**，再按下面这份
 * 显式黑名单裁掉 MinGit 里对「内置 git + bash + coreutils」没用的部分：
 *
 *   1. **credential manager 整套（53.2MB）**：git-credential-manager.exe 31.2MB +
 *      libSkiaSharp 11.6MB + av_libglesv2 5.4MB + libHarfBuzzSharp 1.8MB +
 *      msalruntime 3.1MB + git-credential-helper-selector.exe。GCM 是带 Avalonia UI 的
 *      .NET 应用（Skia/ANGLE/HarfBuzz/MSAL 都是它的 UI 与微软登录依赖），单独砍 dll 只会
 *      让它在弹窗时崩，所以整组一起砍。配套的 `etc/gitconfig` 编辑见 applyConfigEdits()。
 *   2. **文档（1.3MB）**：ucrt64/doc、ucrt64/share/doc。
 *   3. **.docx 转换工具（1.0MB）**：docx2txt / docx-strip-pii —— 入口脚本 astextplain 依赖
 *      `file(1)` 的 10MB magic 库，MinGit 两个都没带；配套删掉 etc/gitconfig 里的
 *      `[diff "astextplain"]`（否则 .docx diff 每次报 astextplain not found）。
 *   4. **mingw64/（44KB）**：MinGit 只在这里放了一个 GCM 兼容 shim；随 GCM 一起删，
 *      同时避免 bin/bash.exe 启动器把 MINGW 前缀误判成 mingw64（它按 mingw64/bin 优先探测）。
 *
 * 保守原则（硬约束，与上一版一致）：
 *   - 绝不删 `cmd/` `ucrt64/bin`（除点名的 GCM 组）`ucrt64/libexec/git-core` `usr/bin`
 *     `etc/` `ucrt64/share/git-core` 这些运行时目录本体；
 *   - 不确定的一律保留：`git-http-fetch/push`（7.2MB，dumb HTTP 用）、`scalar.exe`（3.6MB）、
 *     `git-credential-wincred.exe`（61KB，Windows 凭据管理器 helper，留着当轻量替代）、
 *     所有 dll（libcurl / libcrypto / libssl / libiconv / libintl / libpcre2 …）。
 *
 * 实测（MinGit 2.56.1.2 + 接枝，见交付说明）：122.3MB → 约 71MB（+接枝 2.5MB 后 72.5MB）。
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 要整目录删除的相对路径（只列确定无用的）。 */
export const PRUNE_DIRS = [
  // ── credential manager 的兼容 shim（随 GCM 一起删；删掉后 bash 启动器只会看到 ucrt64 前缀）──
  ['mingw64', 'MinGit 的 mingw64/ 只有一个 GCM shim；删掉可让 bash 启动器的 MINGW 前缀判定只剩 UCRT64'],
  // ── 文档（~1.3MB）──
  ['ucrt64/doc', 'Git for Windows 自带文档'],
  ['ucrt64/share/doc', 'git-doc HTML 与依赖库文档']
]

/** 要删除的单个文件（相对路径）。 */
// 注意：usr/bin 与 etc/ 下的文件不在裁剪范围里 —— 尤其 usr/bin/locale.exe 必须保留（etc/profile.d/lang.sh 调它）。
export const PRUNE_FILES = [
  // ── credential manager 整套（~53.2MB）：GCM 本体 + 它的 UI / 登录依赖 ──
  ['ucrt64/bin/git-credential-manager.exe', 'Git Credential Manager 本体（31.2MB，Avalonia/.NET）'],
  ['ucrt64/bin/libSkiaSharp.dll', 'GCM 的 UI 渲染（SkiaSharp，11.6MB）'],
  ['ucrt64/bin/av_libglesv2.dll', 'GCM 的 UI GPU 后端（ANGLE，5.4MB）'],
  ['ucrt64/bin/libHarfBuzzSharp.dll', 'GCM 的文本排版（1.8MB）'],
  ['ucrt64/bin/msalruntime.dll', 'GCM 的微软账号登录运行时（3.1MB）'],
  ['ucrt64/bin/git-credential-helper-selector.exe', 'GCM 的 helper 选择器（GCM 已删，留着只会在 HTTPS 认证时报错）'],
  // ── .docx diff 工具（~1.0MB）：它们的入口脚本 astextplain 依赖 `file(1)`（10MB magic 库），
  //    MinGit 既没带 file 也没带 astextplain —— 留着这两个 exe 只会被 etc/gitconfig 里
  //    指向不存在脚本的 [diff "astextplain"] 调用，一并删掉（见 GITCONFIG_DROPPED_SECTIONS）──
  ['ucrt64/bin/docx2txt.exe', '.docx 文本提取（astextplain 用；缺 file(1) 跑不起来）'],
  ['ucrt64/bin/docx-strip-pii.exe', '.docx 去 PII（astextplain 用；缺 file(1) 跑不起来）']
]

/**
 * `etc/gitconfig` 里必须一起删掉的 section：
 *   - `[credential] helper = manager` —— GCM 已删，留着会让每次 HTTPS 认证报
 *     「git: 'credential-manager' is not a git command」；删掉后 git 回退到终端提示
 *     （交互终端可用；非交互的 agent bash 会失败，见交付说明）。
 *   - `[include] path = C:/Program Files/Git/etc/gitconfig` —— 会把用户系统 Git 的配置
 *     拉进来，那里同样写着 `helper = manager`（我们的包里没有 GCM），行为不可预测；
 *     内置 git 应该自洽。
 *   - `[diff "astextplain"] textconv = astextplain` —— MinGit 带了这个 section 却没带
 *     astextplain 脚本（脚本自己还依赖 `file(1)` 的 10MB magic 库）；删掉后 `.docx` 按二进制
 *     diff，而不是每次都报「astextplain: command not found」。
 * `[filter "lfs"]` 保留（MinGit 原样：没装 git-lfs 时大声报错，好过把 LFS 文件静默检出成
 * 指针文本）。
 */
export const GITCONFIG_DROPPED_SECTIONS = ['[credential]', '[include]', '[diff "astextplain"]']

/** 递归统计目录大小（字节 / 文件数），不跟随符号链接。 */
export function measureTree(rootDir) {
  let bytes = 0
  let files = 0
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        bytes += st.size
        files += 1
      }
    }
  }
  walk(rootDir)
  return { bytes, files }
}

function sizeOf(target) {
  try {
    const st = lstatSync(target)
    if (st.isFile()) return { bytes: st.size, files: 1 }
    if (st.isDirectory()) return measureTree(target)
  } catch {
    // 不存在
  }
  return { bytes: 0, files: 0 }
}

/**
 * 编辑 `etc/gitconfig`：按 section 头整段丢弃 `GITCONFIG_DROPPED_SECTIONS`。
 * 行级解析（git config 的 section 头一定是 `[name]` 独占一行、子项缩进），足够稳。
 */
export function applyConfigEdits(rootDir, { dryRun = false } = {}) {
  const file = path.join(rootDir, 'etc', 'gitconfig')
  if (!existsSync(file)) return { edited: [], droppedSections: [] }
  const original = readFileSync(file, 'utf8')
  const out = []
  const dropped = []
  let dropping = false
  for (const line of original.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line)
    if (header) {
      const name = `[${header[1].trim()}]`
      dropping = GITCONFIG_DROPPED_SECTIONS.includes(name)
      if (dropping) {
        if (!dropped.includes(name)) dropped.push(name)
        continue
      }
    }
    if (!dropping) out.push(line)
  }
  const next = `${out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`
  const changed = next !== original
  if (changed && !dryRun) writeFileSync(file, next, 'utf8')
  return { edited: changed ? ['etc/gitconfig'] : [], droppedSections: dropped }
}

/**
 * 按 `PRUNE_DIRS` / `PRUNE_FILES` 裁剪 `rootDir`，再跑 `etc/gitconfig` 编辑。
 *
 * @param rootDir 已解压（并完成 bash 接枝）的 MinGit 根目录
 * @param options.dryRun true = 只统计不删除
 * @returns 裁剪前后体积、被删项明细、gitconfig 编辑结果
 */
export function pruneTree(rootDir, options = {}) {
  const dryRun = options.dryRun === true
  const before = measureTree(rootDir)
  const removed = []
  let removedBytes = 0
  let removedFiles = 0

  const prune = (rel, reason, isDir) => {
    const target = path.join(rootDir, rel)
    if (!existsSync(target)) return
    const size = sizeOf(target)
    if (!dryRun) {
      rmSync(target, { recursive: isDir, force: true })
    }
    removed.push({ path: rel, reason, bytes: size.bytes, files: size.files })
    removedBytes += size.bytes
    removedFiles += size.files
  }

  for (const [rel, reason] of PRUNE_DIRS) prune(rel, reason, true)
  for (const [rel, reason] of PRUNE_FILES) prune(rel, reason, false)

  const configEdits = applyConfigEdits(rootDir, { dryRun })
  const after = dryRun ? before : measureTree(rootDir)
  return {
    dryRun,
    before,
    after,
    removed,
    removedBytes,
    removedFiles,
    configEdits,
    savedBytes: before.bytes - after.bytes
  }
}

export function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 供 `--prune-only` / fetch 输出用的可读报告。 */
export function formatPruneReport(result) {
  const lines = []
  lines.push(
    `[mingit] prune ${result.dryRun ? '(dry-run) ' : ''}${formatBytes(result.before.bytes)} / ${result.before.files} files` +
      ` → ${formatBytes(result.after.bytes)} / ${result.after.files} files` +
      `（删掉 ${formatBytes(result.removedBytes)} / ${result.removedFiles} files）`
  )
  for (const item of result.removed) {
    lines.push(`  - ${item.path} (${formatBytes(item.bytes)}) — ${item.reason}`)
  }
  if (result.configEdits?.edited?.length) {
    lines.push(
      `  · 编辑 ${result.configEdits.edited.join(', ')}：删掉 section ${result.configEdits.droppedSections.join(' ')}`
    )
  }
  return lines.join('\n')
}
