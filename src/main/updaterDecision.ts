/**
 * 更新器版本解析、通道隔离与 Release/资产决策纯函数模块。
 *
 * 刻意不依赖 Electron 或网络 I/O，供 `src/main/updater.ts` 与 Node 自动化自测复用。
 */

export type ReleaseChannel = 'dev' | 'stable'

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  revision: number
  pre: number | null
}

// electron-builder mac zip naming: MIR-{version}-arm64-mac.zip
// (MIR-Dev- prefix for dev builds, from productName "MIR Dev").
export const ZIP_ASSET_RE = /^MIR(?:-Dev)?-([\d.]+(?:-dev\.\d+)?)-(arm64|x64)-mac\.zip$/
// Windows artifacts (package.json build.nsis.artifactName / build.portable.artifactName):
//   NSIS     : MIR-Dev-Setup-0.3.183-dev.0-win-x64.exe / MIR-Setup-0.3.183-win-x64.exe
//   portable : MIR-Dev-0.3.183-dev.0-win-x64-portable.exe / MIR-0.3.183-win-x64-portable.exe
export const WIN_NSIS_ASSET_RE = /^MIR(?:-Dev)?-Setup-([\d.]+(?:-dev\.\d+)?)-win-(x64)\.exe$/
export const WIN_PORTABLE_ASSET_RE = /^MIR(?:-Dev)?-([\d.]+(?:-dev\.\d+)?)-win-(x64)-portable\.exe$/

export type AssetKind = 'mac-zip' | 'win-nsis' | 'win-portable'

export function getAssetRegex(kind: AssetKind): RegExp {
  if (kind === 'win-nsis') return WIN_NSIS_ASSET_RE
  if (kind === 'win-portable') return WIN_PORTABLE_ASSET_RE
  return ZIP_ASSET_RE
}

/** 更新器放开入口的平台：macOS（既有全量 zip 替换）与 Windows（NSIS / portable）。
 *  其它平台（linux 等）保持早退。 */
