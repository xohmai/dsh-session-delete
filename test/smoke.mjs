/**
 * dsh-session-delete 宿主半冒烟测试。
 *
 * 用桩 ctx 直接驱动 apply() 注册的 HTTP 路由，在临时目录里模拟真实存储布局：
 *   <home>/sessions/<slug>/session-<id>/session.jsonl.zstd
 * 验证：list / preview / delete（含运行保护、归档时序、live 会话保持隐藏）/
 * trash / restore / purge / CSRF。
 *
 * 运行：node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-sd-'))
const sessionsRoot = join(home, 'sessions')
const cwdA = '/tmp/project-a'
const cwdB = '/tmp/project-b'

// ---- 真实 locate 布局的桩：sessions/<slug>/session-<id>/session.jsonl.zstd ----
const headers = []
const archived = new Set()
const archiveCalls = []
const running = new Map() // id -> true 表示运行中
const liveIdle = new Set() // id -> attach 在内存里但空闲（「打开中」）

function slug(cwd) {
  return `--${cwd.replace(/\//g, '-').slice(1)}--`
}
/**
 * 与核心 dsh-session-persistence-jsonl encodeSegment 同款的 id → 目录名转义。
 * 桩里会话目录必须用它（测试 id 含 `:` 等 IM 渠道字符时，Windows 不允许直接建目录；
 * 插件本体的回收站条目转义见 src/index.js encodeEntrySegment，PR #4 报告者实测发现）。
 */
function segOf(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out += ch !== '~' && /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}
function locate(header) {
  return { kind: 'jsonl', path: join(sessionsRoot, slug(header.cwd), segOf(header.id), 'session.jsonl.zstd') }
}

