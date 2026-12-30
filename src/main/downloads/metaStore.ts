/**
 * 下载引擎任务元数据落盘：<userData>/browser-downloads/tasks.json
 *
 * - 原子写（tmp + rename），参考 src/main/assistant/outbox.ts atomicWrite
 * - 容错：坏 JSON 返回空数组
 * - `.part` 文件与 tasks.json 同目录（<id>.part），便于统一清理
 */
import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { deserializeMeta, serializeMeta, type EngineTaskMeta } from '../../shared/downloadEngine'

const TASKS_DIR_NAME = 'browser-downloads'
const TASKS_FILE_NAME = 'tasks.json'
const PART_EXT = '.part'

export function tasksDir(): string {
  return path.join(app.getPath('userData'), TASKS_DIR_NAME)
}

export function tasksFile(): string {
  return path.join(tasksDir(), TASKS_FILE_NAME)
}

export function partPathFor(id: string): string {
  return path.join(tasksDir(), `${id}${PART_EXT}`)
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(temp, file)
}

export function loadTasks(): EngineTaskMeta[] {
  try {
    const raw = fs.readFileSync(tasksFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    const list = Array.isArray(parsed) ? parsed : (parsed as { tasks?: unknown }).tasks
    if (!Array.isArray(list)) return []
    const tasks: EngineTaskMeta[] = []
    for (const entry of list) {
      const meta = deserializeMeta(entry)
      if (meta) tasks.push(meta)
    }
    return tasks
  } catch {
    return []
  }
}

export function saveTasks(tasks: EngineTaskMeta[]): void {
  try {
    const payload = {
      version: 1,
      tasks: tasks.map((meta) => JSON.parse(serializeMeta(meta)) as Record<string, unknown>)
    }
    atomicWrite(tasksFile(), JSON.stringify(payload, null, 2) + '\n')
  } catch (err) {
    console.warn('[downloadEngine] failed to save tasks meta:', err)
  }
}

export function removeTask(id: string): void {
  const tasks = loadTasks().filter((t) => t.id !== id)
  if (tasks.length === 0) {
    try {
      fs.unlinkSync(tasksFile())
    } catch {
      // ignore missing file
    }
    return
  }
  saveTasks(tasks)
}

/** 清理没有对应 meta 的 `.part` 残留文件 */
export function cleanupPartFiles(tasks?: EngineTaskMeta[]): void {
  const known = new Set((tasks ?? loadTasks()).map((t) => path.basename(t.partPath)))
  try {
    const dir = tasksDir()
    if (!fs.existsSync(dir)) return
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(PART_EXT)) continue
      if (known.has(name)) continue
      try {
        fs.unlinkSync(path.join(dir, name))
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}