export function isUpdaterPlatformSupported(platform: string = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

/** Windows portable 运行形态判定。
 *  electron-builder portable 是自解压到 %TEMP% 运行，process.execPath / app.getPath('exe')
 * 指向临时目录；真实 exe 路径只在 PORTABLE_EXECUTABLE_FILE 里暴露（NSIS 安装版没有该变量）。 */
export function isWindowsPortable(env: Record<string, string | undefined> = process.env): boolean {
  const file = env.PORTABLE_EXECUTABLE_FILE
  return typeof file === 'string' && file.trim().length > 0
}

export function getWindowsPortableExecutablePath(
  env: Record<string, string | undefined> = process.env
): string | null {
  const file = env.PORTABLE_EXECUTABLE_FILE
  if (typeof file !== 'string') return null
  const trimmed = file.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 按运行平台 + 运行形态选择 Release 资产匹配集（NSIS 安装版拿 Setup exe，portable 拿 portable exe）。 */
export function resolveAssetKind(platform: string, portable: boolean): AssetKind {
  if (platform === 'win32') return portable ? 'win-portable' : 'win-nsis'
  return 'mac-zip'
}

/** Windows 全量更新的目标形态：NSIS 安装版（传 /D= 安装目录）或 portable 免安装版（替换真实 exe）。 */
export interface WindowsFullUpdateTarget {
  mode: 'win-nsis' | 'win-portable'
  /** 当前运行的真实 exe 路径（portable 取 PORTABLE_EXECUTABLE_FILE，NSIS 取 app.getPath('exe')） */
  exePath: string
}

export function resolveWindowsFullUpdateTarget(input: {
  portable: boolean
  portableExePath: string | null
  installedExePath: string
}): WindowsFullUpdateTarget | null {
  if (input.portable) {
    const exe = input.portableExePath?.trim()
    if (!exe) return null
    return { mode: 'win-portable', exePath: exe }
  }
  const exe = input.installedExePath?.trim()
  if (!exe) return null
  return { mode: 'win-nsis', exePath: exe }
}

/** 下载完成后的 Windows exe 最低校验：≥1KB 且前两字节为 PE 头 `MZ`（拦截 GitHub 错误页 / 截断包）。 */
export function isValidWindowsExecutable(prefix: Uint8Array, size: number): boolean {
  if (size < 1024) return false
  if (prefix.length < 2) return false
  return prefix[0] === 0x4d && prefix[1] === 0x5a
}

/**
 * NSIS 安装目录 `/D=` 参数的白名单判定。
 *
 * NSIS 规定 `/D=<目录>` 必须是最后一个参数且不能加引号（multiUser.nsh 手工解析 /D=），
 * 因此该值会裸露在 cmd 命令行上：含 `& | < > ^ % "` 等元字符时会被截断甚至当命令执行。
 * 这类目录直接不传 `/D=`（安装器会从注册表读取上次安装目录，原地升级仍然有效）。
 */
const NSIS_DIR_UNSAFE_RE = /[&|<>^%"\r\n\0]/

export function isSafeNsisInstallDirArg(dir: string): boolean {
  if (!dir || dir.length === 0) return false
  if (NSIS_DIR_UNSAFE_RE.test(dir)) return false
  // 结尾反斜杠（如 `C:\` 或手动补的 `C:\MIR\`）在裸写的 /D= 上语义不清，保守拒绝
  if (dir.endsWith('\\')) return false
  return true
}

/** 由安装目录生成 NSIS `/D=` 参数：不安全时返回空字符串（不传 /D=）。 */
export function buildNsisDirArg(installDir: string): string {
  return isSafeNsisInstallDirArg(installDir) ? `/D=${installDir}` : ''
}

export function parseVersion(v: string): ParsedVersion | null {
  const cleaned = v.replace(/^dev-/, '').replace(/^v/, '')
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-dev\.(\d+))?/)
  if (!m) return null
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3], 10),
    revision: m[4] != null ? parseInt(m[4], 10) : 0,
    pre: m[5] != null ? parseInt(m[5], 10) : null
  }
}

export function isNewer(remote: string, local: string): boolean {
  const rp = parseVersion(remote)
  const lp = parseVersion(local)
  if (!rp || !lp) return false
  if (rp.major !== lp.major) return rp.major > lp.major
  if (rp.minor !== lp.minor) return rp.minor > lp.minor
  if (rp.patch !== lp.patch) return rp.patch > lp.patch
  if (rp.revision !== lp.revision) return rp.revision > lp.revision
  // Same base version (0.2.2-dev.0 vs 0.2.2-dev.1): compare the dev iteration.
  // A missing prerelease (stable) is treated as greater than any -dev.N —
  // channels are isolated so this only matters within one channel.
  const rPre = rp.pre === null ? Infinity : rp.pre
  const lPre = lp.pre === null ? Infinity : lp.pre
  return rPre > lPre
}

// Channel: 'dev' if version has a prerelease tag (e.g. 0.2.0-dev.0),
// otherwise 'stable'. Dev and stable are isolated update channels —
// a dev build never updates to a stable release and vice versa.
export function getChannel(version: string): ReleaseChannel {
  return version.replace(/^v/, '').includes('-') ? 'dev' : 'stable'
}

export function deriveFallbackRelease(
  tag: string,
  channel: ReleaseChannel,
  arch: string,
  assetKind: AssetKind = 'mac-zip'
): { version: string; assetName: string } {
  const version = channel === 'dev' ? `${tag.replace(/^dev-/, '')}-dev.0` : tag.replace(/^v/, '')
  const prefix = channel === 'dev' ? 'MIR-Dev-' : 'MIR-'
  if (assetKind === 'win-nsis') {
    return { version, assetName: `${prefix}Setup-${version}-win-${arch}.exe` }
  }
  if (assetKind === 'win-portable') {
    return { version, assetName: `${prefix}${version}-win-${arch}-portable.exe` }
  }
  return { version, assetName: `${prefix}${version}-${arch}-mac.zip` }
}

