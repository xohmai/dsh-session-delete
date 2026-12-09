/**
 * Client 半 SSR 渲染冒烟测试。
 *
 * 用 DSH 自带的 react/react-dom（18.3.1）对组件做 renderToString 验证，
 * 复现「设置页右侧一片空白」一类的渲染期异常——render 期抛错在生产环境
 * 会被槽位错误边界渲染成空 div（data-slot-error），现象即空白。
 *
 * 运行：node test/render.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Resolve react / react-dom from the local DSH install without hard-coding a
 * single node_modules layout. Newer DSH trees keep react at the top level but
 * nest react-dom under a client UI package, and Windows / local wrappers do not
 * share the Linux global path used by earlier smoke harnesses.
 */
function resolveReact() {
  const requireHere = createRequire(import.meta.url)
  const anchors = [
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-trajectory/package.json',
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/react/package.json',
    '/usr/lib/node_modules/@deepseek-ai/dsh/package.json',
    join(dirname(fileURLToPath(import.meta.url)), '../package.json'),
  ]
  const errors = []
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue
    try {
      const req = createRequire(anchor)
      return {
        React: req('react'),
        renderToString: req('react-dom/server').renderToString,
      }
    } catch (error) {
      errors.push(`${anchor}: ${error.message.split('\n')[0]}`)
    }
  }
  try {
    return {
      React: requireHere('react'),
      renderToString: requireHere('react-dom/server').renderToString,
    }
  } catch (error) {
    errors.push(`import.meta.url: ${error.message.split('\n')[0]}`)
  }
  throw new Error(`Unable to resolve react/react-dom for render smoke.\n${errors.join('\n')}`)
}

const { React, renderToString } = resolveReact()

// ---- 桩 __ModuleLoader__ 捕获 client.js 的 factory ----
let def = null
global.window = {
  __ModuleLoader__: { load: (d) => (def = d) },
}
const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
new Function(src)() // 执行 window.__ModuleLoader__.load(...)
assert.ok(def, 'client.js 未通过 __ModuleLoader__.load 注册')

const mod = def.factory((name) => {
  if (name === 'react') return React
  throw new Error(`未预期的 require: ${name}`)
})
const { SettingsPage, ArchiveSettingsSection } = mod
assert.ok(typeof SettingsPage === 'function')
assert.ok(typeof ArchiveSettingsSection === 'function')

const h = React.createElement

// ---- 桩 props：对齐 shell 真实传入（owner close + standard useSessions/useWorkspaces） ----
const useSessions = (sel) => sel({ current: 'session-test-current', ids: [] })
const useWorkspaces = (sel) => sel({ items: [] })

const failed = []
const test = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch((e) => {
      failed.push(name)
      console.error(`  ✗ ${name}\n    ${e?.stack ?? e}`)
    })

// 宿主按解析到的清单包名识别浏览器模块，cordis.patch.yml 的 name 则决定 Loader
// 去解析哪个包——任何一处落后于 package.json，插件都会静默失效（不报错，只是不出现）。
await test('三处包名一致：模块 id 与 cordis.patch.yml 的 name 都等于 package.json 的 name', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').match(/^\s*name:\s*'?(.+?)'?\s*$/m)?.[1]
  assert.equal(def.id, pkg.name, 'client.js 的 __ModuleLoader__ id 必须等于 package.json 的 name')
  assert.equal(patch, pkg.name, 'cordis.patch.yml 的 name 必须等于 package.json 的 name')
})

await test('SettingsPage 默认 props 渲染（undefined props 不得抛错）', () => {
  const html = renderToString(h(SettingsPage))
  assert.ok(typeof html === 'string' && html.length > 100)
})

await test('SettingsPage 完整 props：SSR 显示空态（effect 不执行，list=null → 空态提示）', () => {
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'session-x' }))
  assert.ok(html.includes('归档会话'), 'nav 页签应存在')
})

await test('ArchiveSettingsSection（注册壳）完整 props 渲染', () => {
  const html = renderToString(h(ArchiveSettingsSection, { close: () => {}, useSessions, useWorkspaces }))
  assert.ok(html.includes('归档会话'), `应渲染页签，实际: ${html.slice(0, 200)}`)
})

