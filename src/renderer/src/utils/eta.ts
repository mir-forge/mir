/**
 * 下载剩余时间（ETA）的统一展示格式。
 *
 * - 秒数取整后按 `m:ss` 展示；超过 1 小时显示 `h:mm:ss`。
 * - 0 → `0:00`（调用方若不想展示 0 值，自行判断 `> 0`）。
 * - 非数字 / NaN / Infinity → 空串，调用方据此不渲染 ETA 片段。
 */
export function formatEta(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return ''
  const total = Math.max(0, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}