export function parseLatestTagFromAtomXml(xml: string, channel: ReleaseChannel): string | null {
  const entries = xml.split(/<entry>/).slice(1)
  for (const entry of entries) {
    // <id>tag:github.com,2008:Repository/.../v0.2.0</id>
    // or <id>tag:github.com,2008:Repository/.../dev-0.2.0</id>
    const idMatch = entry.match(/<id>[^<]*\/(v?\d+\.\d+\.\d+(?:\.\d+)?|dev-\d+\.\d+\.\d+(?:\.\d+)?)<\/id>/)
    const linkMatch = entry.match(
      /<link[^>]*href="[^"]*\/releases\/tag\/(v?\d+\.\d+\.\d+(?:\.\d+)?|dev-\d+\.\d+\.\d+(?:\.\d+)?)"/
    )
    const tag = idMatch?.[1] || linkMatch?.[1]
    if (!tag) continue
    if (channel === 'dev' && tag.startsWith('dev-')) {
      return tag
    }
    if (channel === 'stable' && (tag.startsWith('v') || /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(tag))) {
      return tag
    }
  }
  return null
}

export function pickNewestZipAssetFromHtml(
  html: string,
  arch?: string,
  assetKind: AssetKind = 'mac-zip'
): string | null {
  // <a href="/mir-forge/mir/releases/download/dev-0.2.2/MIR-Dev-0.2.2-dev.1-arm64-mac.zip" ...>
  // <a href="/mir-forge/mir/releases/download/dev-0.2.2/MIR-Dev-Setup-0.2.2-dev.1-win-x64.exe" ...>
  const names: string[] = []
  const re = /href="[^"]*\/releases\/download\/[^"]+\/([^"\/?#]+)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) names.push(m[1])
  if (names.length === 0) return null

  const assetRe = getAssetRegex(assetKind)
  const normalizedArch = arch === 'arm64' || arch === 'x64' ? arch : undefined
  let best: string | null = null
  let bestVersion = ''
  for (const n of names) {
    const match = n.match(assetRe)
    if (!match) continue
    const [, v, assetArch] = match
    if (normalizedArch && assetArch !== normalizedArch) continue
    if (best === null || isNewer(v, bestVersion)) {
      best = n
      bestVersion = v
    }
  }
  return best
}

/** GitHub Releases Atom feed（网页 feed，非 REST API）里的一条 release。 */
export interface AtomReleaseEntry {
  tag: string
  name: string
  channel: 'dev' | 'release'
  publishedAt: string | null
  url: string
}