await test('ArchiveSettingsSection 无 standard props（useSessions 缺失走 fallback）不抛错', () => {
  const html = renderToString(h(ArchiveSettingsSection, { close: () => {} }))
  assert.ok(html.length > 0)
})

// ---- 有数据分支（经 initial* 注入；SSR 不跑 effect，注入数据即首帧状态） ----
// 回归背景：状态重命名（loading → listLoading）漏改页脚一处引用，ReferenceError
// 只在「列表非空」路径执行，空态测试测不到，用户点开页签才爆。
const mkSession = (over = {}) => ({
  id: 'session-test-0001', cwd: '/tmp/proj', createdAt: Date.now() - 86400000,
  origin: null, delegationDepth: 0, parentSession: null, subagents: 0, orphan: false,
  title: '测试会话', archived: true,
  live: false, running: false, sizeBytes: 4096, mtimeMs: Date.now() - 3600e3, ...over,
})

await test('归档页签有数据：行 + 页脚（全选/删除所选）+ 工具条全部渲染', () => {
  const list = [mkSession(), mkSession({ id: 'session-test-0002', title: '第二个', sizeBytes: 8192 })]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialList: list, initialWorkspaces: [] }))
  assert.ok(html.includes('测试会话'), '会话行标题')
  assert.ok(html.includes('第二个'), '第二行')
  assert.ok(html.includes('全选'), '页脚全选按钮（上次事故点）')
  assert.ok(html.includes('删除所选'), '页脚批量删除按钮')
  assert.ok(html.includes('还原</button>'), '行内还原按钮（在线解除归档）')
  assert.ok(html.includes('还原所选'), '页脚批量还原按钮')
  assert.ok(html.includes('立即回到侧栏'), '工具条在线还原提示')
  assert.ok(html.includes('2 个已归档会话'), '工具条统计')
  assert.ok(html.includes('确认删除') === false, '未武装时不应出现确认删除')
})

await test('归档页签（旧版 DSH 无在线解档）：无还原入口 + 保留离线提示', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialList: [mkSession()], initialWorkspaces: [],
    initialUnarchiveSupported: false,
  }))
  assert.ok(!html.includes('还原</button>'), '不应有行内还原按钮')
  assert.ok(!html.includes('还原所选'), '不应有批量还原按钮')
  assert.ok(html.includes('unhide'), '应保留离线 unhide 指引')
})

await test('全部会话页签有数据：分组头 + 行 + 搜索/过滤工具条', () => {
  const list = [
    mkSession({ id: 'session-test-0001', archived: false }),
    mkSession({ id: 'session-test-0002', archived: false, cwd: '/tmp/other', origin: 'subagent' }),
  ]
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'all', initialList: list,
    initialWorkspaces: [{ workspaceId: 'w1', title: 'proj', path: '/tmp/proj' }],
  }))
  assert.ok(html.includes('proj'), '工作区分组头（workspace 标题）')
  assert.ok(html.includes('子代理'), '子代理标记')
  assert.ok(html.includes('未归档'), '过滤按钮')
  assert.ok(html.includes('2 / 2'), '命中计数')
  // 复选框统一尺寸回归：2 会话行 + 2 分组头，每个都必须挂 .sd-check
  // （旧 bug：尺寸选择器只覆盖 .sd-row，分组头按默认 13px 渲染显得更小）
  assert.equal((html.match(/sd-check/g) ?? []).length, 4, '会话行与分组头的复选框都应挂 sd-check 类')
})

await test('全部会话页签：子会话计数 + 孤儿标记 + 孤儿过滤按钮（issue #5）', () => {
  const list = [
    mkSession({ id: 'session-test-0001', archived: false, subagents: 3 }),
    mkSession({ id: 'session-test-0002', archived: false, cwd: '/tmp/other', origin: 'subagent', orphan: true, parentSession: 'session-gone' }),
  ]
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'all', initialList: list,
    initialWorkspaces: [{ workspaceId: 'w1', title: 'proj', path: '/tmp/proj' }],
  }))
  assert.ok(html.includes('子会话 ×3'), '后代计数标记（删除将连带）')
  assert.ok(html.includes('孤儿 (1)'), '孤儿过滤按钮（仅存在孤儿时出现）')
  assert.ok(html.includes('>孤儿</span>'), '孤儿行标记')
})

