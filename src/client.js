/**
 * dsh-session-delete — Client half.
 *
 * 手写 __ModuleLoader__ 包壳（与 tsdown 产物同构），零构建步骤。
 * 槽位：
 *   settings.section  设置页「归档会话」管理页（唯一入口）：
 *     · 归档会话（默认页签）—— 已归档会话清单：在线还原（解除归档，侧栏
 *       原分组立即可见）+ 单条删除（两步确认）+ 多选批量
 *     · 全部会话 —— 按工作区分组的全量清单，搜索/过滤/批量删除
 *     · 回收站 —— 按名称识别被删会话，多选批量还原 / 彻底删除 / 一键清空
 *   settings.section.icon  上面这一行的导航图标（id 相同即匹配；旧版 DSH 未声明
 *     该槽时不渲染，回退宿主默认图标）
 *
 * 数据全部来自本机 Host API（/api/session-delete/*）；删除当前打开的会话后
 * 经 workspaces.startSession() 切到同工作区空白会话，UI 不悬空。
 */
// 模块 id 必须等于 package.json 的 name：宿主按解析到的清单包名识别浏览器模块。
window.__ModuleLoader__.load({
  id: '@xohmai/dsh-session-delete',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const PREFIX = '/api/session-delete'
    const HDR = 'x-dsh-plugin'

    // ---------- 交互样式（注入 <style>，随插件停止移除） ----------
    const CSS = `
      @keyframes sdFade { from { opacity: 0; transform: translateY(2px) } to { opacity: 1; transform: translateY(0) } }
      @keyframes sdSpin { to { transform: rotate(360deg) } }
      .sd-fade { animation: sdFade .18s ease-out both }
      .sd-btn { transition: background .15s ease, border-color .15s ease, color .15s ease, transform .1s ease, opacity .15s ease }
      .sd-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); border-color: var(--dsw-alias-border-l2) }
      .sd-btn:active:not(:disabled) { transform: scale(.96) }
      .sd-btn:disabled { opacity: .55; cursor: default }
      .sd-spin { display: inline-block; animation: sdSpin .8s linear infinite }
      /* 列表行：行间真实间距让相邻的选中背景彼此分开；选中/悬停样式统一在类里，
       * 避免 inline style 压掉 :hover（选中行悬停加深的反馈不能丢）。 */
      .sd-row { border-radius: 6px; margin-bottom: 3px; transition: background .14s ease, box-shadow .14s ease }
      .sd-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 6%, transparent) }
      /* 选中态三件套：品牌色底 + 3px 左侧强调条 + 1px 内描边——描边让选中行
       * 在密集列表里「浮」出来，与仅变灰的悬停态拉开层级；切换有 0.14s 过渡。 */
      .sd-row.sd-sel {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
        box-shadow:
          inset 3px 0 0 var(--dsw-alias-brand-primary),
          inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent);
      }
      .sd-row.sd-sel:hover {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);
      }
      /* 复选框统一 14px：会话行/分组头/回收站行三处共用 .sd-check 类——
       * 尺寸规则挂在类上而非位置派生选择器上，分组头（非 .sd-row）不会漏；
       * 默认 13px 与显式 14px 混用正是「分组的选择框看起来更小」的原因。 */
      .sd-check { width: 14px; height: 14px; flex: none }
      /* 工作区分组头：标签化（小一号/加粗/次要色），吸顶 + 底部分隔线——
       * 长列表滚动时分组归属始终可见；与 13px/常规/主色的会话行形成清晰层级。 */
      .sd-grouphd {
        position: sticky;
        top: 0;
        z-index: 1;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 6px 5px 10px;
        margin-top: 8px;
        border-bottom: 1px solid var(--dsw-alias-border-l1);
        background: var(--dsw-alias-bg-layer-2);
        cursor: pointer;
      }
      .sd-grouphd:first-child { margin-top: 0 }
      .sd-grouphd:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 5%, transparent) }
      /*
       * 滚动让渡：官方设置面板把 section 内容放进 .options 容器（overflow-y:auto、
       * 普通 block）——按设计各 section 整体长高、容器滚动，tab 栏会跟着滚走。
       * 本页激活时（slot 锚点的直接子元素是 .sd-page）把该容器变成有界 flex 列并
       * 关掉自身滚动，让页面内部的列表区接管滚动、头部区固定。
       * 选择器只用结构（data-slot 锚点 + 类名），不依赖官方 CSS-module 哈希类名。
       */
      div:has(> [data-slot="settings.section"] > .sd-page) {
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      @media (prefers-reduced-motion: reduce) {
        .sd-fade, .sd-spin { animation: none !important }
        .sd-btn, .sd-row { transition: none !important }
      }
    `

    const T = {
      bg: 'var(--dsw-alias-bg-layer-2)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      label: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
    }

    // ---------- workspaces 客户端服务（apply 时注入） ----------
    let workspacesService = null
    // 插件 client ctx（apply 时记录）：用于删除/还原后刷新宿主会话列表 store。
    let clientCtx = null

    /**
     * 让操作方客户端的 list store 重拉 session.list 基线。
     * 删除冷会话后宿主不发任何帧，本客户端 store 里的残留行只能靠基线重拉
     * 剪掉（mergeOrderedBaseline 会移除基线中不存在的 id）——不刷新的话行虽
     * 被归档隐藏，却仍留在内存里。refresh 不在 ISessions 类型化接口上（具体
     * 类 SessionRuntime 的方法），故惰性解析 + 能力探测，失败静默。
     */
    function refreshClientSessionList() {
      try {
        const s = clientCtx?.sessions ?? clientCtx?.get?.('sessions')
        s?.refresh?.()?.catch?.(() => {})
      } catch {
        /* 能力缺失时跳过：归档隐藏本身已保证已删会话不复活 */
      }
    }

    // ---------- 本机 API ----------
    async function api(path, options) {
      const res = await fetch(path, options)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { data })
      return data
    }
    function post(path, body) {
      return api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [HDR]: 'session-delete' },
        body: JSON.stringify(body ?? {}),
      })
    }

    // ---------- 批量删除（返回统计与成功 id；命中当前会话时自动切走） ----------
    /**
     * 级联感知（issue #5）：服务端默认连带删除所选会话的全部子代理子会话。
     * - 已随某次级联删除的 id 记入 handled：同批后续显式命中时按已删跳过，
     *   不再对已消失的会话发无谓请求（否则整批被 404 计成失败）；
     * - cascaded / skippedRunning 汇总进返回值，供通知展示。
     */
    async function deleteMany(ids, currentId, onProgress) {
      let ok = 0
      let failed = 0
      let cascaded = 0
      let message = null
      const okIds = []
      const skippedRunning = []
      const handled = new Set()
      let deletedCurrent = false
      const countId = (id) => {
        okIds.push(id)
        if (id === currentId) deletedCurrent = true
      }
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        if (handled.has(id)) {
          ok += 1
          countId(id)
          if (onProgress) onProgress(i + 1, ids.length)
          continue
        }
        try {
          const r = await post(`${PREFIX}/delete`, { id })
          ok += 1
          countId(id)
          const casc = r?.cascade ?? {}
          for (const c of casc.deleted ?? []) {
            handled.add(c.id)
            countId(c.id)
          }
          cascaded += (casc.deleted ?? []).length
          skippedRunning.push(...(casc.skippedRunning ?? []))
        } catch (e) {
          failed += 1
          if (message === null) message = `${shortId(id)}：${e?.message ?? e}`
        }
        if (onProgress) onProgress(i + 1, ids.length)
      }
      if (deletedCurrent && workspacesService) {
        try {
          workspacesService.startSession()
        } catch {}
      }
      return { ok, failed, message, okIds, cascaded, skippedRunning }
    }

    // ---------- 格式化 ----------
    function fmtSize(b) {
      if (b == null) return '—'
      if (b < 1024) return `${b} B`
      if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`
      if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`
      return `${(b / 1024 ** 3).toFixed(2)} GB`
    }
    function fmtAgo(ms) {
      if (!ms) return '—'
      const s = Math.floor((Date.now() - ms) / 1000)
      if (s < 60) return '刚刚'
      const m = Math.floor(s / 60)
      if (m < 60) return `${m} 分钟前`
      const hh = Math.floor(m / 60)
      if (hh < 48) return `${hh} 小时前`
      return `${Math.floor(hh / 24)} 天前`
    }
    function fmtDate(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    function shortId(id) {
      return String(id ?? '').replace(/^session-/, '').slice(0, 8)
    }

    // ---------- 样式片段 ----------
    const btnBase = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      padding: '4px 10px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: 'transparent',
      color: T.label,
      fontSize: 13,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    }
    const smallBtn = {
      ...btnBase,
      padding: '3px 9px',
      fontSize: 12,
    }
    const inputStyle = {
      padding: '4px 8px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: T.layer1,
      color: T.label,
      fontSize: 13,
      outline: 'none',
      minWidth: 0,
    }
    const tagStyle = (color) => ({
      fontSize: 11,
      color,
      border: `1px solid ${color}`,
      borderRadius: 4,
      padding: '0 4px',
      lineHeight: '15px',
      flexShrink: 0,
      opacity: 0.9,
    })
    /**
     * 统一操作反馈通知：状态点 + 标题 + 详情 + 关闭。
     * ok 6 秒自动消失；warn/err 常驻直到手动关闭或下一次操作。
     */
    function NoticeBanner({ notice, onClose }) {
      if (!notice) return null
      const color = notice.kind === 'err' ? T.err : notice.kind === 'warn' ? T.warn : T.ok
      return h(
        'div',
        {
          className: 'sd-fade',
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            margin: '10px 0 0',
            padding: '7px 10px',
            borderRadius: 8,
            flex: 'none',
            background: `color-mix(in srgb, ${color} 8%, transparent)`,
            border: `1px solid color-mix(in srgb, ${color} 30%, ${T.border})`,
          },
        },
        [
          h('span', { key: 'dot', style: { width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0, marginTop: 5 } }),
          h(
            'div',
            { key: 'body', style: { flex: 1, minWidth: 0 } },
            [
              h('div', { key: 't', style: { fontSize: 13, fontWeight: 600, color: T.label, lineHeight: '20px', wordBreak: 'break-word' } }, notice.title),
              notice.detail
                ? h('div', { key: 'd', style: { fontSize: 12, color: T.secondary, lineHeight: '18px', marginTop: 2, wordBreak: 'break-word' } }, notice.detail)
                : null,
            ].filter(Boolean),
          ),
          h(
            'button',
            {
              key: 'x',
              className: 'sd-btn',
              onClick: onClose,
              title: '关闭',
              style: { border: 'none', background: 'transparent', color: T.secondary, cursor: 'pointer', padding: '0 2px', fontSize: 12, lineHeight: '18px', flexShrink: 0 },
            },
            '✕',
          ),
        ],
      )
    }

    /** 单条两步确认删除按钮：第一次点击武装（变红），4 秒内再点执行。 */
    function ArmDeleteButton({ armed, onArm, onFire, busy, label = '删除', hint }) {
      return h(
        'button',
        {
          className: 'sd-btn',
          style: {
            ...smallBtn,
            background: armed ? T.err : 'transparent',
            borderColor: armed ? T.err : T.border,
            color: armed ? '#fff' : T.label,
            fontWeight: armed ? 600 : 400,
          },
          disabled: busy,
          title: hint,
          onClick: armed ? onFire : onArm,
        },
        armed ? '确认删除' : label,
      )
    }

    // =========================================================================
    // 设置页
    // =========================================================================
    function SettingsPage(props) {
      const currentId = props?.currentId

      // 可选 initial* 用于测试注入（生产恒为 undefined → 走 fetch 加载），
      // 让渲染测试能确定性覆盖「有数据」的分支（页脚/行/分组头等）。
      const [tab, setTab] = useState(props?.initialTab ?? 'archived') // archived | all | trash
      const [list, setList] = useState(props?.initialList ?? null)
      const [workspaces, setWorkspaces] = useState(props?.initialWorkspaces ?? [])
      const [trash, setTrash] = useState(props?.initialTrash ?? null)
      // 按数据域独立的加载/错误状态：回收站后台刷新不会干扰会话页签的按钮与错误提示
      const [listLoading, setListLoading] = useState(props?.initialListLoading ?? false)
      const [listError, setListError] = useState(props?.initialListError ?? null)
      // 流式清单进度：{ count, total }——count 为已到达的会话行数，total 来自
      // 首行 meta。仅首次加载（list === null）时展示，静默刷新不显示。
      const [listProgress, setListProgress] = useState(props?.initialListProgress ?? null)
      const [trashLoading, setTrashLoading] = useState(props?.initialTrashLoading ?? false)
      const [trashError, setTrashError] = useState(props?.initialTrashError ?? null)
      // 宿主 /list 上报的在线解除归档能力（registry 内部状态机可用性）；
      // 旧版 DSH 为 false：隐藏还原入口，保留离线 unhide 指引
      const [unarchiveSupported, setUnarchiveSupported] = useState(props?.initialUnarchiveSupported ?? true)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('active') // active | archived | stale30 | all（仅 all 页签）
      const [selected, setSelected] = useState(new Set())
      const [busy, setBusy] = useState(false)
      const [progress, setProgress] = useState(null)
      const [notice, setNotice] = useState(null) // { kind: 'ok'|'warn'|'err', title, detail, at }
      const [arm, setArm] = useState(null) // 单条两步确认的目标（会话 id 或回收站条目名）
      const [purgeAllArmed, setPurgeAllArmed] = useState(false)

      // ok 类通知 6 秒自动消失（warn/err 常驻，直到手动关闭或下一次操作）
      useEffect(() => {
        if (!notice || notice.kind !== 'ok') return
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice?.at])

      /**
       * 流式拉取全量清单（/list-stream，NDJSON 逐行）：
       * 首行 meta 带 total（即时知道总量）与 workspaces；随后每算完一个会话推
       * 一行。行到达即更新计数（首次加载时居中动画显示「已加载 N / M」），
       * 全部到齐后客户端按 mtimeMs 降序排序一次性渲染（与旧 /list 的服务端
       * 排序同序，避免流式期间行序闪跳）。已有数据时静默刷新：保留旧列表，
       * 仅右上角 ↻ 旋转。
       */
      async function loadList() {
        setListLoading(true)
        setListError(null)
        if (list === null) setListProgress({ count: 0, total: null })
        try {
          const resp = await fetch(`${PREFIX}/list-stream`)
          if (!resp.ok || !resp.body) {
            let message = `HTTP ${resp.status}`
            try {
              const data = await resp.json().catch(() => ({}))
              if (data?.error?.message) message = data.error.message
            } catch {
              /* 非 JSON 错误体保留 HTTP 状态码文案 */
            }
            throw new Error(message)
          }
          const rows = []
          const reader = resp.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (value) buf += decoder.decode(value, { stream: true })
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            for (const line of lines) {
              if (!line.trim()) continue
              const msg = JSON.parse(line)
              if (msg.type === 'meta') {
                setWorkspaces(msg.workspaces ?? [])
                setUnarchiveSupported(msg.unarchiveSupported === true)
                setListProgress((p) => ({ count: p?.count ?? 0, total: msg.total }))
              } else if (msg.type === 'session') {
                rows.push(msg.session)
                setListProgress((p) => ({ count: rows.length, total: p?.total ?? null }))
              } else if (msg.type === 'error') {
                throw new Error(String(msg.message ?? '流式加载失败'))
              }
              // 'done'：循环自然结束，无需处理
            }
            if (done) break
          }
          rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
          setList(rows)
        } catch (e) {
          setListError(String(e?.message ?? e))
        } finally {
          setListLoading(false)
          setListProgress(null)
        }
      }
      async function loadTrash() {
        setTrashLoading(true)
        setTrashError(null)
        try {
          const data = await api(`${PREFIX}/trash`)
          setTrash(data.items ?? [])
        } catch (e) {
          setTrashError(String(e?.message ?? e))
        } finally {
          setTrashLoading(false)
        }
      }

      useEffect(() => {
        setNotice(null)
        setArm(null)
        setSelected(new Set())
        // 仅首次（数据为 null）拉取；已有数据直接展示——删除/还原后各动作
        // 已显式调 loadList/loadTrash 同步，页签来回切换不再重拉（要刷新点 ↻）。
        if (tab === 'trash') {
          if (trash === null) loadTrash()
          return
        }
        if (list === null) {
          loadList()
          // 预载回收站计数：首开即有「回收站 (N)」徽标，删除后能立即递增
          if (trash === null) loadTrash()
        }
      }, [tab])

      // 4 秒未确认自动解除武装
      useEffect(() => {
        if (arm === null && !purgeAllArmed) return
        const t = setTimeout(() => {
          setArm(null)
          setPurgeAllArmed(false)
        }, 4000)
        return () => clearTimeout(t)
      }, [arm, purgeAllArmed])

      // ---------- 动作 ----------
      /** 删除成功后本地移除对应行，并同步回收站状态（页签徽标即时反映新删条目）。 */
      function removeDeletedLocally(okIds) {
        if (okIds.length === 0) return
        if (list !== null) {
          const gone = new Set(okIds)
          setList(list.filter((s) => !gone.has(s.id)))
        }
        loadTrash() // 1ms 级接口；trash 从 null→有值 后「回收站 (N)」徽标立即出现/更新
        refreshClientSessionList() // 剪掉本客户端 list store 里的残留行
      }
      /** 在线解除归档成功后本地把对应行标记为未归档：离开归档页签、徽标即时递减。 */
      function markUnarchivedLocally(okIds) {
        if (okIds.length === 0 || list === null) return
        const done = new Set(okIds)
        setList(list.map((s) => (done.has(s.id) ? { ...s, archived: false } : s)))
      }
      /** 成功删除的会话体积合计（按删除前清单精确计算）。 */
      const sizeById = new Map((list ?? []).map((s) => [s.id, s.sizeBytes ?? 0]))
      const freedOf = (okIds) => okIds.reduce((acc, id) => acc + (sizeById.get(id) ?? 0), 0)
      const at = () => Date.now()
      /** 级联结果后缀（issue #5）：连带删除数 + 运行中跳过数（无级联时为空串）。 */
      const cascadeNote = (r) => {
        const parts = []
        if (r.cascaded > 0) parts.push(`连带删除 ${r.cascaded} 个子代理会话`)
        if ((r.skippedRunning ?? []).length > 0) parts.push(`${r.skippedRunning.length} 个子代理运行中已跳过`)
        return parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
      }

      async function fireSingleDelete(id) {
        setArm(null)
        setBusy(true)
        const title = (list ?? []).find((s) => s.id === id)?.title
        try {
          const r = await deleteMany([id], currentId)
          if (r.ok > 0) {
            setNotice({
              kind: (r.skippedRunning ?? []).length > 0 ? 'warn' : 'ok',
              title: `已删除「${title || shortId(id)}」`,
              detail: `已移入回收站（${fmtSize(freedOf(r.okIds))}）${cascadeNote(r)} · 侧栏已隐藏 · 可在「回收站」页签还原`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'err', title: '删除失败', detail: r.message, at: at() })
          }
          removeDeletedLocally(r.okIds)
        } finally {
          setBusy(false)
          setSelected(new Set())
        }
      }
      async function fireBatchDelete(ids) {
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: ids.length })
        try {
          const r = await deleteMany(ids, currentId, (done, total) => setProgress({ done, total }))
          if (r.failed === 0) {
            setNotice({
              kind: (r.skippedRunning ?? []).length > 0 ? 'warn' : 'ok',
              title: `已删除 ${r.ok} 个会话 · 释放 ${fmtSize(freedOf(r.okIds))}`,
              detail: `已移入回收站${cascadeNote(r)} · 侧栏已隐藏 · 可在「回收站」页签还原`,
              at: at(),
            })
          } else if (r.ok > 0) {
            setNotice({
              kind: 'warn',
              title: `已删除 ${r.ok} 个 · ${r.failed} 个失败`,
              detail: `成功部分已入回收站；首条失败：${r.message}`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'err', title: `全部删除失败（${r.failed} 个）`, detail: r.message, at: at() })
          }
          removeDeletedLocally(r.okIds)
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
        }
      }
      async function fireSingleUnarchive(id) {
        setBusy(true)
        const title = (list ?? []).find((s) => s.id === id)?.title
        try {
          await post(`${PREFIX}/unarchive`, { id })
          markUnarchivedLocally([id])
          setNotice({
            kind: 'ok',
            title: `已还原「${title || shortId(id)}」`,
            detail: '已解除归档 · 侧栏原分组立即可见',
            at: at(),
          })
        } catch (e) {
          const code = e?.data?.error?.code
          setNotice({
            kind: code === 'UNSUPPORTED' ? 'warn' : 'err',
            title: '还原失败',
            detail: String(e?.message ?? e),
            at: at(),
          })
        } finally {
          setBusy(false)
        }
      }
      async function fireBatchUnarchive(ids) {
        setBusy(true)
        setProgress({ done: 0, total: ids.length, label: '还原中' })
        let ok = 0
        let failed = 0
        let message = null
        const okIds = []
        try {
          for (let i = 0; i < ids.length; i += 1) {
            const id = ids[i]
            try {
              await post(`${PREFIX}/unarchive`, { id })
              ok += 1
              okIds.push(id)
            } catch (e) {
              failed += 1
              if (message === null) message = `${shortId(id)}：${e?.message ?? e}`
            }
            setProgress({ done: i + 1, total: ids.length, label: '还原中' })
          }
          markUnarchivedLocally(okIds)
          if (failed === 0) {
            setNotice({ kind: 'ok', title: `已还原 ${ok} 个会话`, detail: '已解除归档 · 侧栏原分组立即可见', at: at() })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已还原 ${ok} 个 · ${failed} 个失败`, detail: `首条失败：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部还原失败（${failed} 个）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
        }
      }
      async function fireRestore(entry) {
        setArm(null)
        setBusy(true)
        try {
          const r = await post(`${PREFIX}/restore`, { entry })
          // 级联还原（issue #5）：随该会话一并删除的子代理会话被服务端带回来
          const casc = (r?.cascadeRestored ?? []).length > 0 ? ` · 连带还原 ${r.cascadeRestored.length} 个子代理会话` : ''
          if (r.stillArchived) {
            setNotice({
              kind: 'warn',
              title: `文件已还原（${shortId(r.id ?? '')}）`,
              detail: `当前 DSH 版本无法在线解除归档；彻底找回见 README 的 unhide 步骤${casc}`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'ok', title: `已还原（${shortId(r.id ?? '')}）`, detail: `已解除归档 · 侧栏原分组立即可见${casc}`, at: at() })
          }
        } catch (e) {
          setNotice({ kind: 'err', title: '还原失败', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
          loadList() // 还原的会话回到清单（归档页签/全部页签与徽标同步）
          refreshClientSessionList() // 拉最新基线，让还原的会话行数据与磁盘一致
        }
      }
      async function firePurge(entry) {
        setArm(null)
        setBusy(true)
        try {
          await post(`${PREFIX}/purge`, { entry })
          setNotice({ kind: 'ok', title: '已彻底删除 1 项', detail: '回收站中已不可恢复', at: at() })
        } catch (e) {
          setNotice({ kind: 'err', title: '彻底删除失败', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
        }
      }
      async function firePurgeAll() {
        setPurgeAllArmed(false)
        setBusy(true)
        try {
          const r = await post(`${PREFIX}/purge`, { all: true })
          setNotice({ kind: 'ok', title: `已清空回收站（${r.count ?? 0} 项）`, detail: null, at: at() })
        } catch (e) {
          setNotice({ kind: 'err', title: '清空失败', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
        }
      }
      /** 批量还原回收站条目：文件归位 + 自动解除归档，逐条容错。 */
      async function fireBatchRestore(entries) {
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: entries.length, label: '还原中' })
        let ok = 0
        let failed = 0
        let message = null
        try {
          for (let i = 0; i < entries.length; i += 1) {
            try {
              await post(`${PREFIX}/restore`, { entry: entries[i] })
              ok += 1
            } catch (e) {
              failed += 1
              if (message === null) message = String(e?.message ?? e)
            }
            setProgress({ done: i + 1, total: entries.length, label: '还原中' })
          }
          if (failed === 0) {
            setNotice({
              kind: 'ok',
              title: `已还原 ${ok} 项`,
              detail: unarchiveSupported ? '已解除归档 · 侧栏原分组立即可见' : '文件已归位；解除归档见「归档会话」页签',
              at: at(),
            })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已还原 ${ok} 项 · ${failed} 项失败`, detail: `首条失败：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部还原失败（${failed} 项）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
          await loadTrash()
          loadList()
          refreshClientSessionList()
        }
      }
      /** 批量彻底删除所选条目（两步确认后进入）。 */
      async function fireBatchPurgeSelected() {
        const entries = [...selected]
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: entries.length, label: '彻底删除中' })
        let ok = 0
        let failed = 0
        let message = null
        try {
          for (let i = 0; i < entries.length; i += 1) {
            try {
              await post(`${PREFIX}/purge`, { entry: entries[i] })
              ok += 1
            } catch (e) {
              failed += 1
              if (message === null) message = String(e?.message ?? e)
            }
            setProgress({ done: i + 1, total: entries.length, label: '彻底删除中' })
          }
          if (failed === 0) {
            setNotice({ kind: 'ok', title: `已彻底删除 ${ok} 项`, detail: '回收站中已不可恢复', at: at() })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已彻底删除 ${ok} 项 · ${failed} 项失败`, detail: `首条失败：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部彻底删除失败（${failed} 项）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
          await loadTrash()
        }
      }

      // ---------- 数据视图 ----------
      const sessions = list ?? []
      const archivedSessions = sessions.filter((s) => s.archived)
      // 孤儿会话数（issue #5）：>0 时「全部会话」工具条出现「孤儿」过滤按钮
      const orphanCount = sessions.filter((s) => s.orphan).length
      const q = query.trim().toLowerCase()
      const now = Date.now()
      const filteredAll = sessions.filter((s) => {
        if (filter === 'active' && s.archived) return false
        if (filter === 'archived' && !s.archived) return false
        if (filter === 'orphan' && !s.orphan) return false
        if (filter === 'stale30' && now - (s.mtimeMs ?? 0) < 30 * 86400000) return false
        if (q && !`${s.title ?? ''}\n${s.id}`.toLowerCase().includes(q)) return false
        return true
      })

      const toggle = (id) => {
        // 批量删除/彻底删除处于武装态时改选集会让按钮计数失真——直接解除武装
        if (arm === 'trash-sel' || arm === 'sel:del') setArm(null)
        setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const toggleGroup = (groupSessions) => {
        if (arm === 'sel:del') setArm(null)
        setSelected((prev) => {
          const next = new Set(prev)
          const allIn = groupSessions.every((s) => next.has(s.id))
          for (const s of groupSessions) {
            if (allIn) next.delete(s.id)
            else next.add(s.id)
          }
          return next
        })
      }

      const groups = new Map()
      for (const s of filteredAll) {
        const key = s.cwd ?? '(无目录)'
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(s)
      }
      const groupMeta = (key) => {
        const ws = workspaces.find((w) => w.path === key)
        const name = ws?.title || (key === '(无目录)' ? key : key.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || key)
        return { name, path: key }
      }

      const tabBtn = (id, label, count) => {
        const active = tab === id
        return h(
          'button',
          {
            key: id,
            className: 'sd-btn',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 10px',
              border: 'none',
              borderRadius: 6,
              background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent)' : 'transparent',
              color: active ? T.brand : T.secondary,
              fontWeight: active ? 600 : 400,
              fontSize: 13,
              lineHeight: '20px',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            },
            onClick: () => setTab(id),
          },
          [
            h('span', { key: 'l' }, label),
            count !== undefined && count !== null
              ? h('span', { key: 'c', style: { fontSize: 11, opacity: 0.8, fontVariantNumeric: 'tabular-nums' } }, String(count))
              : null,
          ].filter(Boolean),
        )
      }

      const selectedBytes = (rows) => rows.filter((s) => selected.has(s.id)).reduce((acc, s) => acc + (s.sizeBytes ?? 0), 0)

      // ---------- 行渲染 ----------
      /** 会话行：整行可点击切换选中（复选框/操作按钮自身阻止冒泡）。选中态样式见 .sd-sel。 */
      const sessionRow = (s, opts) => {
        const isSel = selected.has(s.id)
        return h(
          'div',
          {
            key: s.id,
            className: isSel ? 'sd-row sd-sel' : 'sd-row',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: opts?.indent ? '4px 6px 4px 22px' : '4px 6px 4px 10px',
              cursor: 'pointer',
              minHeight: 32,
            },
            onClick: () => toggle(s.id),
          },
          [
            h('input', {
              key: 'c',
              type: 'checkbox',
              className: 'sd-check',
              checked: selected.has(s.id),
              onChange: () => toggle(s.id),
              onClick: (e) => e.stopPropagation(),
              style: { accentColor: T.brand, cursor: 'pointer' },
            }),
            h(
              'span',
              { key: 't', style: { fontSize: 13, color: T.label, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }, title: `${s.title ?? '未命名'}\n${s.id}\n${s.cwd ?? ''}` },
              s.title || `未命名 · ${shortId(s.id)}`,
            ),
            s.running ? h('span', { key: 'r', style: tagStyle(T.err) }, '运行中') : null,
            s.live && !s.running ? h('span', { key: 'lv', style: tagStyle(T.brand) }, '打开中') : null,
            s.origin === 'subagent' ? h('span', { key: 'sa', style: tagStyle(T.warn) }, '子代理') : null,
            s.subagents > 0
              ? h('span', { key: 'sc', style: tagStyle(T.brand), title: '删除该会话时会一并移入回收站（可在回收站一并还原）' }, `子会话 ×${s.subagents}`)
              : null,
            s.orphan ? h('span', { key: 'or', style: tagStyle(T.err), title: '父会话已不在磁盘：这是历史删除遗留的孤儿会话，可安全删除' }, '孤儿') : null,
            h('span', { key: 'm', title: fmtDate(s.mtimeMs), style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right' } }, fmtAgo(s.mtimeMs)),
            h('span', { key: 's', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, fmtSize(s.sizeBytes)),
            opts?.restore
              ? h(
                  'span',
                  { key: 'rw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
                  h('button', {
                    className: 'sd-btn',
                    style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand },
                    disabled: busy,
                    title: '解除归档：会话立即回到侧栏原分组',
                    onClick: () => fireSingleUnarchive(s.id),
                  }, '还原'),
                )
              : null,
            opts?.singleDelete
              ? h(
                  'span',
                  { key: 'dw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
                  h(ArmDeleteButton, {
                    armed: arm === s.id,
                    onArm: () => setArm(s.id),
                    onFire: () => fireSingleDelete(s.id),
                    busy,
                    hint: s.subagents > 0
                      ? `删除后移入回收站，并连带其 ${s.subagents} 个子代理子会话；均可在「回收站」页签一并还原`
                      : '删除后移入回收站并保持侧栏隐藏，可在「回收站」页签还原',
                  }),
                )
              : null,
          ].filter(Boolean),
        )
      }

      /** 回收站行：与会话行同款多选交互（整行点击选中，按钮阻止冒泡）。
       * 主文本优先显示会话名（删除时随 meta.json 带入），旧条目无标题回退 id。 */
      const trashRow = (it) => {
        const isSel = selected.has(it.entry)
        return h(
          'div',
          {
            key: it.entry,
            className: isSel ? 'sd-row sd-sel' : 'sd-row',
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 6px 5px 10px', minHeight: 32, cursor: 'pointer' },
            onClick: () => toggle(it.entry),
          },
          [
            h('input', {
              key: 'c',
              type: 'checkbox',
              className: 'sd-check',
              checked: isSel,
              onChange: () => toggle(it.entry),
              onClick: (e) => e.stopPropagation(),
              style: { accentColor: T.brand, cursor: 'pointer' },
            }),
            h(
              'span',
              { key: 't', style: { fontSize: 13, color: T.label, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }, title: `${it.title ?? ''}\n${it.id}\n${it.cwd ?? ''}` },
              it.title || it.id,
            ),
            it.origin === 'subagent'
              ? h('span', { key: 'sa', style: tagStyle(T.warn), title: it.cascadeOf ? '随主会话一并删除的子代理会话；还原主会话时会一并还原' : '子代理会话' }, '子代理')
              : null,
            h('span', { key: 'm', title: it.trashedAt ?? '', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right' } }, fmtAgo(it.trashedAt ? Date.parse(it.trashedAt) : 0)),
            h('span', { key: 's', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, fmtSize(it.sizeBytes)),
            h(
              'span',
              { key: 'rw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
              h('button', { className: 'sd-btn', style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand }, disabled: busy, onClick: () => fireRestore(it.entry) }, '还原'),
            ),
            h(
              'span',
              { key: 'pw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
              h(ArmDeleteButton, {
                armed: arm === `t:${it.entry}`,
                onArm: () => setArm(`t:${it.entry}`),
                onFire: () => firePurge(it.entry),
                busy,
                label: '彻底删除',
              }),
            ),
          ],
        )
      }

      // ---------- 页签内容（仅滚动列表区） ----------
      /**
       * 首次加载的居中过渡动画：在滚动区（flex:1 定高）内水平垂直居中。
       * spinner 下方显示主文案，流式清单再下方显示真实进度「已加载 N / M 个会话」。
       */
      function CenterLoading({ label, count, total }) {
        return h(
          'div',
          { style: { height: '100%', minHeight: 160, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 } },
          [
            h('span', { key: 'i', className: 'sd-spin', style: { fontSize: 24, lineHeight: 1, color: T.secondary } }, '↻'),
            h('div', { key: 't', style: { fontSize: 13, color: T.secondary } }, label),
            count !== undefined && count !== null
              ? h(
                  'div',
                  { key: 'c', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', fontVariantNumeric: 'tabular-nums' } },
                  `已加载 ${count}${typeof total === 'number' ? ` / ${total}` : ''} 个会话`,
                )
              : null,
          ],
        )
      }

      /**
       * 首次加载失败态（数据仍为 null 时请求出错）。不能落到各页签的空态文案：
       * 对删除工具来说，「红字报错 + 没有会话」容易被读成数据丢了。已有数据时的
       * 刷新失败不走这里——旧列表保持可操作，错误仍显示在页面顶部那一行。
       */
      function LoadFailed({ title, message, onRetry }) {
        return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0', lineHeight: '20px' } }, [
          h('div', { key: 't', style: { color: T.err, fontWeight: 600 } }, title),
          message ? h('div', { key: 'm', style: { marginTop: 4 } }, message) : null,
          h('button', { key: 'r', className: 'sd-btn', style: { ...smallBtn, marginTop: 8 }, onClick: onRetry }, '重试'),
        ])
      }
      const LIST_FAILED_TITLE = '会话清单加载失败，尚未读取到任何数据。'

      function ArchivedTab() {
        if (listLoading && list === null) return h(CenterLoading, { label: '正在读取会话数据', count: listProgress?.count, total: listProgress?.total })
        if (list === null && listError) return h(LoadFailed, { title: LIST_FAILED_TITLE, message: listError, onRetry: loadList })
        if (archivedSessions.length === 0) {
          return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0', lineHeight: '20px' } }, [
            h('div', { key: 'a' }, '没有已归档的会话。'),
            h('div', { key: 'b', style: { marginTop: 4 } }, '在侧栏会话上右键「归档会话」后，可在此处真正删除其磁盘记录。'),
          ])
        }
        return h('div', null, archivedSessions.map((s) => sessionRow(s, { singleDelete: true, restore: unarchiveSupported })))
      }

      function AllTab() {
        if (listLoading && list === null) return h(CenterLoading, { label: '正在读取会话数据', count: listProgress?.count, total: listProgress?.total })
        if (list === null && listError) return h(LoadFailed, { title: LIST_FAILED_TITLE, message: listError, onRetry: loadList })
        if (sessions.length === 0) return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '没有可列出的会话')
        return h(
          'div',
          null,
          groups.size === 0
            ? h('div', { key: 'e', style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '当前过滤条件下没有会话')
            : [...groups].map(([key, groupSessions]) => {
                const meta = groupMeta(key)
                return h(
                  'div',
                  { key: `g:${key}` },
                  [
                    h('div', {
                      key: 'h',
                      className: 'sd-grouphd',
                      onClick: () => toggleGroup(groupSessions),
                    }, [
                      h('input', {
                        key: 'c',
                        type: 'checkbox',
                        className: 'sd-check',
                        checked: groupSessions.every((s) => selected.has(s.id)),
                        onChange: () => toggleGroup(groupSessions),
                        onClick: (e) => e.stopPropagation(),
                        style: { accentColor: T.brand, cursor: 'pointer' },
                      }),
                      h('span', { key: 'n', style: { fontSize: 12, fontWeight: 600, color: T.secondary, letterSpacing: 0.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: meta.path }, meta.name),
                      h('span', { key: 'i', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', flexShrink: 0 } }, `${groupSessions.length} 会话 · ${fmtSize(groupSessions.reduce((a, s) => a + (s.sizeBytes ?? 0), 0))}`),
                    ]),
                    ...groupSessions.map((s) => sessionRow(s, { indent: true, singleDelete: true, restore: s.archived && unarchiveSupported })),
                  ],
                )
              }),
        )
      }

      function TrashTab() {
        if (trashLoading && trash === null) return h(CenterLoading, { label: '正在读取回收站' })
        if (trash === null && trashError) {
          return h(LoadFailed, { title: '回收站加载失败，尚未读取到任何数据。', message: trashError, onRetry: loadTrash })
        }
        const items = trash ?? []
        return h(
          'div',
          null,
          items.length === 0
            ? h('div', { key: 'e', style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '回收站为空')
            : items.map((it) => trashRow(it)),
        )
      }

      // ---------- 底部操作条 ----------
      function Footer() {
        if (tab === 'trash') {
          const items = trash ?? []
          if (items.length === 0) return null
          const selItems = items.filter((i) => selected.has(i.entry))
          const allSelected = items.every((i) => selected.has(i.entry))
          const purgeSelArmed = arm === 'trash-sel'
          return h(
            'div',
            { style: { borderTop: `1px solid ${T.border}`, paddingTop: 8, marginTop: 8, flex: 'none' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
              h(
                'span',
                { key: 'n', style: { fontSize: 12, color: T.secondary } },
                busy
                  ? `${progress?.label ?? '处理中'} ${progress?.done ?? 0}/${progress?.total ?? 0}`
                  : selected.size > 0
                    ? `已选 ${selected.size} 项 · ${fmtSize(selItems.reduce((a, i) => a + (i.sizeBytes ?? 0), 0))}`
                    : `${items.length} 项 · ${fmtSize(items.reduce((a, i) => a + (i.sizeBytes ?? 0), 0))}`,
              ),
              h(
                'button',
                { key: 'all', className: 'sd-btn', style: smallBtn, disabled: busy || trashLoading, onClick: () => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.entry))) },
                allSelected ? '取消全选' : `全选 (${items.length})`,
              ),
              selected.size > 0
                ? h('button', { key: 'c', className: 'sd-btn', style: smallBtn, disabled: busy, onClick: () => setSelected(new Set()) }, '清除')
                : null,
              h(
                'button',
                {
                  key: 'r',
                  className: 'sd-btn',
                  style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand, fontWeight: 600 },
                  disabled: busy || selected.size === 0,
                  title: '还原所选：文件归位并解除归档',
                  onClick: () => fireBatchRestore([...selected]),
                },
                `还原所选 (${selected.size})`,
              ),
              h(
                'button',
                {
                  key: 'ps',
                  className: 'sd-btn',
                  style: { ...smallBtn, marginLeft: 'auto', background: purgeSelArmed ? T.err : 'transparent', borderColor: purgeSelArmed ? T.err : T.border, color: purgeSelArmed ? '#fff' : T.err, fontWeight: 600 },
                  disabled: busy || selected.size === 0,
                  onClick: () => (purgeSelArmed ? fireBatchPurgeSelected() : setArm('trash-sel')),
                },
                purgeSelArmed ? `确认彻底删除 (${selected.size})` : `彻底删除所选 (${selected.size})`,
              ),
              h(
                'button',
                {
                  key: 'p',
                  className: 'sd-btn',
                  style: { ...smallBtn, background: purgeAllArmed ? T.err : 'transparent', borderColor: purgeAllArmed ? T.err : T.border, color: purgeAllArmed ? '#fff' : T.err, fontWeight: 600 },
                  disabled: busy,
                  onClick: () => (purgeAllArmed ? firePurgeAll() : setPurgeAllArmed(true)),
                },
                purgeAllArmed ? '确认清空（不可恢复）' : '清空回收站',
              ),
            ]),
          )
        }
        const rows = tab === 'archived' ? archivedSessions : filteredAll
        if (rows.length === 0) return null
        // 全选切换：作用于当前页签的可见行（归档页=全部归档；全部会话页=过滤+搜索后）
        const allSelected = rows.every((s) => selected.has(s.id))
        const toggleSelectAll = () => setSelected(allSelected ? new Set() : new Set(rows.map((s) => s.id)))
        const showRestore = tab === 'archived' && unarchiveSupported
        // 批量删除与行内单删/回收站清空同款两步确认：第一次点击武装（4 秒有效），
        // 再点执行——误触不会一次删掉整组会话。改选集/切页签会自动解除武装。
        const batchDelArmed = arm === 'sel:del'
        return h('div', { style: { borderTop: `1px solid ${T.border}`, paddingTop: 8, marginTop: 8, flex: 'none' } }, [
          h('div', { key: 'b', style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
            h('span', { key: 'n', style: { fontSize: 12, color: T.secondary } }, busy ? `${progress?.label ?? '删除中'} ${progress?.done ?? 0}/${progress?.total ?? 0}` : `已选 ${selected.size} 项 · ${fmtSize(selectedBytes(rows))}`),
            h(
              'button',
              { key: 'all', className: 'sd-btn', style: smallBtn, disabled: busy || listLoading, onClick: toggleSelectAll, title: allSelected ? '取消选择当前列表的全部会话' : '选中当前列表的全部会话（跟随过滤与搜索）' },
              allSelected ? '取消全选' : `全选 (${rows.length})`,
            ),
            selected.size > 0
              ? h('button', { key: 'c', className: 'sd-btn', style: smallBtn, disabled: busy, onClick: () => setSelected(new Set()) }, '清除')
              : null,
            showRestore
              ? h(
                  'button',
                  {
                    key: 'rs',
                    className: 'sd-btn',
                    style: { ...smallBtn, marginLeft: 'auto', borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand, fontWeight: 600 },
                    disabled: busy || selected.size === 0,
                    title: '解除所选会话的归档：侧栏原分组立即可见',
                    onClick: () => fireBatchUnarchive([...selected]),
                  },
                  `还原所选 (${selected.size})`,
                )
              : null,
            h(
              'button',
              {
                key: 'd',
                className: 'sd-btn',
                style: { ...smallBtn, marginLeft: showRestore ? 0 : 'auto', background: selected.size > 0 ? T.err : 'transparent', borderColor: selected.size > 0 ? T.err : T.border, color: selected.size > 0 ? '#fff' : T.label, fontWeight: 600 },
                disabled: busy || selected.size === 0,
                title: '删除后移入回收站（各自的子代理子会话会一并移入），可在「回收站」页签还原',
                onClick: () => (batchDelArmed ? fireBatchDelete([...selected]) : setArm('sel:del')),
              },
              busy ? h('span', { className: 'sd-spin' }, '↻') : null,
              batchDelArmed ? `确认删除 (${selected.size})` : `删除所选 (${selected.size})`,
            ),
          ]),
        ])
      }

      // ---------- 固定工具区（不随列表滚动） ----------
      function Toolbar() {
        if (tab === 'all' && list !== null && sessions.length > 0) {
          const filterBtn = (id, label) =>
            h(
              'button',
              { key: id, className: 'sd-btn', style: { ...smallBtn, borderColor: filter === id ? T.brand : T.border, color: filter === id ? T.brand : T.secondary, fontWeight: filter === id ? 600 : 400 }, onClick: () => { setFilter(id); setSelected(new Set()); setArm(null) } },
              label,
            )
          return h(
            'div',
            { key: 'tb-all', style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '10px 0 0', flex: 'none' } },
            [
              h('input', { key: 'q', style: { ...inputStyle, width: 160 }, placeholder: '搜索标题 / id', value: query, onChange: (e) => setQuery(e.target.value) }),
              filterBtn('active', '未归档'),
              filterBtn('stale30', '30 天未动'),
              filterBtn('archived', '已归档'),
              // 孤儿过滤（issue #5）：父会话已删的遗留子会话集中清理入口
              orphanCount > 0 ? filterBtn('orphan', `孤儿 (${orphanCount})`) : null,
              filterBtn('all', '全部'),
              h('span', { key: 'n', style: { fontSize: 12, color: T.secondary, marginLeft: 'auto' } }, `${filteredAll.length} / ${sessions.length}`),
            ],
          )
        }
        if (tab === 'archived' && archivedSessions.length > 0) {
          return h(
            'div',
            { key: 'tb-arch', style: { margin: '10px 0 0', flex: 'none' } },
            [
              h('div', { key: 'a', style: { fontSize: 12, color: T.secondary, lineHeight: '18px' } },
                `${archivedSessions.length} 个已归档会话 · 共 ${fmtSize(archivedSessions.reduce((a, s) => a + (s.sizeBytes ?? 0), 0))}；删除后进入回收站，可还原或彻底删除。`),
              h('div', { key: 'b', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', lineHeight: '17px', marginTop: 2 } },
                unarchiveSupported
                  ? '点击行内「还原」或勾选后批量还原：会话立即回到侧栏原分组，无需重启。'
                  : '当前 DSH 版本不支持在线解除归档；如需找回，见 README 的 unhide 步骤。'),
              h('div', { key: 'c', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', lineHeight: '17px', marginTop: 2 } },
                '删除后会话保持归档隐藏，不会回到侧栏；归档标记在下次重启 DSH 时彻底清理，回收站还原则立即恢复显示。'),
            ],
          )
        }
        return null
      }

      // ---------- 页面：头部区固定，仅列表滚动 ----------
      // 顶部错误行只负责「已有数据时的刷新失败」；首次加载失败由页签主体里的
      // 失败态（含重试）呈现，这里不再重复一遍。
      const activeError = tab === 'trash' ? trashError : listError
      const activeData = tab === 'trash' ? trash : list
      return h(
        'div',
        { className: 'sd-page', style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
        [
          h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' } }, [
            h(
              'div',
              { key: 'tabs', style: { display: 'inline-flex', gap: 2, padding: 2, background: T.layer1, border: `1px solid ${T.border}`, borderRadius: 8 } },
              [
                tabBtn('archived', '归档会话', list ? archivedSessions.length : undefined),
                tabBtn('all', '全部会话', list ? sessions.length : undefined),
                tabBtn('trash', '回收站', trash ? trash.length : undefined),
              ],
            ),
            h(
              'button',
              { key: 'r', className: 'sd-btn', style: { ...smallBtn, marginLeft: 'auto' }, disabled: busy || (tab === 'trash' ? trashLoading : listLoading), title: '重新加载', onClick: () => (tab === 'trash' ? loadTrash() : loadList()) },
              h('span', { className: (tab === 'trash' ? trashLoading : listLoading) || busy ? 'sd-spin' : undefined }, '↻'),
            ),
          ]),
          h(Toolbar, { key: 'tb' }),
          activeData !== null && activeError
            ? h('div', { key: 'err', style: { fontSize: 13, color: T.err, padding: '8px 0', flex: 'none' } }, activeError)
            : null,
          h(NoticeBanner, { key: 'notice', notice, onClose: () => setNotice(null) }),
          h(
            'div',
            { key: 'body', style: { overflowY: 'auto', flex: 1, minHeight: 0, marginTop: 8 } },
            tab === 'archived' ? h(ArchivedTab) : tab === 'all' ? h(AllTab) : h(TrashTab),
          ),
          h(Footer, { key: 'ft' }),
        ],
      )
    }

    // =========================================================================
    // 注册壳：恒定 hooks + 自有错误边界 + 官方导航图标槽
    // =========================================================================

    /** 设置面板 nav 行的显示文本（与注册 label 一致）。 */
    const NAV_LABEL = '归档会话'

    /**
     * 设置面板导航行的垃圾桶图标（官方 settings.section.icon 槽）。
     * 宿主按与 settings.section 贡献相同的 id 匹配，负责按钮、标签和装饰容器；
     * 组件只收 size（像素），颜色走 currentColor，与同一排的宿主图标一致。
     *
     * 图形直接取自宿主内置图标 dsw-icon-trash-outline-medium（DSH 前端图标集，
     * MIT License, Copyright (c) 2026 DeepSeek），这样与相邻的官方导航图标同宽
     * 同重：viewBox 16、stroke 1.3、默认平头端点、5 段 path。
     */
    const TRASH_ICON_PATHS = [
      'M1.28149 3.88831H14.7187',
      'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
      'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
      'M6.44946 6.98926V11.1238',
      'M9.55054 6.98926V11.1238',
    ]
    function TrashIcon({ size = 16 }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', strokeWidth: 1.3, 'aria-hidden': true },
        TRASH_ICON_PATHS.map((d, i) => h('path', { key: i, d, stroke: 'currentColor' })),
      )
    }

    /** 渲染错误兜底：把「一片空白」变成可见的错误信息（SlotErrorBoundary 只渲染空 div）。 */
    class SectionErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        console.error('[dsh-session-delete] 设置页渲染失败:', error)
      }
      render() {
        if (this.state.error !== null) {
          return h(
            'div',
            { style: { fontSize: 13, color: T.err, lineHeight: '20px', padding: '12px 0' } },
            [
              h('div', { key: 't', style: { fontWeight: 600 } }, '「归档会话」页渲染失败'),
              h('div', { key: 'm', style: { color: T.secondary } }, String(this.state.error?.message ?? this.state.error)),
              h(
                'button',
                {
                  key: 'r',
                  className: 'sd-btn',
                  style: { ...btnBase, marginTop: 8 },
                  onClick: () => this.setState({ error: null }),
                },
                '重试',
              ),
            ],
          )
        }
        return this.props.children
      }
    }

    /**
     * 注册进 settings.section 的组件：
     * - 恒定调用 useSessions（不用条件式 hook，遵守 hooks 规则）；
     * - 自有 ErrorBoundary 兜底渲染错误。
     */
    function ArchiveSettingsSection(props) {
      const useSessionsHook = props?.useSessions ?? ((selector) => selector(undefined))
      const currentId = useSessionsHook((s) => s?.current)
      return h(SectionErrorBoundary, null, h(SettingsPage, { close: props?.close, currentId }))
    }

    // ---------- 注册 ----------
    function apply(ctx) {
      workspacesService = ctx.workspaces
      clientCtx = ctx
      ctx.effect(() => {
        const el = document.createElement('style')
        el.id = 'dsh-session-delete-styles'
        el.textContent = CSS
        document.head.appendChild(el)
        return () => el.remove()
      })
      ctx.effect(() =>
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'session-delete', order: 20, label: () => NAV_LABEL }, ArchiveSettingsSection),
        ),
      )
      // 官方导航图标槽：id 与上面的 settings.section 贡献一致即生效（不匹配的 id
      // 不渲染）。旧版 DSH 未声明该槽时 inject 的回调不会执行——回退为宿主默认
      // 图标。不再用 MutationObserver 改宿主 DOM（监听整个 document.body、按按钮
      // 文字打标：既随宿主改版失效，又在聊天流式渲染时持续触发）。
      // 图标只是装饰：inject 在槽位已声明时会同步执行回调，所以放在主入口之后，
      // 并把 register 包起来——它失败只是没有图标，绝不能让设置页入口消失。
      ctx.effect(() =>
        ctx.slots.inject('settings.section.icon', () => {
          try {
            return ctx.slots.register({ name: 'settings.section.icon', id: 'session-delete', order: 20 }, TrashIcon)
          } catch (error) {
            console.warn('[dsh-session-delete] 导航图标注册失败，使用宿主默认图标', error)
            return () => {}
          }
        }),
      )
    }

    exports.apply = apply
    exports.inject = ['slots', 'workspaces']
    exports.SettingsPage = SettingsPage
    exports.ArchiveSettingsSection = ArchiveSettingsSection
    exports.TrashIcon = TrashIcon
    return module.exports
  },
})