function decodeAtomText(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

/**
 * 把 GitHub Releases 的 Atom feed 解析成 release 列表（保持 feed 原序，即最新在前）。
 *
 * atom 条目只有 id / updated / link / title，没有资产列表也没有 prerelease 标记，因此：
 * - 通道按 tag 前缀判定（`dev-` → dev，其余 → release），与 mir_updater list_releases 既有语义一致；
 * - 资产信息由调用方补空数组，不在这里臆造。
 */
export function parseReleasesFromAtomXml(xml: string, limit?: number): AtomReleaseEntry[] {
  const entries = xml.split(/<entry>/).slice(1)
  const out: AtomReleaseEntry[] = []
  for (const entry of entries) {
    const linkMatch = entry.match(/<link[^>]*href="([^"]*\/releases\/tag\/([^"]+))"/)
    const idMatch = entry.match(/<id>[^<]*\/([^<\/]+)<\/id>/)
    const tag = decodeAtomText(linkMatch?.[2] || idMatch?.[1] || '')
    if (!tag) continue
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/)
    const updatedMatch = entry.match(/<updated>([^<]*)<\/updated>/)
    out.push({
      tag,
      name: (titleMatch && decodeAtomText(titleMatch[1])) || tag,
      channel: tag.startsWith('dev-') ? 'dev' : 'release',
      publishedAt: updatedMatch ? decodeAtomText(updatedMatch[1]) : null,
      url: linkMatch ? decodeAtomText(linkMatch[1]) : ''
    })
  }
  return limit && limit > 0 ? out.slice(0, limit) : out
}

export type ZipAssetLookupResult =
  | { status: 'found'; assetName: string }
  | { status: 'missing' }
  | { status: 'failed'; error: string }

export interface LatestRelease {
  tag: string
  version: string
  assetName: string
  /** 远程 release 页面已成功拉取但暂未包含匹配的当前平台资产（如 CI 刚建好 release 正在上传资产） */
  pendingUpload?: boolean
}

export interface ResolveLatestReleaseDeps {
  localVersion: string
  arch?: string
  /** 运行平台（缺省 darwin 保持既有 mac 语义；updater.ts 显式传 process.platform） */
  platform?: string
  /** Windows portable 运行形态（PORTABLE_EXECUTABLE_FILE 存在） */
  portable?: boolean
  fetchLatestTag: (channel: ReleaseChannel) => Promise<string>
  fetchZipAsset: (tag: string, arch: string, assetKind: AssetKind) => Promise<ZipAssetLookupResult>
  log?: (msg: string) => void
}

/**
 * 解析当前通道对应的最新 Release：
 * 1. 先从 Atom feed 获取当前通道的最新 tag；
 * 2. 对 `stable` 通道：若由 tag 推导出的版本不高于本地版本，直接返回（避免多余的 expanded_assets 请求）；
 * 3. 否则拉取 `expanded_assets`：
 *    - `found`: 从资产名提取精确版本（可区分 dev 通道同 base 下的 `-dev.N`）；
 *    - `missing`: CI 仍在上传资产，标记 `pendingUpload: true`，不抛错误报「检查失败」；
 *    - `failed`: 网络/超时/HTTP 失败时正确回退到 tag 推导版本（本地已是最新时仍可正常判定 `not-available`）。
 */
export async function resolveLatestRelease(deps: ResolveLatestReleaseDeps): Promise<LatestRelease> {
  const { localVersion, fetchLatestTag, fetchZipAsset, log } = deps
  const arch = deps.arch ?? process.arch
  const localChannel = getChannel(localVersion)
  const assetKind = resolveAssetKind(deps.platform ?? 'darwin', deps.portable === true)
  const tag = await fetchLatestTag(localChannel)
  const fallback = deriveFallbackRelease(tag, localChannel, arch, assetKind)

  if (localChannel === 'stable' && !isNewer(fallback.version, localVersion)) {
    log?.(
      `latest release (stable short-circuit): tag=${tag} version=${fallback.version} <= local=${localVersion}, skipping expanded_assets`
    )
    return { tag, version: fallback.version, assetName: fallback.assetName }
  }

  let assetResult: ZipAssetLookupResult
  try {
    assetResult = await fetchZipAsset(tag, arch, assetKind)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    assetResult = { status: 'failed', error: msg }
  }

  if (assetResult.status === 'found') {
    const ver = assetResult.assetName.match(getAssetRegex(assetKind))?.[1]
    if (ver) {
      log?.(`latest release: tag=${tag} asset=${assetResult.assetName} version=${ver}`)
      return { tag, version: ver, assetName: assetResult.assetName }
    }
    log?.(
      `asset name ${assetResult.assetName} did not match ${assetKind} asset regex, falling back to tag-derived version ${fallback.version}`
    )
    return { tag, version: fallback.version, assetName: fallback.assetName }
  }

  if (assetResult.status === 'missing') {
    log?.(`release ${tag} has no ${assetKind} asset yet (CI uploading), treating as pendingUpload`)
    return {
      tag,
      version: fallback.version,
      assetName: fallback.assetName,
      pendingUpload: true
    }
  }

  // assetResult.status === 'failed'
  log?.(
    `asset name fetch failed (${assetResult.error}), falling back to tag-derived version: tag=${tag} version=${fallback.version}`
  )
  return { tag, version: fallback.version, assetName: fallback.assetName }
}

export type UpdateCheckDecision =
  | { kind: 'not-available'; reason: 'pending-upload' | 'channel-mismatch' | 'up-to-date'; remoteVersion: string }
  | { kind: 'update-available'; remoteVersion: string }

export function decideUpdateAvailability(latest: LatestRelease, localVersion: string): UpdateCheckDecision {
  const remoteVersion = latest.version
  if (latest.pendingUpload) {
    return { kind: 'not-available', reason: 'pending-upload', remoteVersion }
  }
  if (getChannel(remoteVersion) !== getChannel(localVersion)) {
    return { kind: 'not-available', reason: 'channel-mismatch', remoteVersion }
  }
  if (!isNewer(remoteVersion, localVersion)) {
    return { kind: 'not-available', reason: 'up-to-date', remoteVersion }
  }
  return { kind: 'update-available', remoteVersion }
}

/**
 * .cmd 脚本路径安全约定（portable / NSIS 两个脚本共用）：
 * - 所有路径只通过环境变量传入，不拼进 .cmd 文本。cmd 对 `%VAR%` 只做一次展开，值里的 `%`
 *   不会被二次展开，因此无需把值转义成 `%%`；
 * - echo / move / start / 重定向里的路径一律用双引号包裹（双引号内 cmd 不解释 `& | < > ^`，
 *   也不拆分空格），避免路径含元字符时截断或当命令执行；
 * - 唯一不能加引号的是 NSIS 的 `/D=<目录>`（NSIS 规定裸写且放最后）：值由 `buildNsisDirArg()`
 *   白名单校验，含元字符时整个 `/D=` 参数为空，绝不把未校验字符串交给 cmd。
 */

/**
 * Windows portable 全量更新：退出后由外部 detached 脚本完成替换。
 *
 * 参数全部通过环境变量传入（避免 cmd 引号 / 空格转义问题）：
 *   MIR_UPDATE_OLD_PID / MIR_UPDATE_NEW / MIR_UPDATE_TARGET / MIR_UPDATE_RELAUNCH / MIR_UPDATE_LOG
 * 流程：轮询 tasklist 等旧 PID 消失 → `move /Y` 覆盖目标 exe（杀软 / 文件锁导致失败时每秒重试，最多 60 次）
 * → 可选 `start` 重启新 exe。
 */
export function buildWindowsPortableSwapScript(): string {
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'if "%MIR_UPDATE_LOG%"=="" exit /b 1',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] portable start old_pid="%MIR_UPDATE_OLD_PID%" new="%MIR_UPDATE_NEW%" target="%MIR_UPDATE_TARGET%"',
    'set /a WAIT=0',
    ':waitloop',
    'tasklist /FI "PID eq %MIR_UPDATE_OLD_PID%" /NH 2>nul | find /I "%MIR_UPDATE_OLD_PID%" >nul',
    'if errorlevel 1 goto oldgone',
    'set /a WAIT+=1',
    'if %WAIT% GEQ 120 goto oldgone',
    'ping -n 2 127.0.0.1 >nul',
    'goto waitloop',
    ':oldgone',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] old process gone after %WAIT%s',
    'set /a TRY=0',
    ':moveloop',
    'move /Y "%MIR_UPDATE_NEW%" "%MIR_UPDATE_TARGET%" >>"%MIR_UPDATE_LOG%" 2>&1',
    'if not errorlevel 1 goto moved',
    'set /a TRY+=1',
    'if %TRY% GEQ 60 goto failed',
    'ping -n 2 127.0.0.1 >nul',
    'goto moveloop',
    ':moved',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] move OK try=%TRY%',
    'if /I "%MIR_UPDATE_RELAUNCH%"=="1" start "" "%MIR_UPDATE_TARGET%"',
    'exit /b 0',
    ':failed',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] move failed after %TRY% tries',
    'exit /b 1'
  ].join('\r\n')
}