await test('回收站页签有数据：名称 + 多选 + 批量按钮 + 底部清空栏', () => {
  const trash = [
    { entry: '20260801-000000-session-test-0001', id: 'session-test-0001', title: '被删的会话', cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 4096 },
    { entry: '20260801-000100-session-test-0002', id: 'session-test-0002', title: null, cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 1024 },
  ]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrash: trash }))
  assert.ok(html.includes('被删的会话'), '有标题的条目应显示会话名')
  assert.ok(html.includes('session-test-0002'), '无标题条目回退显示 id')
  assert.ok(html.includes('还原'), '单条还原按钮')
  assert.ok(html.includes('彻底删除'), '单条彻底删除按钮')
  assert.ok(html.includes('还原所选'), '批量还原按钮')
  assert.ok(html.includes('彻底删除所选'), '批量彻底删除按钮')
  assert.ok(html.includes('全选'), '全选按钮')
  assert.ok(html.includes('清空回收站'), '底部清空栏')
  assert.ok(html.includes('type="checkbox"'), '回收站行应有复选框（多选）')
})

await test('回收站：子代理条目带「子代理」标记（issue #5）', () => {
  const trash = [
    { entry: '20260801-000000-casc-r1', id: 'casc-r1', title: '随主会话删除的子代理', cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 64, origin: 'subagent', cascadeOf: 'session-root' },
  ]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrash: trash }))
  assert.ok(html.includes('>子代理</span>'), '回收站的子代理条目应有标记')
  assert.ok(html.includes('随主会话删除的子代理'), '条目标题')
})

await test('首次加载：居中过渡动画 + 流式进度计数（已加载 N / M）', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x',
    initialListLoading: true, initialListProgress: { count: 2, total: 5 },
  }))
  assert.ok(html.includes('sd-spin'), '居中 spinner 应存在')
  assert.ok(html.includes('正在读取会话数据'), '主文案')
  assert.ok(html.includes('已加载 2 / 5 个会话'), '流式进度计数（count/total）')
  // 居中布局：容器应为 flex 列 + 主轴/交叉轴居中 + 撑满滚动区高度
  assert.ok(html.includes('justify-content:center'), '垂直居中')
  assert.ok(html.includes('align-items:center'), '水平居中')
  assert.ok(html.includes('height:100%'), '撑满滚动区以实现垂直居中')
  assert.ok(!html.includes('加载中…'), '旧的左上角小字加载文案应已移除')
})

await test('回收站首次加载：居中动画（无计数）', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'trash', initialTrashLoading: true,
  }))
  assert.ok(html.includes('正在读取回收站'), '回收站加载文案')
  assert.ok(html.includes('justify-content:center'), '居中')
  assert.ok(!html.includes('个会话'), '回收站是毫秒级接口，不显示计数')
})