async function createSession(id, cwd, bytes = 128, extra = {}) {
  const header = { type: 'session', version: 1, id, createdAt: Date.now() - 86400000, delegationDepth: 0, cwd, ...extra }
  headers.push(header)
  const dir = join(sessionsRoot, slug(cwd), segOf(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.jsonl.zstd'), 'x'.repeat(bytes))
  return header
}

const routes = new Map()
// 默认模拟 DSH 0.1.5+ 的 list() 返回形状：{ header, revision, sizeBytes } 快照数组
// （旧版 ≤0.1.1-rc.x 直接返回 header 数组；legacyListShape 测试单独覆盖旧形状）。
let legacyListShape = false
// 调用轨迹（验证零 I/O 投影缓存路径）：titleReadIds 记录实际解压读取过的
// 会话 id；projCacheTitles 模拟 sessionProjectionCache 的 title 投影行。
const titleReadIds = []
const projCacheTitles = new Map()
// ctx.emit 调用轨迹（PR #4：删除/还原向所有客户端广播 api-session/* 事件）
const emitLog = []
const ctx = {
  emit: (event, ...args) => {
    emitLog.push([event, ...args])
  },
  sessionPersistence: {
    list: async () => {
      const items = headers.slice()
      return legacyListShape ? items : items.map((header) => ({ header, revision: `mtime:${items.indexOf(header)}:1`, sizeBytes: 128 }))
    },
    locate,
  },
  workspaceRegistry: {
    archiveSession: async (id) => {
      archiveCalls.push(id)
      archived.add(id)
    },
    get archivedSessionIds() {
      return [...archived]
    },
    list: () => [{ id: 'w1', title: 'project-a', path: cwdA }],
    // 与真实 WorkspaceRegistry 同构的内部状态机（在线取消归档所依赖）：
    // enqueueOperation 串行、requireState 读快照、setState 整体替换并落盘
    enqueueOperation: (op) => op(),
    requireState: () => ({ initialized: true, workspaceIds: ['w1'], archivedSessionIds: [...archived] }),
    setState: async (state) => {
      archived.clear()
      for (const id of state.archivedSessionIds ?? []) archived.add(id)
    },
  },
  agents: {
    get: (id) => (running.get(id) ? { status: 'running' } : liveIdle.has(id) ? { status: 'idle' } : undefined),
  },
  // 模拟真实 sessionQuery：readTitleSnapshots 返回的 title 是 SessionTitleSnapshot
  // 对象（含 title/messageSeqs/source/eventSeq/updatedAt），不是字符串。
  sessionQuery: {
    readTitleSnapshots: async (ids) => {
      titleReadIds.push(...ids)
      return ids.map((id) => ({
        status: 'fulfilled',
        value: { session: { id }, title: { title: `会话 ${id.slice(8, 12)}`, messageSeqs: [], source: 'user', eventSeq: 1, updatedAt: 1 } },
      }))
    },
  },
  // 投影缓存桩（sessionProjectionCache 同构）：官方语义 seeded 头不走
  // cachedSnapshot（走 predecessor），此处同样返回 undefined。
  sessionProjectionCache: {
    cachedSnapshot: (header, inheritedEventCount, keys) => {
      if (header.isSeeded) return undefined
      if (!projCacheTitles.has(header.id)) return undefined
      return { asOfSeq: 1, values: { title: projCacheTitles.get(header.id) } }
    },
    cachedPredecessorTitle: () => undefined,
  },
  webServer: {
    register: (route) => routes.set(route.path, route.handler),
  },
  effect(fn) {
    fn()
    return () => {}
  },
  get: (name) =>
    name === 'sessionQuery'
      ? ctx.sessionQuery
      : name === 'sessionProjectionCache'
        ? ctx.sessionProjectionCache
        : undefined,
}

apply(ctx)

// ---- 微型 req/res ----
function res() {
  const r = { status: 0, body: null, headersWritten: null, chunks: [] }
  r.writeHead = (status, headers) => {
    r.status = status
    r.headersWritten = headers
  }
  // 流式（NDJSON）路由用：收集写入的分块；返回 true 模拟可写（无背压）
  r.write = (chunk) => {
    r.chunks.push(String(chunk))
    return true
  }
  r.end = (body) => {
    r.body = body ? JSON.parse(body) : null
  }
  return r
}
/** 解析 NDJSON 响应：拼接 chunks 后按行 parse（忽略空行）。 */
const ndjson = (r) =>
  r.chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
const bodyReq = (method, url, obj, withHeader = true) => ({
  method,
  url,
  headers: withHeader ? { 'x-dsh-plugin': 'session-delete' } : {},
  async *[Symbol.asyncIterator]() {
    if (obj) yield Buffer.from(JSON.stringify(obj))
  },
})
const get = (url) => bodyReq('GET', url, null)

const P = '/api/session-delete'

// ---------------------------------------------------------------------------
;(() => {
  const failed = []
  const test = (name, fn) =>
    Promise.resolve()
      .then(fn)
      .then(() => console.log(`  ✓ ${name}`))
      .catch((e) => {
        failed.push(name)
        console.error(`  ✗ ${name}\n    ${e?.stack ?? e}`)
      })
  const done = () => {
    if (failed.length) {
      console.error(`\nFAILED: ${failed.join(', ')}`)
      process.exitCode = 1
    } else console.log('\n全部通过')
  }

  ;(async () => {
    await createSession('session-aaaa1111-0000-4000-8000-000000000001', cwdA, 500)
    await createSession('session-aaaa2222-0000-4000-8000-000000000002', cwdA, 900)
    await createSession('session-bbbb3333-0000-4000-8000-000000000003', cwdB, 200)

    await test('GET /list 返回全部会话与工作区分组信息', async () => {
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.sessions.length, 3)
      assert.equal(r.body.workspaces[0].title, 'project-a')
      assert.equal(r.body.unarchiveSupported, true, '/list 应上报在线解档能力')
      const a1 = r.body.sessions.find((s) => s.id.endsWith('0001'))
      assert.equal(a1.sizeBytes, 500)
      assert.equal(a1.archived, false)
      assert.ok(a1.mtimeMs > 0)
      // title 必须是字符串（SessionTitleSnapshot 已解包），否则客户端渲染报 React #31
      assert.ok(typeof a1.title === 'string' && a1.title.startsWith('会话 '), `title 应为字符串，实际: ${JSON.stringify(a1.title)}`)
      // 缓存路径：第二次 /list 命中 mtime 缓存，结果必须与首次一致
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      assert.equal(r2.status, 200)
      const a1b = r2.body.sessions.find((s) => s.id.endsWith('0001'))
      assert.strictEqual(a1b.title, a1.title, '缓存命中的 title 应与首次一致')
      assert.strictEqual(a1b.sizeBytes, a1.sizeBytes)
    })

    await test('旧版 DSH（≤0.1.1-rc.x）list() 直接返回 header 数组也能工作', async () => {
      // v0.4.1 兼容两代返回形状：0.1.5+ 返回 { header, ... } 快照数组，
      // 旧版直接返回 header。不解包新形状会让 wrapper 流进 locate()，
      // 在 encodeSegment(undefined) 上抛 "reading 'length'"。
      legacyListShape = true
      try {
        const r = res()
        await routes.get(`${P}/list`)(get(`${P}/list`), r)
        assert.equal(r.status, 200)
        assert.equal(r.body.sessions.length, 3)
        const t = res()
        await routes.get(`${P}/trash`)(get(`${P}/trash`), t)
        assert.equal(t.status, 200)
      } finally {
        legacyListShape = false
      }
    })

    await test('GET /list-stream：meta 首行 + 逐会话行 + done 收尾（NDJSON）', async () => {
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      assert.equal(r.status, 200)
      assert.ok(String(r.headersWritten?.['content-type'] ?? '').startsWith('application/x-ndjson'), '应为 NDJSON content-type')
      const lines = ndjson(r)
      assert.ok(lines.length >= 5, `至少 meta + 3 会话 + done，实际 ${lines.length} 行`)
      assert.equal(lines[0].type, 'meta', '首行必须是 meta')
      assert.equal(lines[0].total, 3, 'meta.total 应即时给出会话总数')
      assert.equal(lines[0].workspaces[0].title, 'project-a')
      assert.equal(lines[0].unarchiveSupported, true)
      assert.equal(lines.at(-1).type, 'done', '末行必须是 done')
      const sessionLines = lines.filter((l) => l.type === 'session')
      assert.equal(sessionLines.length, 3)
      for (const line of sessionLines) {
        assert.ok(typeof line.session.id === 'string' && line.session.id.startsWith('session-'), '会话行应有合法 id')
        assert.ok(typeof line.session.title === 'string', '标题应已折叠为字符串')
        assert.ok(typeof line.session.mtimeMs === 'number' && line.session.mtimeMs > 0)
      }
    })

    await test('GET /list-stream 与 /list 内容一致（逐字段对比）', async () => {
      const s = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), s)
      const streamed = new Map(
        ndjson(s)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      const oneShot = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), oneShot)
      assert.equal(oneShot.body.sessions.length, streamed.size, '两边会话数应一致')
      for (const rec of oneShot.body.sessions) {
        const via = streamed.get(rec.id)
        assert.ok(via, `流式应包含 ${rec.id}`)
        for (const field of ['title', 'cwd', 'archived', 'live', 'running', 'sizeBytes', 'mtimeMs', 'delegationDepth', 'parentSession', 'subagents', 'orphan']) {
          assert.deepStrictEqual(via[field], rec[field], `${rec.id}.${field} 两边应一致`)
        }
      }
      // 客户端排序约定：流式行本身无序，靠 mtimeMs 降序在客户端重排（此处验证
      // /list 的排序键在流式行里同样存在且可用）
      const sorted = [...streamed.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
      assert.deepEqual(
        sorted.map((x) => x.id),
        oneShot.body.sessions.map((x) => x.id),
        '客户端按 mtimeMs 降序重排后应与 /list 顺序一致',
      )
    })

    await test('投影缓存命中：零 I/O 取标题，不触发日志解压', async () => {
      const a = await createSession('session-proj1111-0000-4000-8000-0000000000a1', cwdA, 300)
      const b = await createSession('session-proj2222-0000-4000-8000-0000000000b2', cwdA, 300)
      projCacheTitles.set(a.id, '投影缓存标题A')
      // b 故意不入缓存 → 应回退 readTitleSnapshots（解压路径）
      const before = titleReadIds.length
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      const rows = new Map(
        ndjson(r)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      assert.equal(rows.get(a.id)?.title, '投影缓存标题A', '命中会话应直接用投影缓存标题')
      assert.equal(rows.get(b.id)?.title, `会话 ${b.id.slice(8, 12)}`, '未命中会话回退解压折叠')
      const readAfter = titleReadIds.slice(before)
      assert.ok(!readAfter.includes(a.id), '命中会话不应触发 readTitleSnapshots（零 I/O）')
      assert.ok(readAfter.includes(b.id), '未命中会话应走 readTitleSnapshots 回退')
      // mtime 记录缓存二次加载：两个会话都不再触发任何读取
      const between = titleReadIds.length
      const r2 = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r2)
      assert.equal(titleReadIds.length, between, 'recordCache 命中后不应再有解压读取')
      projCacheTitles.clear()
    })

    await test('live 会话不走投影缓存（内存标题更新鲜）+ seeded 头回退', async () => {
      const stale = await createSession('session-live2222-0000-4000-8000-0000000000c3', cwdA, 300)
      liveIdle.add(stale.id)
      projCacheTitles.set(stale.id, '过期的缓存标题') // 不应被采用
      const seeded = await createSession('session-seed333-0000-4000-8000-0000000000d4', cwdA, 300)
      seeded.isSeeded = true
      projCacheTitles.set(seeded.id, 'seeded 的缓存标题') // seeded 走 predecessor，桩返回 undefined → 回退
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      const rows = new Map(
        ndjson(r)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      assert.equal(rows.get(stale.id)?.title, `会话 ${stale.id.slice(8, 12)}`, 'live 会话标题应来自内存读取而非投影缓存')
      assert.equal(rows.get(seeded.id)?.title, `会话 ${seeded.id.slice(8, 12)}`, 'seeded 头应回退解压路径')
      liveIdle.delete(stale.id)
      projCacheTitles.clear()
    })

    await test('POST /list-stream → 405', async () => {
      const r = res()
      await routes.get(`${P}/list-stream`)(bodyReq('POST', `${P}/list-stream`, {}), r)
      assert.equal(r.status, 405)
    })

    await test('运行期间 /list 不清归档 ghost（防止长连客户端残留行复活）', async () => {
      const ghost = 'session-ghost9999-0000-4000-8000-000000000099'
      archived.add(ghost)
      assert.ok(!headers.some((h) => h.id === ghost), 'ghost 不在磁盘清单')
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      // 0.4.0 起 ghost 清理只在宿主重启（插件重新 apply）时进行：
      // 运行期间摘除归档会广播 archived-sessions-changed，把已连接客户端
      // list store 里的残留行重新显示回侧栏。
      assert.ok(archived.has(ghost), '/list 不应在运行期间摘除归档 ghost')
    })

    await test('GET /preview 命中单个会话', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=session-aaaa1111-0000-4000-8000-000000000001`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.session.sizeBytes, 500)
    })

    await test('GET /preview 未知 id → 404', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=session-zzzz9999-0000-4000-8000-000000000009`), r)
      assert.equal(r.status, 404)
    })

    await test('运行中的会话拒绝删除（409 RUNNING）', async () => {
      running.set('session-bbbb3333-0000-4000-8000-000000000003', true)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-bbbb3333-0000-4000-8000-000000000003' }), r)
      assert.equal(r.status, 409)
      assert.equal(r.body.error.code, 'RUNNING')
      running.delete('session-bbbb3333-0000-4000-8000-000000000003')
    })

    await test('POST /delete：归档先行 + 目录移入回收站 + meta + 审计', async () => {
      const id = 'session-aaaa1111-0000-4000-8000-000000000001'
      const dirBefore = join(sessionsRoot, slug(cwdA), id)
      assert.ok(await stat(dirBefore).then(() => true, () => false))
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(archiveCalls.at(-1), id, '必须先调用 archiveSession')
      assert.ok(archived.has(id), '删除后应保留归档隐藏（keptHidden），防止残留行复活')
      assert.equal(r.body.keptHidden, true, '响应应报告 keptHidden')
      assert.ok(r.body.entry.startsWith('20'), r.body.entry)
      const entryDir = join(home, 'trash', 'sessions', r.body.entry)
      const meta = JSON.parse(await readFile(join(entryDir, 'meta.json'), 'utf8'))
      assert.equal(meta.id, id)
      assert.equal(meta.cwd, cwdA)
      assert.equal(meta.sizeBytes, 500)
      assert.equal(meta.title, '会话 aaaa', '标题应随会话进回收站（缓存命中路径）')
      assert.ok(await stat(join(entryDir, 'data', 'session.jsonl.zstd')).then(() => true, () => false), '日志文件应进入回收站')
      assert.ok(!(await stat(dirBefore).then(() => true, () => false)), '原目录应消失')
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes(`"action":"delete"`) && audit.includes(id))
      assert.ok(audit.includes('"keptHidden":true'), '审计应记录保留了归档隐藏')
      // 磁盘清单不再包含该会话（桩的 list 模拟真实扫描）
      headers.splice(headers.findIndex((x) => x.id === id), 1)
    })

    await test('重复删除同一会话 → 404 NOT_FOUND', async () => {
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-aaaa1111-0000-4000-8000-000000000001' }), r)
      assert.equal(r.status, 404)
    })

    await test('GET /trash 列出条目', async () => {
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.items.length, 1)
      assert.equal(r.body.items[0].id, 'session-aaaa1111-0000-4000-8000-000000000001')
      assert.equal(r.body.items[0].title, '会话 aaaa', '回收站应回传会话名称')
      assert.equal(r.body.items[0].sizeBytes, 500)
    })

    await test('POST /restore 原位还原 + 自动解除归档', async () => {
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const entry = r0.body.items[0].entry
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.stillArchived, false, '还原后应自动解除归档')
      assert.ok(!archived.has('session-aaaa1111-0000-4000-8000-000000000001'), '归档集应移除该 id')
      const restored = join(sessionsRoot, slug(cwdA), 'session-aaaa1111-0000-4000-8000-000000000001')
      assert.ok(await stat(join(restored, 'session.jsonl.zstd')).then(() => true, () => false))
      // 回收站条目应被清掉；还原后重新加入磁盘清单（模拟真实扫描）
      const r1 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r1)
      assert.equal(r1.body.items.length, 0)
      headers.push({ type: 'session', version: 1, id: 'session-aaaa1111-0000-4000-8000-000000000001', createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
    })

    await test('删除/还原向所有客户端广播 api-session 事件（PR #4）', async () => {
      emitLog.length = 0
      const id = 'session-eeee5555-0000-4000-8000-000000000005'
      await createSession(id, cwdA, 64)

      // 删除 → api-session/removed（裸 id 字符串载荷，与宿主 session/disposed 同形）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200, JSON.stringify(rDel.body))
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      assert.ok(
        emitLog.some(([event, arg]) => event === 'api-session/removed' && arg === id),
        `删除应广播 api-session/removed，实际 ${JSON.stringify(emitLog)}`,
      )

      // 还原 → api-session/added（最小摘要：sessionId/formatStatus 等与宿主 summaryFor 对齐）。
      // 先把 header 推回桩清单，模拟真实场景「文件已归位、持久化 list() 重新可见」。
      headers.push({ type: 'session', version: 1, id, createdAt: Date.now() - 86400000, delegationDepth: 0, cwd: cwdA })
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: rDel.body.entry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      const added = emitLog.find(([event]) => event === 'api-session/added')
      assert.ok(added, `还原应广播 api-session/added，实际 ${JSON.stringify(emitLog)}`)
      assert.equal(added[1].sessionId, id)
      assert.equal(added[1].formatStatus, 'current', 'added 摘要必须带 formatStatus（宿主 summaryFor 恒带）')
      assert.equal(added[1].running, false)
      assert.equal(added[1].cwd, cwdA)

      // 清理：再删一次并彻底清空，不影响后续测试的回收站断言
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel2)
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rDel2.body.entry }), res())
    })

    await test('POST /unarchive 在线解除归档（幂等 + 审计）', async () => {
      const id = 'session-aaaa2222-0000-4000-8000-000000000002'
      await ctx.workspaceRegistry.archiveSession(id) // 模拟侧栏「归档会话」
      const r = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.changed, true)
      assert.ok(!archived.has(id), '归档集应移除该 id')
      const auditText = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(auditText.includes('"action":"unarchive"') && auditText.includes(id), '应写审计行')
      // 幂等：未归档的 id 直接成功（changed:false），不再写审计
      const r2 = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id }), r2)
      assert.equal(r2.status, 200)
      assert.equal(r2.body.changed, false)
    })

    await test('POST /unarchive 非法 id → 400 / 缺自定义头 → 403', async () => {
      const r = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: '../../etc' }), r)
      assert.equal(r.status, 400)
      const r2 = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: 'session-aaaa2222-0000-4000-8000-000000000002' }, false), r2)
      assert.equal(r2.status, 403)
    })

    await test('POST /purge 单条彻底删除（归档 id 保留，运行期间不摘）', async () => {
      const id = 'session-aaaa2222-0000-4000-8000-000000000002'
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200)
      assert.ok(archived.has(id), 'delete 保留归档隐藏')
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const entry = r0.body.items[0].entry
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry }), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(id), 'purge 单条同样保留归档隐藏（运行期间不摘，防复活）')
      const r1 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r1)
      assert.equal(r1.body.items.length, 0)
    })

    await test('POST /purge all 清空回收站（归档 id 保留）', async () => {
      const id = 'session-bbbb3333-0000-4000-8000-000000000003'
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200)
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.count, 1)
      assert.ok(archived.has(id), 'purge-all 同样保留归档隐藏')
      const left = await readdir(join(home, 'trash', 'sessions')).then((xs) => xs.filter((x) => x !== 'audit.log'))
      assert.equal(left.length, 0)
    })

    // --- live（打开中）会话：删除后保持归档隐藏，防止侧栏复活（0.3.0 修复） ---
    // 宿主 session.list 无条件吐出 attach 在内存里的活会话；若删除时摘掉归档，
    // archived-sessions-changed 广播会让它立刻在侧栏复活（文件却已进回收站）。
    const LIVE_ID = 'session-live1111-0000-4000-8000-000000000010'

    await test('删除「打开中」会话：文件进回收站，但保持归档隐藏（keptHidden）', async () => {
      await createSession(LIVE_ID, cwdA, 64)
      liveIdle.add(LIVE_ID)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: LIVE_ID }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.keptHidden, true, 'live 会话删除后应报告 keptHidden')
      assert.ok(archived.has(LIVE_ID), 'live 会话应保持归档隐藏（摘掉会在侧栏复活）')
      assert.ok(r.body.entry, '应返回回收站条目')
      assert.ok(
        await stat(join(home, 'trash', 'sessions', r.body.entry, 'data', 'session.jsonl.zstd')).then(() => true, () => false),
        '文件应移入回收站',
      )
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('"keptHidden":true'), '审计应记录 keptHidden')
      headers.splice(headers.findIndex((x) => x.id === LIVE_ID), 1) // 模拟真实磁盘扫描
    })

    await test('/list reconcile 跳过 live 会话的归档 id（有意保留的隐藏态）', async () => {
      assert.ok(archived.has(LIVE_ID) && liveIdle.has(LIVE_ID))
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(LIVE_ID), 'live ghost 不应被 reconcile 清掉（清掉会在侧栏复活）')
      assert.ok(!r.body.sessions.some((s) => s.id === LIVE_ID), '已删除会话不应出现在面板清单')
    })

    await test('purge live 会话的回收站条目：保持归档；不再 live 后 /list 仍不摘', async () => {
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      const entry = rT.body.items.find((i) => i.id === LIVE_ID)?.entry
      assert.ok(entry, '回收站应有该会话的条目')
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry }), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(LIVE_ID), 'purge 后 live 会话仍应保持归档隐藏')
      // 会话不再 live（宿主侧 agent 消失）：/list 仍不应在运行期间摘除 ghost
      liveIdle.delete(LIVE_ID)
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      assert.equal(r2.status, 200)
      assert.ok(archived.has(LIVE_ID), '运行期间 /list 仍不应摘除 ghost')
    })

    await test('宿主重启（插件重新 apply）时 boot reconcile 清掉历史 ghost', async () => {
      // 此刻 LIVE_ID 已 purge、不再 live，但仍留在 archived（运行期间有意保留）；
      // 另有早前遗留的 ghost9999。模拟宿主重启：插件用同一存储重新 apply。
      assert.ok(archived.has(LIVE_ID) && archived.has('session-ghost9999-0000-4000-8000-000000000099'))
      const routes2 = new Map()
      const ctx2 = { ...ctx, webServer: { register: (route) => routes2.set(route.path, route.handler) } }
      apply(ctx2)
      // boot reconcile 是 fire-and-forget：轮询等待其完成
      for (let i = 0; i < 100 && (archived.has(LIVE_ID) || archived.has('session-ghost9999-0000-4000-8000-000000000099')); i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(!archived.has(LIVE_ID), 'boot reconcile 应清掉已删会话的归档 ghost')
      assert.ok(!archived.has('session-ghost9999-0000-4000-8000-000000000099'), 'boot reconcile 应清掉历史 ghost')
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('"action":"reconcile-archived-ghosts"'), '应写 reconcile 审计')
    })

    await test('无缓存删除也能取标题（titlesFor 直读路径）', async () => {
      // cccc 从未经过 /list、/preview——recordCache 无记录，删除时走 titlesFor
      await createSession('session-eeee7777-0000-4000-8000-000000000007', cwdA, 120)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-eeee7777-0000-4000-8000-000000000007' }), rDel)
      assert.equal(rDel.status, 200, JSON.stringify(rDel.body))
      headers.splice(headers.findIndex((x) => x.id === 'session-eeee7777-0000-4000-8000-000000000007'), 1)
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      assert.equal(r.body.items[0].title, '会话 eeee', '无缓存路径也应取到标题')
      // 收尾：彻底删除该条目，不污染后续用例
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: r.body.items[0].entry }), res())
    })

    await test('旧版回收站条目缺 title → 回退 id 显示（title 为 null）', async () => {
      const entryDir = join(home, 'trash', 'sessions', '20200101-000000-session-ffff8888-0000-4000-8000-000000000008')
      await mkdir(join(entryDir, 'data'), { recursive: true })
      await writeFile(join(entryDir, 'data', 'session.jsonl.zstd'), 'x'.repeat(32))
      await writeFile(join(entryDir, 'meta.json'), JSON.stringify({ id: 'session-ffff8888-0000-4000-8000-000000000008', cwd: cwdA, trashedAt: '2020-01-01T00:00:00Z', sizeBytes: 32 }))
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      const it = r.body.items.find((x) => x.id.endsWith('0008'))
      assert.ok(it, '手动条目应出现在回收站清单')
      assert.equal(it.title, null, '缺 title 的旧条目应为 null（客户端回退显示 id）')
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: it.entry }), res())
    })

    await test('缺自定义头的 POST → 403（CSRF 防线）', async () => {
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'x' }, false), r)
      assert.equal(r.status, 403)
    })

    await test('非法 id → 400', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=../../etc`), r)
      assert.equal(r.status, 400)
    })

    await test('非 session- 前缀的合法 id 形态可正常操作（裸 UUID 子代理 / <id>-session-<uuid> 配置子代理）', async () => {
      // 可延续子代理：dsh-subagent startContinuable 生成裸 UUID（无 session- 前缀）
      const bareUuid = '123e4567-e89b-42d3-a456-426614174000'
      // 配置子代理：dsh-agent-loop 生成 <id>-session-<uuid>
      const configured = 'researcher-session-11111111-2222-4333-8444-555555555555'
      await createSession(bareUuid, cwdA, 64)
      await createSession(configured, cwdA, 64)

      // preview 均应 200（修复前裸 UUID 形态被 ID_RE 拒绝 → 400）
      for (const id of [bareUuid, configured]) {
        const r = res()
        await routes.get(`${P}/preview`)(get(`${P}/preview?id=${id}`), r)
        assert.equal(r.status, 200, `preview ${id} 应 200，实际 ${r.status} ${JSON.stringify(r.body)}`)
        assert.equal(r.body.session.id, id)
      }

      // delete 均应 200 且进回收站（修复前裸 UUID 形态在 delete 时被 400 拦截）
      for (const id of [bareUuid, configured]) {
        const r = res()
        await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), r)
        assert.equal(r.status, 200, `delete ${id} 应 200，实际 ${r.status} ${JSON.stringify(r.body)}`)
        assert.ok(r.body.entry, `delete ${id} 应返回回收站条目`)
        headers.splice(headers.findIndex((x) => x.id === id), 1)
      }

      // restore 均应 200 且自动解除归档（回收站条目名 = <时间戳>-<id>，长度仍在 ENTRY_RE 内）
      for (const id of [bareUuid, configured]) {
        const rTrash = res()
        await routes.get(`${P}/trash`)(get(`${P}/trash`), rTrash)
        const entry = rTrash.body.items.find((i) => i.id === id)?.entry
        assert.ok(entry, `trash 应包含 ${id} 的条目`)
        const r = res()
        await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), r)
        assert.equal(r.status, 200, `restore ${id} 应 200，实际 ${r.status} ${JSON.stringify(r.body)}`)
        headers.push({ type: 'session', version: 1, id, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      }
    })

    await test('id 白名单边界：过短 / 含非法字符 / 超长（200）均拒绝', async () => {
      const evil = [
        'abc',
        '1234567',
        'has space',
        '../../etc',
        '..\\..\\windows\\system32',
        'foo/bar',
        'a'.repeat(201),
        'session-' + 'a'.repeat(193),
      ]
      for (const id of evil) {
        const r = res()
        await routes.get(`${P}/preview`)(get(`${P}/preview?id=${encodeURIComponent(id)}`), r)
        assert.equal(r.status, 400, `id ${JSON.stringify(id.slice(0, 30))} 应 400，实际 ${r.status}`)
      }
      // 恰好 200 字符的合法 id 应通过（长度上限边界）
      const ok200 = 'a'.repeat(200)
      await createSession(ok200, cwdA, 32)
      const rOk = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${ok200}`), rOk)
      assert.equal(rOk.status, 200, `200 字符 id 应 200，实际 ${rOk.status}`)
      headers.splice(headers.findIndex((x) => x.id === ok200), 1)
    })

    await test('IM 渠道 id（im:...@host，issue #3）全链路：preview → delete → trash → restore → purge', async () => {
      // issue #3 的原始 id：含 `:`（Windows 保留字符）、`@`、`_`、`.`
      const imId = 'im:weixin_c1d8b206ed8e:dm:1791437656513:o9cq80wUqilWAr4FrFP3Hy9M-JkU@im.wechat'
      await createSession(imId, cwdA, 96)

      // 第一层修复：ID_RE 放宽后不再 400（宽进仍严出：id 必须真实在清单里）
      const rPrev = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${encodeURIComponent(imId)}`), rPrev)
      assert.equal(rPrev.status, 200, `preview IM id 应 200，实际 ${rPrev.status} ${JSON.stringify(rPrev.body)}`)
      assert.equal(rPrev.body.session.id, imId)

      // 第二层修复：删除成功，且条目名是转义片段（无 `:`/`@`，Windows 可落盘）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: imId }), rDel)
      assert.equal(rDel.status, 200, `delete IM id 应 200，实际 ${rDel.status} ${JSON.stringify(rDel.body)}`)
      const entry = rDel.body.entry
      assert.ok(entry, 'delete 应返回回收站条目名')
      assert.ok(!entry.includes(':') && !entry.includes('@'), `条目名不得含保留字符: ${entry}`)
      // 与核心 encodeSegment 逐字对齐：`:` → ~003A、`@` → ~0040
      assert.equal(
        entry.slice(entry.indexOf('-im') + 1),
        'im~003Aweixin_c1d8b206ed8e~003Adm~003A1791437656513~003Ao9cq80wUqilWAr4FrFP3Hy9M-JkU~0040im.wechat',
        '条目名应为核心同款转义形态',
      )
      headers.splice(headers.findIndex((x) => x.id === imId), 1)

      // meta.json 保存原始未转义 id（还原/清空的唯一 id 来源）
      const meta = JSON.parse(await readFile(join(home, 'trash', 'sessions', entry, 'meta.json'), 'utf8'))
      assert.equal(meta.id, imId, 'meta.json 必须保存原始 id')

      // 回收站清单显示原始 id（不是转义片段）
      const rTrash = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rTrash)
      const item = rTrash.body.items.find((i) => i.entry === entry)
      assert.ok(item, 'trash 应包含该条目')
      assert.equal(item.id, imId, 'trash 清单的 id 应为原始 id')

      // 还原成功且 id 往返一致（客户端按 entry 寻址，id 取自 meta.json）
      const rRes = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), rRes)
      assert.equal(rRes.status, 200, `restore 应 200，实际 ${rRes.status} ${JSON.stringify(rRes.body)}`)
      assert.equal(rRes.body.id, imId, 'restore 返回的 id 应为原始 id')
      headers.push({ type: 'session', version: 1, id: imId, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })

      // 再删一次走 purge 彻底删除（同样按 entry 寻址）
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: imId }), rDel2)
      assert.equal(rDel2.status, 200)
      headers.splice(headers.findIndex((x) => x.id === imId), 1)
      const rPurge = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rDel2.body.entry }), rPurge)
      assert.equal(rPurge.status, 200, `purge 应 200，实际 ${rPurge.status} ${JSON.stringify(rPurge.body)}`)
    })

    await test('极端长 id 转义膨胀越界 → 拒绝删除而非制造不可还原条目', async () => {
      // 150 字符合法 id，其中 50 个 `:` 各膨胀 4 倍 → 条目名 16+100+200=316 > 240。
      // 不建磁盘目录：越界校验在 inventory 之前，条目从未被触碰（且转义后的目录名
      // 会超出 Linux 255 字节上限，真实磁盘上也不可能存在这种会话目录）。
      const longId = 'a:'.repeat(50) + 'a'.repeat(50)
      headers.push({ type: 'session', version: 1, id: longId, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: longId }), r)
      assert.equal(r.status, 400, `转义越界的 id 应 400，实际 ${r.status}`)
      // 未归档未移动——校验发生在动手之前
      assert.ok(!archived.has(longId), '不应产生任何归档副作用')
      headers.splice(headers.findIndex((x) => x.id === longId), 1)
    })

    await test('回收站条目路径穿越防护：entry=".." / "." / "audit.log" 全部拒绝', async () => {
      // 先删一个会话制造回收站内容，确保攻击发生时目标确实存在
      await createSession('session-cccc4444-0000-4000-8000-000000000004', cwdA, 100)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-cccc4444-0000-4000-8000-000000000004' }), rDel)
      assert.equal(rDel.status, 200)
      headers.splice(headers.findIndex((x) => x.id === 'session-cccc4444-0000-4000-8000-000000000004'), 1)

      for (const evil of ['..', '.', 'audit.log']) {
        for (const path of ['/purge', '/restore']) {
          const r = res()
          await routes.get(`${P}${path}`)(bodyReq('POST', `${P}${path}`, { entry: evil }), r)
          assert.equal(r.status, 400, `${path} entry=${evil} 应 400，实际 ${r.status}`)
        }
      }
      // 审计日志必须仍然存在（未被当作条目删除）
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('session-cccc4444'))
      // 清理该条目
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rT.body.items[0].entry }), res())
    })

    await test('畸形 JSON 请求体 → 400（而非 500）', async () => {
      const r = res()
      const badReq = {
        method: 'POST',
        url: `${P}/delete`,
        headers: { 'x-dsh-plugin': 'session-delete' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from('not-json{')
        },
      }
      await routes.get(`${P}/delete`)(badReq, r)
      assert.equal(r.status, 400)
      assert.equal(r.body.error.code, 'INVALID_BODY')
    })

    // --- 级联删除 / 孤儿标记 / 级联还原（issue #5） ---
    await test('级联删除（issue #5）：主会话连全体后代入回收站，运行中的跳过并上报', async () => {
      // 结构：root ─┬─ childA（空闲）── grandchild
      //              ├─ childB（运行中 → 跳过）
      //              └─ childC（空闲）
      const root = await createSession('session-casc0001-0000-4000-8000-0000000000aa', cwdA, 200)
      const childA = await createSession('casc-a-11111111-2222-4333-8444-5555555555a1', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const childB = await createSession('casc-b-22222222-3333-4444-8555-6666666666b2', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const childC = await createSession('casc-c-33333333-4444-5555-6666-7777777777c3', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const grand = await createSession('casc-g-44444444-5555-6666-7777-8888888888d4', cwdA, 64, { parentSession: childA.id, origin: 'subagent', delegationDepth: 2 })

      // preview / list 先看血缘暴露：后代清单 + subagents 计数（含传递）
      const rPrev = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${root.id}`), rPrev)
      assert.equal(rPrev.status, 200)
      assert.deepEqual(new Set(rPrev.body.descendants), new Set([childA.id, childB.id, childC.id, grand.id]), 'preview 应列出全体后代（含运行中的）')
      const rL = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rL)
      const rootRow = rL.body.sessions.find((s) => s.id === root.id)
      assert.equal(rootRow.subagents, 4, 'subagents 应为传递闭包计数')
      assert.equal(rootRow.orphan, false)
      const aRow = rL.body.sessions.find((s) => s.id === childA.id)
      assert.equal(aRow.subagents, 1)
      assert.equal(aRow.parentSession, root.id)

      running.set(childB.id, true)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.ok(r.body.entry, '根会话应入回收站')
      assert.deepEqual(
        new Set(r.body.cascade.deleted.map((d) => d.id)),
        new Set([childA.id, childC.id, grand.id]),
        '空闲后代（含孙代）应全部级联删除',
      )
      assert.deepEqual(r.body.cascade.skippedRunning, [childB.id], '运行中的后代应跳过并上报')
      assert.deepEqual(r.body.cascade.failed, [])

      // 磁盘：四个目录已移走；运行中的 childB 保留
      for (const id of [root.id, childA.id, childC.id, grand.id]) {
        assert.ok(!(await stat(join(sessionsRoot, slug(cwdA), segOf(id))).then(() => true, () => false)), `${id} 目录应已移走`)
      }
      assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(childB.id))).then(() => true, () => false), '运行中的子会话应保留')

      // 审计：每个子会话一行 delete（带 cascadeOf）+ 一行汇总
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      for (const id of [childA.id, childC.id, grand.id]) {
        const line = lines.find((l) => l.action === 'delete' && l.id === id)
        assert.ok(line, `${id} 应有自己的 delete 审计行`)
        assert.equal(line.cascadeOf, root.id, '子会话审计行应带 cascadeOf')
      }
      const summary = lines.find((l) => l.action === 'delete-cascade' && l.root === root.id)
      assert.ok(summary, '应有 delete-cascade 汇总审计行')
      assert.deepEqual(new Set(summary.deleted), new Set([childA.id, childC.id, grand.id]))
      assert.deepEqual(summary.skippedRunning, [childB.id])

      // meta.json 血缘入站；回收站清单暴露 origin/cascadeOf
      const entry = r.body.cascade.deleted.find((d) => d.id === childA.id).entry
      const meta = JSON.parse(await readFile(join(home, 'trash', 'sessions', entry, 'meta.json'), 'utf8'))
      assert.equal(meta.cascadeOf, root.id)
      assert.equal(meta.origin, 'subagent')
      assert.equal(meta.parentSession, root.id)
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      const item = rT.body.items.find((i) => i.entry === entry)
      assert.equal(item.origin, 'subagent')
      assert.equal(item.cascadeOf, root.id)

      for (const id of [root.id, childA.id, childC.id, grand.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      running.delete(childB.id)
    })

    await test('cascade:false 只删根会话；父消失后子会话标记为孤儿（issue #5）', async () => {
      const root = await createSession('session-casc0002-0000-4000-8000-0000000000ab', cwdA, 64)
      const child = await createSession('casc-o-55555555-6666-4777-8888-9999999999e5', cwdA, 64, { parentSession: root.id, origin: 'subagent' })

      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id, cascade: false }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.deepEqual(r.body.cascade.deleted, [])
      assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(child.id))).then(() => true, () => false), 'cascade:false 时子会话应保留')
      headers.splice(headers.findIndex((x) => x.id === root.id), 1)

      // 子会话成为孤儿：orphan 标记暴露，供 UI 过滤清理
      const rL = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rL)
      const row = rL.body.sessions.find((s) => s.id === child.id)
      assert.equal(row.orphan, true, '父会话不在磁盘后子会话应标记为孤儿')
      assert.equal(row.subagents, 0)

      // 收尾：删孤儿 + 清空回收站；purge-all 审计应带上全部条目 id（issue #5 第 3 点）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: child.id }), rDel)
      headers.splice(headers.findIndex((x) => x.id === child.id), 1)
      const rP = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), rP)
      assert.equal(rP.status, 200)
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      // audit.log 是追加式：历史测试也写过 purge-all，取最后一条（本次）
      const purgeLine = lines.filter((l) => l.action === 'purge-all').at(-1)
      assert.ok(purgeLine.ids.includes(root.id) && purgeLine.ids.includes(child.id), 'purge-all 审计应记录被清条目的 id')
    })

    await test('级联还原（issue #5）：还原主会话时随删的子会话一并归位', async () => {
      const root = await createSession('session-casc0003-0000-4000-8000-0000000000ac', cwdA, 64)
      const c1 = await createSession('casc-r1-66666666-7777-4888-9999-aaaaaaaaaaf6', cwdA, 64, { parentSession: root.id, origin: 'subagent' })
      const c2 = await createSession('casc-r2-77777777-8888-4999-aaaa-bbbbbbbbbbf7', cwdA, 64, { parentSession: root.id, origin: 'subagent' })

      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), rDel)
      assert.equal(rDel.status, 200)
      for (const id of [root.id, c1.id, c2.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      assert.equal(rT.body.items.filter((i) => i.cascadeOf === root.id).length, 2, '回收站应有两条带 cascadeOf 的子会话')
      const rootEntry = rT.body.items.find((i) => i.id === root.id).entry

      // 文件已归位（模拟真实持久化 list() 重新可见），再触发还原
      headers.push({ type: 'session', version: 1, id: root.id, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      headers.push({ type: 'session', version: 1, id: c1.id, createdAt: Date.now(), delegationDepth: 1, cwd: cwdA, parentSession: root.id, origin: 'subagent' })
      headers.push({ type: 'session', version: 1, id: c2.id, createdAt: Date.now(), delegationDepth: 1, cwd: cwdA, parentSession: root.id, origin: 'subagent' })
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: rootEntry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.deepEqual(new Set(r.body.cascadeRestored), new Set([c1.id, c2.id]), '随删的子会话应一并还原')

      for (const id of [root.id, c1.id, c2.id]) {
        assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(id), 'session.jsonl.zstd')).then(() => true, () => false), `${id} 应已归位`)
      }
      const rT2 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT2)
      assert.equal(rT2.body.items.filter((i) => i.cascadeOf === root.id).length, 0, '子会话条目应随之离站')
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      assert.ok(lines.some((l) => l.action === 'restore-cascade' && l.root === root.id), '应有 restore-cascade 审计行')

      // 收尾：重新删掉三个会话并清空回收站，不影响后续用例
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), rDel2)
      for (const id of [root.id, c1.id, c2.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), res())
    })

    await test('旧版回退：registry 无内部状态机 → 501 + 还原保留归档态', async () => {
      const reg = ctx.workspaceRegistry
      const internals = { enqueueOperation: reg.enqueueOperation, requireState: reg.requireState, setState: reg.setState }
      delete reg.enqueueOperation
      delete reg.requireState
      delete reg.setState

      const rList = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rList)
      assert.equal(rList.body.unarchiveSupported, false, '/list 应上报能力缺失')

      const rUn = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: 'session-dddd5555-0000-4000-8000-000000000005' }), rUn)
      assert.equal(rUn.status, 501)
      assert.equal(rUn.body.error.code, 'UNSUPPORTED')

      // 该模式下回收站还原回到旧行为（文件还原、归档态保留），客户端据此提示离线步骤
      await createSession('session-dddd5555-0000-4000-8000-000000000005', cwdA, 64)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-dddd5555-0000-4000-8000-000000000005' }), rDel)
      assert.equal(rDel.status, 200)
      assert.ok(
        archived.has('session-dddd5555-0000-4000-8000-000000000005'),
        '旧版无状态机时 delete 仍会留下 archivedSessionIds（无法在线清 ghost）',
      )
      headers.splice(headers.findIndex((x) => x.id === 'session-dddd5555-0000-4000-8000-000000000005'), 1)
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const rRestore = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: r0.body.items.at(-1).entry }), rRestore)
      assert.equal(rRestore.status, 200, JSON.stringify(rRestore.body))
      assert.equal(rRestore.body.stillArchived, true, '无内部状态机时还原应保留归档态')

      Object.assign(reg, internals) // 恢复内部方法，不影响已完成的断言
    })

    // --- 最近活动时间：取日志文件 mtime（目录 mtime 不随原地追加变化） ---
    await test('最近活动时间取日志文件 mtime：目录 mtime 停在旧时间也跟随日志更新', async () => {
      const id = 'session-mtime001-0000-4000-8000-0000000000e1'
      await createSession(id, cwdA, 64)
      const dir = join(sessionsRoot, slug(cwdA), segOf(id))
      const logFile = join(dir, 'session.jsonl.zstd')
      // 目录 mtime 停在 2020 年：模拟「session.lock 常驻、日志只原地追加」的长期会话
      const old = new Date('2020-01-01T00:00:00Z')
      await utimes(dir, old, old)
      const st0 = await stat(logFile)
      assert.ok(st0.mtimeMs - old.getTime() > 86400000, '前置：日志应远比目录新')
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      const row = r.body.sessions.find((s) => s.id === id)
      assert.ok(Math.abs(row.mtimeMs - st0.mtimeMs) < 2, `mtimeMs 应等于日志 mtime，实际 ${row.mtimeMs} / 日志 ${st0.mtimeMs}`)

      // 追加日志（不新建/删除文件，目录 mtime 不变）：记录缓存按日志 mtime:size 失效
      await appendFile(logFile, 'y'.repeat(16))
      const st1 = await stat(logFile)
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      const row2 = r2.body.sessions.find((s) => s.id === id)
      assert.ok(Math.abs(row2.mtimeMs - st1.mtimeMs) < 2, '追加后 mtimeMs 应跟随日志文件')
      assert.equal(row2.sizeBytes, 80, '体积应随重新统计更新')
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      await rm(dir, { recursive: true, force: true })
    })

    // --- 请求准入：复用 DSH 官方的 Host/Origin 围栏 + 浏览器认证 ---
    await test('路由经 DSH 官方准入（connection.requestRejection）：403/401/抛错均不进 handler，放行后仍查自定义头', async () => {
      const seen = []
      const warnings = []
      const connection = {
        // 与真实 HostConnectionService.requestRejection 同形：返回 401/403 或 undefined
        requestRejection: (req) => {
          const mark = req.headers['x-test-mark'] ?? 'ok'
          seen.push(mark)
          if (mark === 'throw') throw new Error('boom')
          if (mark === 'rebound') return 403
          if (mark === 'anon') return 401
          return undefined
        },
      }
      const routes2 = new Map()
      const ctx2 = {
        ...ctx,
        logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
        get: (name) => (name === 'connection' ? connection : ctx.get(name)),
        webServer: { register: (route) => routes2.set(route.path, route.handler) },
      }
      apply(ctx2)
      const call = async (method, path, obj, { mark, withHeader = true } = {}) => {
        const req = bodyReq(method, path, obj, withHeader)
        if (mark !== undefined) req.headers['x-test-mark'] = mark
        const r = res()
        await routes2.get(path)(req, r)
        return r
      }
      // 不存在于清单的 id：若准入没拦住，结果会是 404 而不是 403——测试可见且不会误删
      const ghost = 'session-zzzz9999-0000-4000-8000-000000000009'

      // 未通过 Host/Origin 围栏（如 DNS rebinding）→ 403，handler 不执行
      const r403 = await call('POST', `${P}/delete`, { id: ghost }, { mark: 'rebound' })
      assert.equal(r403.status, 403)
      assert.equal(r403.body.error.code, 'FORBIDDEN')
      // 未通过浏览器认证 → 401（GET 同样要求认证，与官方 /api 一致）
      const r401 = await call('GET', `${P}/trash`, null, { mark: 'anon' })
      assert.equal(r401.status, 401)
      assert.equal(r401.body.error.code, 'UNAUTHORIZED')
      // 准入检查自身抛错 → 500：删除接口宁可失败也不放行；细节进日志、不回给客户端
      const r500 = await call('GET', `${P}/trash`, null, { mark: 'throw' })
      assert.equal(r500.status, 500)
      assert.equal(r500.body.error.code, 'ADMISSION_FAILED')
      assert.ok(!String(r500.body.error.message).includes('boom'), '内部异常细节不回给客户端')
      assert.ok(warnings.some((w) => w.includes('boom')), '内部异常细节应进宿主日志')
      // 放行：GET 正常；POST 仍要求自定义头（第二道防线保留）
      const rOk = await call('GET', `${P}/trash`)
      assert.equal(rOk.status, 200)
      const rNoHdr = await call('POST', `${P}/purge`, { entry: 'no-such-entry' }, { withHeader: false })
      assert.equal(rNoHdr.status, 403)
      assert.ok(String(rNoHdr.body.error.message).includes('x-dsh-plugin'), '应是自定义头缺失的 403，而非准入失败')
      assert.deepEqual(seen, ['rebound', 'anon', 'throw', 'ok', 'ok'])
    })

    await test('旧版宿主（无 connection 服务）：维持「仅自定义头」的旧行为', async () => {
      // 基础 ctx 的 get() 不认识 'connection' → 准入跳过；本套件其余用例都走这条路径
      const rGet = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rGet)
      assert.equal(rGet.status, 200)
      const rPost = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: 'no-such-entry' }, false), rPost)
      assert.equal(rPost.status, 403)
      assert.ok(String(rPost.body.error.message).includes('x-dsh-plugin'))
    })

    await test('准入回退分支：服务缺失只告警一次并回退；未知返回值 / 查找抛错一律拒绝', async () => {
      const warnings = []
      // 先让日志器抛错：旧宿主的回退告警失败不能影响放行，也不能把回退变成 500
      let warnThrows = true
      // mode：missing（无 connection 服务）| no-method（服务在但没有 requestRejection）| throw（查找抛错）| unknown | null
      let mode = 'missing'
      const connection = { requestRejection: () => (mode === 'unknown' ? 418 : null) }
      const routes3 = new Map()
      const ctx3 = {
        ...ctx,
        logger: {
          warn: (...args) => {
            warnings.push(args.map(String).join(' '))
            if (warnThrows) throw new Error('logger broken')
          },
        },
        get: (name) => {
          if (name !== 'connection') return ctx.get(name)
          if (mode === 'throw') throw new Error('lookup exploded')
          if (mode === 'missing') return undefined
          if (mode === 'no-method') return {}
          return connection
        },
        webServer: { register: (route) => routes3.set(route.path, route.handler) },
      }
      apply(ctx3)
      const callTrash = async () => {
        const r = res()
        await routes3.get(`${P}/trash`)(get(`${P}/trash`), r)
        return r
      }
      // 旧版宿主：没有 connection 服务 → 放行到原有检查；只告警一次，告警抛错也不影响放行
      assert.equal((await callTrash()).status, 200)
      assert.equal((await callTrash()).status, 200, '告警失败后的第二个请求行为应一致')
      assert.equal(warnings.length, 1, '服务缺失只应告警一次')
      assert.ok(warnings[0].includes('requestRejection'))
      warnThrows = false
      // 服务在但没有 requestRejection 方法：同样回退，不重复告警
      mode = 'no-method'
      assert.equal((await callTrash()).status, 200)
      assert.equal(warnings.length, 1)
      // 查找服务本身抛错：拒绝
      mode = 'throw'
      const rThrow = await callTrash()
      assert.equal(rThrow.status, 500)
      assert.equal(rThrow.body.error.code, 'ADMISSION_FAILED')
      // 契约（401 | 403 | undefined）之外的返回值：一律视为检查失败，不放行
      for (mode of ['unknown', 'null']) {
        const r = await callTrash()
        assert.equal(r.status, 500, `mode=${mode}`)
        assert.equal(r.body.error.code, 'ADMISSION_FAILED', `mode=${mode}`)
      }
      assert.ok(warnings.some((w) => w.includes('418')), '未知返回值应进宿主日志')
    })

    await test('收尾：各次 apply 触发的 boot reconcile 已落定（无残留 ghost）', async () => {
      // apply 尾部的 boot reconcile 是 fire-and-forget。等它把归档集里「既不在清单、
      // 也不在运行/打开中」的 ghost 清完（或超时），再让套件清理临时目录——
      // 否则它可能与 rm(home) 抢写 audit.log。
      const hasGhost = () =>
        [...archived].some((id) => !headers.some((h) => h.id === id) && !running.has(id) && !liveIdle.has(id))
      const deadline = Date.now() + 2000
      while (hasGhost() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
      assert.ok(!hasGhost(), 'boot reconcile 应在超时前清完 ghost')
      // 没有 ghost 时上面的循环不会等待，而后台 reconcile 仍可能在收尾（例如 trailing 的
      // 审计写入）：再让出若干轮事件循环，给它们落定的机会。
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
      await new Promise((r) => setTimeout(r, 50))
    })

    await rm(home, { recursive: true, force: true })
    done()
  })()
})()