/**
 * Windows NSIS 安装版全量更新：退出后由外部 detached 脚本静默执行下载的 Setup exe。
 *
 * 参数（环境变量）：
 *   MIR_UPDATE_OLD_PID / MIR_UPDATE_SETUP / MIR_UPDATE_INSTALL_DIR / MIR_UPDATE_NSIS_DIRARG /
 *   MIR_UPDATE_RELAUNCH / MIR_UPDATE_LOG
 *
 * 静默参数依据（electron-builder 26 的 NSIS 模板，非臆测）：
 * - `/S`：NSIS 标准静默开关（SetSilent / ${Silent}），assisted 安装页全部跳过（installer.nsh / assistedInstaller.nsh）。
 * - `--updated`：electron-builder NSIS 内置 flag（app-builder-lib/out/targets/nsis/NsisTarget.js 的
 *   scriptGenerator.flags([...])），${isUpdated} 为真时跳过页面、保留快捷方式，卸载旧版时
 *   `--updated` 确保不删除用户数据（installUtil.nsh）。
 * - `--force-run`：assisted 安装器在静默模式下只有 ${isForceRun} 才会在安装完成后重启应用
 *   （installSection.nsh：`${if} ${isForceRun} ${andIf} ${Silent} !insertmacro doStartApp`）。
 * - `/D=<安装目录>`：NSIS 规定必须是最后一个参数且不能带引号（multiUser.nsh 手工解析 `/D=`）。
 *   该参数由 Node 侧 `buildNsisDirArg()` 校验后经 `MIR_UPDATE_NSIS_DIRARG` 传入：目录安全时展开为
 *   `/D=<目录>`（原地更新自定义安装目录）；含 cmd 元字符（`& | < > ^ % "`）时为空、不传 `/D=`，
 *   安装器会从注册表读取上次安装目录继续升级。
 * 安装目录在 Program Files 等非用户可写目录时，安装器会通过 UAC 提权（RequestExecutionLevel user +
 * UAC 插件）；用户拒绝 UAC 时安装器以非 0 退出，详情见设置页日志 updater.log。
 */