// ---- 注册壳：settings.section + 官方导航图标槽（宿主按相同 id 匹配才渲染） ----
await test('apply 注册两个槽位：图标 id 与 settings.section 一致；不再依赖 MutationObserver', async () => {
  const injected = []
  const registered = []
  // apply 会往 document.head 挂一份 <style>（随 effect 清理）；Node 下给个最小桩
  global.document = {
    createElement: () => ({ textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  try {
    mod.apply({
      effect(fn) {
        fn()
        return () => {}
      },
      slots: {
        inject: (key, callback) => {
          injected.push(key)
          callback() // 槽位已声明：inject 立即执行回调（未声明时宿主不会调用）
          return () => {}
        },
        register: (options, component) => {
          registered.push({ ...options, component })
          return () => {}
        },
      },
    })
  } finally {
    delete global.document
  }
  assert.deepEqual(injected, ['settings.section', 'settings.section.icon'], '主入口先注册，图标在后')
  const section = registered.find((r) => r.name === 'settings.section')
  const icon = registered.find((r) => r.name === 'settings.section.icon')
  assert.ok(section && icon, '两类贡献都应注册')
  assert.equal(icon.id, section.id, '图标 id 必须与 section id 一致，否则宿主不渲染')
  assert.equal(section.label(), '归档会话', 'section 的 label 不受影响')
  const html = renderToString(h(icon.component, { size: 16 }))
  assert.ok(html.startsWith('<svg'), `图标应是 svg，实际: ${html.slice(0, 80)}`)
  assert.ok(html.includes('viewBox="0 0 16 16"') && html.includes('width="16"') && html.includes('height="16"'), '16 的 viewBox，按宿主给的 size 渲染')
  assert.ok(html.includes('stroke-width="1.3"'), '与宿主 medium 档图标同粗细')
  assert.ok(!html.includes('stroke-linecap'), '与宿主图标一致：默认平头端点')
  assert.equal((html.match(/<path /g) || []).length, 5, '官方 trash-outline 是 5 段 path')
  assert.equal((html.match(/stroke="currentColor"/g) || []).length, 5, '每段 path 都用 currentColor')
  assert.ok(html.includes('aria-hidden="true"'), '装饰性图标应对读屏隐藏')
  assert.ok(!html.includes('<text') && !html.includes('style='), '不含文本，也不带内联 style（与宿主图标一致）')
  // 源码里不应再有改宿主 DOM 的 hack（只查实际用法，注释里提及不算）
  assert.ok(!/new MutationObserver|typeof MutationObserver/.test(src), '不应再使用 MutationObserver')
  assert.ok(!src.includes('data-sd-nav'), '不应再给宿主导航按钮打 data-sd-nav 标记')
})

await test('图标注册失败不影响主入口：section 仍注册，降级为默认图标并告警', async () => {
  const registered = []
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  global.document = {
    createElement: () => ({ textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  try {
    mod.apply({
      effect(fn) {
        fn()
        return () => {}
      },
      slots: {
        inject: (key, callback) => callback(),
        register: (options, component) => {
          if (options.name === 'settings.section.icon') throw new Error('slot entry crashed')
          registered.push(options.name, component)
          return () => {}
        },
      },
    })
  } finally {
    console.warn = originalWarn
    delete global.document
  }
  assert.deepEqual(registered, ['settings.section', mod.ArchiveSettingsSection], 'section 必须照常注册')
  assert.equal(warnings.length, 1, '应恰好告警一次')
  assert.ok(warnings[0].includes('导航图标注册失败') && warnings[0].includes('slot entry crashed'), warnings[0])
})

// ---- 首次加载失败态：不能显示成「没有会话」 ----
await test('首次加载失败：失败态 + 重试，不显示空态文案，错误只出现一次', () => {
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialListError: 'DSH 登录已失效' }))
  assert.ok(html.includes('会话清单加载失败'), '失败态标题')
  assert.ok(html.includes('DSH 登录已失效'), '显示错误原因')
  assert.ok(html.includes('重试'), '重试按钮')
  assert.ok(!html.includes('没有已归档的会话'), '不应显示空态文案')
  assert.equal(html.split('DSH 登录已失效').length - 1, 1, '错误原因只出现一次（顶部不再重复）')

  const all = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'all', initialListError: 'boom' }))
  assert.ok(all.includes('会话清单加载失败') && !all.includes('没有可列出的会话'), '「全部会话」页签同理')

  const trash = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrashError: 'boom' }))
  assert.ok(trash.includes('回收站加载失败') && !trash.includes('回收站为空'), '回收站页签同理')
})

await test('已有数据时刷新失败：顶部错误行保留，列表照常渲染', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialList: [mkSession()], initialWorkspaces: [], initialListError: '刷新失败',
  }))
  assert.ok(html.includes('刷新失败'), '顶部错误行')
  assert.ok(!html.includes('会话清单加载失败'), '已有数据时不走首次失败态')
  assert.ok(html.includes('class="sd-row'), '列表照常渲染')
})

if (failed.length) {
  console.error(`\nFAILED: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('\n渲染冒烟全部通过')
