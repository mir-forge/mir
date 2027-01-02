#!/usr/bin/env node
/**
 * MIR Harness「从接口拉取模型」的离线测试。
 *
 * 用 esbuild 把 src/shared/harnessModels.ts 打成一个临时 ESM 模块，
 * 再起几个本地假接口，覆盖支持的几种格式（OpenAI / Anthropic / Gemini / Ollama / 通用数组）
 * 以及 401、非 JSON、超时、非法地址等失败路径。
 *
 * 运行：node scripts/harness-models-test.mjs
 */
import { resolveEsbuildBin } from './lib/esbuild-bin.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'harness-models-test-'))
const bundlePath = join(workDir, 'harnessModels.mjs')
const piEngineBundlePath = join(workDir, 'piEngine.mjs')

function bundleModule() {
  const esbuild = resolveEsbuildBin(root)
  const entryPath = join(workDir, 'entry.ts')
  writeFileSync(
    entryPath,
    [
      `export * from ${JSON.stringify(join(root, 'src', 'shared', 'harnessModels.ts'))}`,
      `export * from ${JSON.stringify(join(root, 'src', 'shared', 'harness.ts'))}`
    ].join('\n') + '\n'
  )
  execFileSync(
    esbuild,
    [
      entryPath,
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${bundlePath}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )

  // piEngine 也要能离线打包（只取 piProviderBaseUrl / harnessProvidersFingerprint 做断言）
  execFileSync(
    esbuild,
    [
      join(root, 'src', 'agent', 'piEngine.ts'),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${piEngineBundlePath}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
}

/* ------------------------------- 断言工具 ------------------------------- */

const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equals(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`)
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`)
  }
}

/* ------------------------------- 假接口工具 ------------------------------ */

function json(res, body, status = 200) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

async function startServer(handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}`
  return {
    url,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.()
        server.close(done)
      })
  }
}

/* --------------------------------- 用例 --------------------------------- */

async function main() {
  bundleModule()
  const {
    discoverHarnessModels,
    parseModelListPayload,
    modelEndpointCandidates,
    mergeHarnessModels,
    detectHarnessProviderType,
    normalizeHarnessConfig,
    resolveHarnessModel,
    harnessModelKey,
    applyHarnessEnvOverrides,
    normalizeProviderBaseUrl,
    applyHarnessConfigPatch
  } = await import(pathToFileURL(bundlePath).href)
  const { piProviderBaseUrl, harnessProvidersFingerprint } = await import(
    pathToFileURL(piEngineBundlePath).href
  )

  /* -------------------------- 1. OpenAI 兼容格式 -------------------------- */
  await check('OpenAI 兼容：/v1/models + Bearer，读取 id/name', async () => {
    let seenAuth = ''
    let seenPath = ''
    const server = await startServer((req, res) => {
      seenAuth = req.headers.authorization ?? ''
      seenPath = req.url ?? ''
      if (req.url === '/v1/models') {
        json(res, {
          object: 'list',
          data: [
            { id: 'alpha', object: 'model', owned_by: 'mir' },
            { id: 'beta', object: 'model', name: 'Beta Chat' }
          ]
        })
        return
      }
      json(res, { error: 'not found' }, 404)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: server.url, apiKey: 'secret-key' })
      assert(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      equals(result.format, 'openai', 'format')
      equals(result.models.map((m) => m.id), ['alpha', 'beta'], 'ids')
      equals(result.models[1].name, 'Beta Chat', 'name of beta')
      equals(seenAuth, 'Bearer secret-key', 'authorization header')
      equals(seenPath, '/v1/models', 'request path')
    } finally {
      await server.close()
    }
  })

  /* -------------------- 2. 地址已带 /v1，不重复拼版本段 ------------------- */
  await check('OpenAI 兼容：地址已带 /v1 时不重复拼 /v1', async () => {
    const paths = []
    const server = await startServer((req, res) => {
      paths.push(req.url)
      if (req.url === '/v1/models') {
        json(res, { data: [{ id: 'gpt-a' }] })
        return
      }
      json(res, {}, 404)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: `${server.url}/v1` })
      assert(result.ok, 'expected ok')
      equals(result.models.map((m) => m.id), ['gpt-a'], 'ids')
      assert(!paths.includes('/v1/v1/models'), `unexpected duplicate version path: ${paths.join(',')}`)
    } finally {
      await server.close()
    }
  })

  /* ------------------------- 3. Google Gemini 格式 ------------------------ */
  await check('Google Gemini：/v1beta/models?key=，去掉 models/ 前缀', async () => {
    let seenUrl = ''
    const server = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      if ((req.url ?? '').startsWith('/v1beta/models')) {
        json(res, {
          models: [
            { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash' },
            { name: 'models/gemini-1.5-pro', displayName: 'Gemini 1.5 Pro' }
          ]
        })
        return
      }
      json(res, {}, 404)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: `${server.url}/v1beta`, apiKey: 'google-key' })
      assert(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      equals(result.format, 'google', 'format')
      equals(result.models.map((m) => m.id), ['gemini-2.0-flash', 'gemini-1.5-pro'], 'ids')
      equals(result.models[0].name, 'Gemini 2.0 Flash', 'display name')
      assert(seenUrl.includes('key=google-key'), `expected key in query, got ${seenUrl}`)
    } finally {
      await server.close()
    }
  })

  /* --------------------------- 4. Anthropic 格式 -------------------------- */
  await check('Anthropic：x-api-key + anthropic-version，读取 display_name', async () => {
    let headers = {}
    const server = await startServer((req, res) => {
      headers = req.headers
      if (req.url === '/anthropic/v1/models') {
        json(res, { data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] })
        return
      }
      json(res, {}, 404)
    })
    try {
      const result = await discoverHarnessModels({
        apiBase: `${server.url}/anthropic`,
        apiKey: 'anthropic-key'
      })
      assert(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      equals(result.format, 'anthropic', 'format')
      equals(result.models.map((m) => m.id), ['claude-sonnet-4-5'], 'ids')
      equals(result.models[0].name, 'Claude Sonnet 4.5', 'display name')
      equals(headers['x-api-key'], 'anthropic-key', 'x-api-key header')
      equals(headers['anthropic-version'], '2023-06-01', 'anthropic-version header')
    } finally {
      await server.close()
    }
  })

  /* ------------------------------ 5. Ollama ------------------------------ */
  await check('Ollama：/v1/models 404 后回落到 /api/tags', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/api/tags') {
        json(res, { models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.1:8b' }] })
        return
      }
      if (req.url === '/v1/models' || req.url === '/models') {
        json(res, { error: 'not found' }, 404)
        return
      }
      json(res, {}, 404)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: server.url })
      assert(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      equals(result.format, 'ollama', 'format')
      equals(result.models.map((m) => m.id), ['qwen2.5:7b', 'llama3.1:8b'], 'ids')
    } finally {
      await server.close()
    }
  })

  /* ---------------------------- 6. 通用 JSON 数组 ------------------------- */
  await check('通用格式：裸数组 [{ id }]', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        json(res, [{ id: 'gguf-a' }, { id: 'gguf-b', name: 'GGUF B' }])
        return
      }
      json(res, {}, 404)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: server.url })
      assert(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      equals(result.models.map((m) => m.id), ['gguf-a', 'gguf-b'], 'ids')
    } finally {
      await server.close()
    }
  })

  /* --------------------------- 7. 解析函数直测 --------------------------- */
  await check('parseModelListPayload：三种形状 + 去重', () => {
    const openai = parseModelListPayload({ data: [{ id: 'a' }, { id: 'a' }, { id: 'b' }] })
    equals(openai.models.map((m) => m.id), ['a', 'b'], 'openai dedupe')
    equals(openai.format, 'openai', 'openai format')

    const google = parseModelListPayload({ models: [{ name: 'models/g-1' }] })
    equals(google.models.map((m) => m.id), ['g-1'], 'google id strip')
    equals(google.format, 'google', 'google format')

    const array = parseModelListPayload([{ model: 'ollama-x' }])
    equals(array.models.map((m) => m.id), ['ollama-x'], 'array model field')
    equals(array.format, 'generic', 'array format')

    equals(parseModelListPayload({ data: [] }), null, 'empty list → null')
    equals(parseModelListPayload({ hello: 'world' }), null, 'unknown payload → null')
  })

  await check('modelEndpointCandidates：按地址推断格式顺序', () => {
    const google = modelEndpointCandidates('https://generativelanguage.googleapis.com/v1beta', 'k')
    equals(google[0].format, 'google', 'google first')
    assert(google[0].url.includes('/v1beta/models'), `google endpoint: ${google[0].url}`)

    const openai = modelEndpointCandidates('https://api.deepseek.com/v1', 'k')
    equals(openai[0].url, 'https://api.deepseek.com/v1/models', 'openai endpoint')
    equals(openai[0].headers.Authorization, 'Bearer k', 'openai auth header')

    const ollama = modelEndpointCandidates('http://127.0.0.1:11434', undefined)
    equals(ollama[0].format, 'ollama', 'ollama first')
    equals(ollama[0].url, 'http://127.0.0.1:11434/api/tags', 'ollama tags endpoint')
  })

  /* ------------------------------ 8. 401 -------------------------------- */
  await check('401：所有候选都 401 时给出鉴权提示', async () => {
    const server = await startServer((req, res) => json(res, { error: 'nope' }, 401))
    try {
      const result = await discoverHarnessModels({ apiBase: server.url, apiKey: 'bad' })
      assert(!result.ok, 'expected failure')
      assert(/401/.test(result.error ?? ''), `error should mention 401: ${result.error}`)
      assert(
        result.attempts.every((attempt) => attempt.error === 'unauthorized'),
        `attempts: ${JSON.stringify(result.attempts)}`
      )
    } finally {
      await server.close()
    }
  })

  /* ---------------------------- 9. 非 JSON 页面 -------------------------- */
  await check('非 JSON：返回 HTML 时报「不是 JSON」', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'text/html')
      res.end('<!doctype html><title>login</title>')
    })
    try {
      const result = await discoverHarnessModels({ apiBase: server.url })
      assert(!result.ok, 'expected failure')
      assert(/JSON/.test(result.error ?? ''), `error should mention JSON: ${result.error}`)
      assert(
        result.attempts.some((attempt) => attempt.error === 'non-json'),
        `attempts: ${JSON.stringify(result.attempts)}`
      )
    } finally {
      await server.close()
    }
  })

  /* --------------------------- 10. 超时 / 非法地址 ----------------------- */
  await check('超时：接口长时间不响应', async () => {
    const server = await startServer((req, res) => {
      setTimeout(() => {
        try {
          res.end('{}')
        } catch {
          /* 已断开 */
        }
      }, 2_000)
    })
    try {
      const result = await discoverHarnessModels({ apiBase: server.url, timeoutMs: 300 })
      assert(!result.ok, 'expected failure')
      assert(/超时/.test(result.error ?? ''), `error should mention timeout: ${result.error}`)
      assert(
        result.attempts.some((attempt) => attempt.error === 'timeout'),
        `attempts: ${JSON.stringify(result.attempts)}`
      )
    } finally {
      await server.close()
    }
  })

  await check('非法地址：非 http(s) / 空地址直接拒绝', async () => {
    const ftp = await discoverHarnessModels({ apiBase: 'ftp://example.com/models' })
    assert(!ftp.ok && /http/.test(ftp.error ?? ''), `ftp: ${JSON.stringify(ftp)}`)
    const empty = await discoverHarnessModels({ apiBase: '   ' })
    assert(!empty.ok && /接口地址/.test(empty.error ?? ''), `empty: ${JSON.stringify(empty)}`)
  })


  /* ------------------------- 13. 纯函数：协议检测 -------------------------- */
  await check('协议检测：/v1/messages → anthropic；/v1beta / googleapis → google；:11434 / /api/generate → ollama；/v1 → openai-compat；兜底猜测', () => {
    const cases = [
      ['https://api.anthropic.com/v1/messages', 'anthropic', false],
      ['https://api.anthropic.com', 'anthropic', false],
      ['https://generativelanguage.googleapis.com/v1beta', 'google', false],
      ['https://example.com/v1beta', 'google', false],
      ['http://127.0.0.1:11434/api/generate', 'ollama', false],
      ['http://localhost:11434', 'ollama', false],
      ['https://api.openai.com/v1', 'openai-compat', false],
      ['https://api.example.com/custom', 'openai-compat', true],
      ['', 'openai-compat', true]
    ]
    for (const [url, type, guessed] of cases) {
      const res = detectHarnessProviderType(url)
      assert(res.type === type, `${url} expected ${type}, got ${res.type}`)
      assert(res.guessed === guessed, `${url} guessed expected ${guessed}, got ${res.guessed}`)
      assert(typeof res.reason === 'string' && res.reason.length > 0, `${url} missing reason`)
    }
  })

  /* -------------------- 14. 纯函数：获取模型只补空缺 ---------------------- */
  await check('获取模型：同 id 保留手写字段、只补空缺；新增按已知表补全；统计 added/preserved/overwritten=0', () => {
    const existing = [
      {
        id: 'gpt-5',
        name: '我的手写 GPT',
        reasoningEffort: 'low',
        contextWindow: 123456,
        maxTokens: 4321,
        supportsImages: false,
        source: 'manual'
      },
      { id: 'custom-x', name: '手写 X', reasoningEffort: 'medium', source: 'manual' },
      { id: 'qwen3:32b', source: 'manual' }
    ]
    const fetched = [
      { id: 'gpt-5', name: 'GPT-5 Upstream' },
      { id: 'custom-x', name: 'Upstream X' },
      { id: 'qwen3:32b', name: 'Qwen3 Upstream' },
      { id: 'gpt-5-mini' }
    ]
    const { models, stats } = mergeHarnessModels(existing, fetched)
    assert(stats.added === 1, `added expected 1, got ${stats.added}`)
    assert(stats.preserved === 3, `preserved expected 3, got ${stats.preserved}`)
    assert(stats.overwritten === 0, `overwritten expected 0, got ${stats.overwritten}`)
    const gpt5 = models.find((m) => m.id === 'gpt-5')
    assert(gpt5.name === '我的手写 GPT', '手写展示名被覆盖')
    assert(gpt5.reasoningEffort === 'low', '手写推理强度被覆盖')
    assert(gpt5.contextWindow === 123456, '手写上下文被覆盖')
    assert(gpt5.maxTokens === 4321, '手写输出上限被覆盖')
    assert(gpt5.supportsImages === false, '手写图片开关被覆盖')
    const custom = models.find((m) => m.id === 'custom-x')
    assert(custom.name === '手写 X' && custom.reasoningEffort === 'medium', '手写字段被覆盖')
    assert(custom.contextWindow === undefined && custom.maxTokens === undefined, '空缺字段不应被乱填')
    const qwen = models.find((m) => m.id === 'qwen3:32b')
    assert(qwen.name === 'Qwen3 Upstream', `空缺展示名应补上游值，got ${qwen.name}`)
    assert(qwen.contextWindow === 131072 && qwen.maxTokens === 32768, '已知模型空缺能力应按已知表补全')
    const mini = models.find((m) => m.id === 'gpt-5-mini')
    assert(mini && mini.name === 'GPT-5 mini' && mini.contextWindow === 400000, '新增模型应带已知表补全')
    assert(mini.source === 'fetched', '新增模型来源应为 fetched')
  })

  /* ------------- 15. 纯函数：v1 → v2 迁移与复合键不冲突 ------------------ */
  await check('配置迁移：扁平 v1 → providers[] + defaultModel；模型级 apiKey / apiBase 拆独立 provider 不丢数据', () => {
    const migrated = normalizeHarnessConfig({
      apiBase: 'https://api.deepseek.com/v1',
      apiKey: 'sk-top',
      model: 'm2',
      models: [
        { id: 'm1', name: 'M1' },
        { id: 'm2', name: 'M2', apiBase: 'https://other.example/v1', apiKey: 'sk-model' }
      ],
      systemPrompt: 'keep me',
      maxTurns: 7
    })
    assert(migrated.schemaVersion === 2, 'schemaVersion 应为 2')
    assert(migrated.providers.length === 2, `应拆成 2 个 provider，got ${migrated.providers.length}`)
    const def = migrated.providers.find((p) => p.id === 'default')
    assert(def && def.apiKey === 'sk-top' && def.apiBase === 'https://api.deepseek.com/v1', '默认 provider 应继承顶层配置')
    assert(def.models.some((m) => m.id === 'm1'), 'm1 应在默认 provider')
    const extra = migrated.providers.find((p) => p.id !== 'default')
    assert(extra && extra.apiKey === 'sk-model' && extra.apiBase === 'https://other.example/v1', '模型级 apiKey/apiBase 应拆独立 provider')
    assert(extra.models.some((m) => m.id === 'm2'), 'm2 应在独立 provider')
    assert(migrated.defaultModel.providerId === extra.id && migrated.defaultModel.modelId === 'm2', '旧 model 应映射为 defaultModel 复合引用')
    assert(migrated.maxTurns === 7 && migrated.systemPrompt === 'keep me', '其余字段应保留')
  })

  await check('复合键：同名模型按 providerId::modelId 不冲突；前缀开关影响展示名；环境变量只覆盖默认 provider', () => {
    const config = normalizeHarnessConfig({
      schemaVersion: 2,
      providers: [
        {
          id: 'p1', name: 'Provider One', type: 'openai-compat', apiBase: 'https://one.example/v1',
          apiKey: 'k1', enabled: true, showNamePrefix: false,
          models: [{ id: 'same', name: 'Model A' }]
        },
        {
          id: 'p2', name: 'Provider Two', type: 'openai-compat', apiBase: 'https://two.example/v1',
          apiKey: 'k2', enabled: true, showNamePrefix: true,
          models: [{ id: 'same', name: 'Model B' }, { id: 'other', name: 'Other' }]
        }
      ],
      defaultModel: { providerId: 'p2', modelId: 'same' }
    })
    const a = resolveHarnessModel(config, harnessModelKey('p1', 'same'))
    const b = resolveHarnessModel(config, harnessModelKey('p2', 'same'))
    assert(a.apiBase === 'https://one.example/v1' && a.apiKey === 'k1' && a.label === 'Model A', `p1 解析错误：${JSON.stringify(a)}`)
    assert(b.apiBase === 'https://two.example/v1' && b.apiKey === 'k2' && b.label === 'Provider Two · Model B', `p2 解析错误：${JSON.stringify(b)}`)
    const fallback = resolveHarnessModel(config, 'missing-id')
    assert(fallback.providerId === 'p2' && fallback.id === 'same', `未知模型应回落默认模型：${JSON.stringify(fallback)}`)
    const envConfig = applyHarnessEnvOverrides(config, { MIR_HARNESS_API_KEY: 'env-key', MIR_HARNESS_API_BASE: 'https://env.example/v1' })
    const envP2 = envConfig.providers.find((p) => p.id === 'p2')
    const envP1 = envConfig.providers.find((p) => p.id === 'p1')
    assert(envP2.apiKey === 'env-key' && envP2.apiBase === 'https://env.example/v1', 'env 应覆盖默认模型所在 provider')
    assert(envP1.apiKey === 'k1' && envP1.apiBase === 'https://one.example/v1', '非目标 provider 不应被 env 覆盖')
  })

  /* ------------------- 16. baseURL 归一化（协议契约统一） ------------------- */
  await check('normalizeProviderBaseUrl：anthropic 裸域名 / /v1 / /v1/messages 归一到同一运行时 base，保留反代前缀', () => {
    const bareInputs = [
      'https://api.anthropic.com',
      'https://api.anthropic.com/',
      'https://api.anthropic.com/v1',
      'https://api.anthropic.com/v1/',
      'https://api.anthropic.com/v1/messages',
      'https://api.anthropic.com/v1/messages/',
      'https://api.anthropic.com/messages'
    ]
    for (const input of bareInputs) {
      const got = normalizeProviderBaseUrl('anthropic', input)
      assert(got === 'https://api.anthropic.com', `${input} → ${got}`)
    }
    equals(
      normalizeProviderBaseUrl('anthropic', 'https://proxy.example.com/anthropic'),
      'https://proxy.example.com/anthropic',
      'proxy prefix kept'
    )
    equals(
      normalizeProviderBaseUrl('anthropic', 'https://proxy.example.com/anthropic/v1'),
      'https://proxy.example.com/anthropic',
      'proxy prefix + /v1 stripped'
    )
    equals(
      normalizeProviderBaseUrl('anthropic', 'https://proxy.example.com/anthropic/v1/messages'),
      'https://proxy.example.com/anthropic',
      'proxy prefix + /v1/messages stripped'
    )
  })

  await check('normalizeProviderBaseUrl：google 裸域名补 /v1beta、已带版本段不重复补；openai-compat / ollama 补 /v1', () => {
    equals(
      normalizeProviderBaseUrl('google', 'https://generativelanguage.googleapis.com'),
      'https://generativelanguage.googleapis.com/v1beta',
      'google bare'
    )
    equals(
      normalizeProviderBaseUrl('google', 'https://generativelanguage.googleapis.com/'),
      'https://generativelanguage.googleapis.com/v1beta',
      'google bare with slash'
    )
    equals(
      normalizeProviderBaseUrl('google', 'https://generativelanguage.googleapis.com/v1beta'),
      'https://generativelanguage.googleapis.com/v1beta',
      'google /v1beta kept'
    )
    equals(
      normalizeProviderBaseUrl('google', 'https://generativelanguage.googleapis.com/v1beta/'),
      'https://generativelanguage.googleapis.com/v1beta',
      'google /v1beta/ trimmed'
    )
    equals(
      normalizeProviderBaseUrl('google', 'https://proxy.example.com/g/v1'),
      'https://proxy.example.com/g/v1',
      'google existing version suffix kept (no dup)'
    )
    equals(normalizeProviderBaseUrl('openai-compat', 'https://api.deepseek.com'), 'https://api.deepseek.com/v1', 'openai bare')
    equals(normalizeProviderBaseUrl('openai-compat', 'https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1', 'openai /v1 kept')
    equals(normalizeProviderBaseUrl('ollama', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1', 'ollama bare')
    equals(normalizeProviderBaseUrl('ollama', 'http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1', 'ollama /v1 kept')
    equals(normalizeProviderBaseUrl('anthropic', '   '), '', 'empty → empty')
  })

  await check('piProviderBaseUrl 与 normalizeProviderBaseUrl 完全一致（anthropic 三种输入 / google 裸域名 / 反代前缀）', () => {
    const cases = [
      ['anthropic', 'https://api.anthropic.com'],
      ['anthropic', 'https://api.anthropic.com/v1'],
      ['anthropic', 'https://api.anthropic.com/v1/messages'],
      ['anthropic', 'https://proxy.example.com/anthropic/v1/messages'],
      ['google', 'https://generativelanguage.googleapis.com'],
      ['google', 'https://generativelanguage.googleapis.com/v1beta'],
      ['openai-compat', 'https://api.deepseek.com'],
      ['ollama', 'http://127.0.0.1:11434']
    ]
    for (const [type, base] of cases) {
      const got = piProviderBaseUrl(base, type)
      const expected = normalizeProviderBaseUrl(type, base)
      assert(got === expected, `${type} ${base}: pi=${got} normalize=${expected}`)
    }
    equals(piProviderBaseUrl('https://api.anthropic.com/v1/messages', 'anthropic'), 'https://api.anthropic.com', 'pi anthropic end-to-end URL')
    equals(piProviderBaseUrl('https://generativelanguage.googleapis.com', 'google'), 'https://generativelanguage.googleapis.com/v1beta', 'pi google bare')
  })

  await check('modelEndpointCandidates：anthropic 三种输入 → 同一 /v1/models（无 /v1/messages/v1/models）；google 裸域名补 /v1beta', () => {
    for (const input of [
      'https://api.anthropic.com',
      'https://api.anthropic.com/v1',
      'https://api.anthropic.com/v1/messages'
    ]) {
      const candidates = modelEndpointCandidates(input, 'k', 'anthropic')
      equals(candidates[0].url, 'https://api.anthropic.com/v1/models', `anthropic ${input} endpoint`)
      equals(candidates[0].format, 'anthropic', `anthropic ${input} format`)
      equals(candidates[0].headers['x-api-key'], 'k', `anthropic ${input} x-api-key`)
      assert(
        !candidates.some((candidate) => candidate.url.includes('/v1/messages')),
        `nested messages endpoint: ${candidates.map((c) => c.url).join(',')}`
      )
    }
    const proxy = modelEndpointCandidates('https://proxy.example.com/anthropic/v1/messages', 'k', 'anthropic')
    equals(proxy[0].url, 'https://proxy.example.com/anthropic/v1/models', 'anthropic proxy endpoint')

    const googleBare = modelEndpointCandidates('https://generativelanguage.googleapis.com', 'k', 'google')
    equals(googleBare[0].format, 'google', 'google format first')
    equals(
      googleBare[0].url,
      'https://generativelanguage.googleapis.com/v1beta/models?key=k',
      'google bare gets /v1beta'
    )
    const googleVersioned = modelEndpointCandidates('https://generativelanguage.googleapis.com/v1beta', 'k', 'google')
    equals(googleVersioned[0].url, 'https://generativelanguage.googleapis.com/v1beta/models?key=k', 'google /v1beta no dup')
  })

  /* ------------------------ 17. P3 修复断言 ------------------------ */
  await check('迁移：旧顶层 apiKey 带首尾空格与模型级 key 视为一致，不拆多余 provider', () => {
    const migrated = normalizeHarnessConfig({
      apiBase: 'https://api.deepseek.com/v1',
      apiKey: '  sk-top  ',
      model: 'm1',
      models: [{ id: 'm1' }, { id: 'm2', apiKey: 'sk-top' }]
    })
    assert(migrated.providers.length === 1, `providers expected 1, got ${migrated.providers.length}`)
    equals(migrated.providers[0].apiKey, 'sk-top', 'topKey trimmed')
    equals(migrated.providers[0].models.map((m) => m.id), ['m1', 'm2'], 'both models stay in default provider')
  })

  await check('applyHarnessConfigPatch：非法类型 patch 逐字段忽略，不把当前配置覆盖回默认值', () => {
    const current = normalizeHarnessConfig({
      schemaVersion: 2,
      providers: [
        {
          id: 'p1',
          name: 'P1',
          type: 'openai-compat',
          apiBase: 'https://one.example/v1',
          apiKey: 'k1',
          enabled: true,
          showNamePrefix: false,
          models: [{ id: 'm1' }]
        }
      ],
      defaultModel: { providerId: 'p1', modelId: 'm1' },
      systemPrompt: 'keep me',
      maxTurns: 7,
      approvalMode: 'ask'
    })
    const afterInvalid = applyHarnessConfigPatch(current, {
      providers: 'x',
      defaultModel: 'y',
      memory: 42,
      maxTurns: 'z',
      systemPrompt: 123,
      approvalMode: 'nope'
    })
    equals(afterInvalid, current, 'invalid patch must be a no-op')
    equals(
      applyHarnessConfigPatch(current, { providers: [] }).providers.map((p) => p.id),
      ['p1'],
      'empty providers ignored'
    )
    equals(
      applyHarnessConfigPatch(current, { providers: ['x'] }).providers.map((p) => p.id),
      ['p1'],
      'non-object providers ignored'
    )
    equals(applyHarnessConfigPatch(current, 'oops'), current, 'non-record patch no-op')
    equals(applyHarnessConfigPatch(current, null), current, 'null patch no-op')
    const applied = applyHarnessConfigPatch(current, { systemPrompt: 'new' })
    equals(applied.systemPrompt, 'new', 'valid field applied')
    equals(applied.providers.map((p) => p.id), ['p1'], 'other fields kept')
    equals(applied.defaultModel, current.defaultModel, 'defaultModel kept')
  })

  await check('mergeHarnessModels：手写 models/ 前缀 id 与上游归一 id 视为同一模型，不重复出行', () => {
    const existing = [
      { id: 'models/gemini-2.5-pro', name: '手写 Gemini', contextWindow: 999, source: 'manual' }
    ]
    const { models, stats } = mergeHarnessModels(existing, [
      { id: 'models/gemini-2.5-pro', name: 'Upstream' },
      { id: 'gemini-2.5-flash' }
    ])
    assert(stats.added === 1, `added expected 1, got ${stats.added}`)
    assert(stats.preserved === 1, `preserved expected 1, got ${stats.preserved}`)
    equals(models.map((m) => m.id), ['models/gemini-2.5-pro', 'gemini-2.5-flash'], 'no duplicate rows')
    const pro = models.find((m) => m.id === 'models/gemini-2.5-pro')
    assert(pro.name === '手写 Gemini' && pro.contextWindow === 999, '手写字段保留')
  })

  await check('harnessProvidersFingerprint：改名 / 切换前缀开关会改变指纹，相同配置不抖动', () => {
    const make = (overrides = {}) =>
      normalizeHarnessConfig({
        schemaVersion: 2,
        providers: [
          {
            id: 'p1',
            name: 'P1',
            type: 'openai-compat',
            apiBase: 'https://one.example/v1',
            apiKey: 'k1',
            enabled: true,
            showNamePrefix: false,
            models: [{ id: 'm1' }]
          }
        ],
        defaultModel: { providerId: 'p1', modelId: 'm1' },
        ...overrides
      })
    const base = make()
    const renamed = make()
    renamed.providers[0].name = 'Renamed'
    const prefixed = make()
    prefixed.providers[0].showNamePrefix = true
    const baseFp = harnessProvidersFingerprint(base)
    equals(harnessProvidersFingerprint(base), baseFp, 'stable fingerprint')
    assert(harnessProvidersFingerprint(renamed) !== baseFp, 'rename must change fingerprint')
    assert(harnessProvidersFingerprint(prefixed) !== baseFp, 'showNamePrefix must change fingerprint')
    equals(harnessProvidersFingerprint(make()), baseFp, 'same config → same fingerprint')
  })

  /* ------------------------------- 汇总 --------------------------------- */
  const failed = results.filter((item) => !item.ok)
  console.log('─'.repeat(60))
  if (failed.length === 0) {
    console.log(`ALL PASS — ${results.length} checks in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`)
  } else {
    console.log(`FAILED — ${failed.length}/${results.length} checks`)
    for (const item of failed) console.log(`  ✗ ${item.name}`)
    process.exitCode = 1
  }
}

const startedAt = Date.now()

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