export function buildWindowsNsisApplyScript(): string {
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'if "%MIR_UPDATE_LOG%"=="" exit /b 1',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] nsis start old_pid="%MIR_UPDATE_OLD_PID%" setup="%MIR_UPDATE_SETUP%" dir="%MIR_UPDATE_INSTALL_DIR%"',
    'set /a WAIT=0',
    ':waitloop',
    'tasklist /FI "PID eq %MIR_UPDATE_OLD_PID%" /NH 2>nul | find /I "%MIR_UPDATE_OLD_PID%" >nul',
    'if errorlevel 1 goto oldgone',
    'set /a WAIT+=1',
    'if %WAIT% GEQ 120 goto oldgone',
    'ping -n 2 127.0.0.1 >nul',
    'goto waitloop',
    ':oldgone',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] old process gone after %WAIT%s',
    'set "FORCE="',
    'if /I "%MIR_UPDATE_RELAUNCH%"=="1" set "FORCE=--force-run"',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] running installer /S --updated %FORCE% %MIR_UPDATE_NSIS_DIRARG%',
    '"%MIR_UPDATE_SETUP%" /S --updated %FORCE% %MIR_UPDATE_NSIS_DIRARG% >>"%MIR_UPDATE_LOG%" 2>&1',
    'set "RC=%ERRORLEVEL%"',
    '>>"%MIR_UPDATE_LOG%" echo [win-swap] installer exit=%RC%',
    'exit /b %RC%'
  ].join('\r\n')
}
