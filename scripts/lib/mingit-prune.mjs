/**
 * PortableGit 裁剪规则（`scripts/fetch-mingit.mjs` 在解压之后调用）。
 *
 * 背景：PortableGit 解压后 ~444MB / 9500+ 文件，其中很大一部分（文档、Tcl/Tk 图形界面、
 * vim 的翻译与帮助、`file(1)` 的 magic 数据库）对「内置 git + bash + coreutils」这个
 * 目标毫无用处。这里按**显式白名单式黑名单**裁剪：只删下面列出来的路径，其余一律保留。
 *
 * 保守原则（硬约束）：
 *   1. 绝不删 `bin/` `cmd/` `mingw64/` `ucrt64/bin` `ucrt64/libexec/git-core` `usr/bin`
 *      `usr/share/git-core` `etc/` 这些运行时目录本体 —— 只删其中点名的单个可执行/数据文件；
 *   2. 不确定的一律保留（perl 留着：`git add -p` / `rebase -i` / `send-email` 依赖它；
 *      GCM 留着：HTTPS 凭据弹窗；zoneinfo / terminfo / mintty 留着：终端体验）；
 *   3. 每个被删项都要在 `PRUNE_*` 里写明理由，`--prune-only` 会打印逐项体积。
 *
 * 实测（PortableGit 2.56.1.2，见交付说明）：444MB → 约 354MB。
 */
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

/** 要整目录删除的相对路径（只列确定无用的）。 */
export const PRUNE_DIRS = [
  // ── 文档 / 帮助（~36MB）──
  ['ucrt64/doc', 'Git for Windows 自带文档'],
  ['ucrt64/share/doc', 'git-doc HTML（22MB）+ 依赖库文档'],
  ['usr/share/gtk-doc', 'gtk-doc 生成的 API 文档'],
  // ── vim 的帮助 / 翻译 / 拼写 / 教程（~27MB；vim 本体与语法高亮保留，`git commit` 默认编辑器仍可用）──
  ['usr/share/vim/vim92/doc', 'vim 帮助文档（11MB）'],
  ['usr/share/vim/vim92/lang', 'vim 界面翻译（11MB）'],
  ['usr/share/vim/vim92/spell', 'vim 拼写检查词典'],
  ['usr/share/vim/vim92/tutor', 'vim 教程'],
  // ── git-gui / gitk 与它们的 Tcl/Tk 运行时（~12MB）──
  ['ucrt64/share/git-gui', 'git-gui Tcl 脚本'],
  ['ucrt64/lib/tcl8.6', 'Tcl 运行时（只服务 git-gui / gitk / tclsh）'],
  ['ucrt64/lib/tk8.6', 'Tk 运行时（只服务 git-gui / gitk / wish）'],
  ['ucrt64/lib/tcl8', 'Tcl 8 兼容目录'],
  ['ucrt64/lib/thread2.8.13', 'Tcl thread 扩展'],
  ['ucrt64/lib/reg1.3', 'Tcl registry 扩展']
]

/** 要删除的单个文件（相对路径）。 */
export const PRUNE_FILES = [
  // ── vim 家族的别名可执行文件（16MB）：`vi` 脚本与 `vim.exe` / `vimdiff.exe` 保留 ──
  ['usr/bin/view.exe', 'vim 只读别名'],
  ['usr/bin/rview.exe', 'vim 只读别名'],
  ['usr/bin/rvim.exe', 'vim 受限模式别名'],
  ['usr/bin/ex.exe', 'vim ex 模式别名'],
  ['usr/bin/vimtutor', 'vim 教程启动脚本（教程本身已删）'],
  // ── git-gui / gitk 入口与 Tcl/Tk 可执行文件（~2MB）──
  ['cmd/git-gui.exe', 'git gui 启动器'],
  ['cmd/gitk.exe', 'gitk 启动器'],
  ['ucrt64/bin/gitk', 'gitk 脚本'],
  ['ucrt64/bin/tclsh.exe', 'Tcl shell'],
  ['ucrt64/bin/tclsh86.exe', 'Tcl shell'],
  ['ucrt64/bin/wish.exe', 'Tk shell'],
  ['ucrt64/bin/wish86.exe', 'Tk shell'],
  ['ucrt64/bin/tcl86.dll', 'Tcl 运行时 DLL'],
  ['ucrt64/bin/tk86.dll', 'Tk 运行时 DLL'],
  ['ucrt64/libexec/git-core/git-gui', 'git-gui 脚本'],
  ['ucrt64/libexec/git-core/git-gui--askyesno', 'git-gui 附属脚本'],
  ['ucrt64/libexec/git-core/git-gui--askpass', 'git-gui 附属脚本'],
  ['ucrt64/libexec/git-core/git-gui.tcl', 'git-gui 主脚本'],
  ['ucrt64/libexec/git-core/tcl86.dll', 'Tcl 运行时 DLL（git-core 副本）'],
  ['ucrt64/libexec/git-core/tk86.dll', 'Tk 运行时 DLL（git-core 副本）'],
  ['ucrt64/lib/tclConfig.sh', 'Tcl 构建配置'],
  ['ucrt64/lib/tkConfig.sh', 'Tk 构建配置'],
  // ── file(1) 与它的 magic 数据库（10MB）──
  ['usr/share/misc/magic.mgc', 'file(1) 的 magic 数据库（10MB）'],
  ['usr/bin/file.exe', 'file(1) 本体（magic 库已删，留着也跑不起来）']
]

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
 * 按 `PRUNE_DIRS` / `PRUNE_FILES` 裁剪 `rootDir`。
 *
 * @param rootDir 已解压的 PortableGit 根目录
 * @param options.dryRun true = 只统计不删除
 * @returns 裁剪前后体积与被删项明细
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

  const after = dryRun ? before : measureTree(rootDir)
  return {
    dryRun,
    before,
    after,
    removed,
    removedBytes,
    removedFiles,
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
  return lines.join('\n')
}
