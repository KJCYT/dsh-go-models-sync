// dsh-go-models-sync 客户端半边：OpenCode Go 额度条。
//
// 与 @cyrilmarin/dsh-opencode-go-usage 的区别只在"归属判定"：那条额度条只认
// provider === "opencode-go"，本插件新增的三条分类路由（opencode-go-chat /
// -messages / -responses）不在其列，所以这里为它们提供同款额度条。
// 数据来自本插件宿主半边提供的 /plugins/dsh-go-models-sync/{state,refresh}
// （同一官方 /v1/usage 端点、同一凭据引用），两条额度条互斥显示、不会叠加。
window.__ModuleLoader__.load({
  id: 'dsh-go-models-sync',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const react = require('react')

    /**
     * 额度条可见的 provider：三条分类路由 + pi-ai 内置目录路由。
     * 目录路由 `opencode-go` 原本由 @cyrilmarin/dsh-opencode-go-usage 覆盖，但该包
     * 的 peer 范围是 ^0.1.0-rc.x，在 dsh 0.2.x 上会被判 incompatible-version 整包
     * 跳过（启动日志可见）。留空会让"用目录路由时没有额度条"，所以这里一并接管。
     */
    const GO_PROVIDERS = ['opencode-go', 'opencode-go-chat', 'opencode-go-messages', 'opencode-go-responses']
    /** 轮询宿主配额缓存的间隔。 */
    const POLL_MS = 60000
    /** 窗口周期：滚动固定 5h，本周固定 7d，本月按 30 天近似。 */
    const WINDOW_PERIOD_MS = { rolling: 300 * 60 * 1000, weekly: 10080 * 60 * 1000, monthly: 720 * 60 * 60 * 1000 }
    const WINDOW_ORDER = ['rolling', 'weekly', 'monthly']
    /** 英文副标签（与官方插件同款，便于识别）。 */
    const WINDOW_SUBLABEL = { rolling: '5h Rolling', weekly: 'Weekly', monthly: 'Monthly' }

    const zh = {
      'window.rolling': '5h 滚动',
      'window.weekly': '本周',
      'window.monthly': '本月',
      'countdown.reset': '已重置',
      'relative.justNow': '刚刚',
      'relative.secondsAgo': '{seconds}秒前',
      'relative.minutesAgo': '{minutes}分钟前',
      'relative.hoursAgo': '{hours}小时前',
      'relative.daysAgo': '{days}天前',
      'error.idle': '尚未刷新',
      'error.unconfigured': '未找到 OpenCode Go API Key：请在 Web 设置 → 模型 中为 OpenCode Go 填入 API Key',
      'error.connect': '无法连接 OpenCode 用量服务：{detail}',
      'error.timeout': '请求超时',
      'error.unauthorized': 'API Key 无效或已过期（HTTP 401/403）',
      'error.expired': 'API Key 已过期：去 OpenCode Console 重新生成 Personal API key，再填入 Web 设置 → 模型 → OpenCode Go（重新登录不会续期）',
      'error.http': 'OpenCode 用量服务返回 HTTP {status}',
      'error.parse': 'OpenCode 用量服务返回了无法解析的响应',
      'error.no-data': '响应中没有可用的用量数据',
      'bar.aria': 'OpenCode Go 用量：5h 滚动/周/月配额与重置倒计时',
      'bar.updated': '更新于 {relative}',
      'bar.rolling.title': '5h 滚动窗口重置倒计时',
      'bar.stale': '刷新失败，显示上次数据',
      'empty.note': '用量服务未返回任何窗口数据。',
      'health.live': '实时',
      'health.stale': '数据过期',
      'error.connecting': '正在连接用量服务…',
      'refresh.idle': '立即刷新',
      'refresh.loading': '刷新中…',
    }
    const en = {
      'window.rolling': '5h Rolling',
      'window.weekly': 'This Week',
      'window.monthly': 'This Month',
      'countdown.reset': 'Reset',
      'relative.justNow': 'just now',
      'relative.secondsAgo': '{seconds}s ago',
      'relative.minutesAgo': '{minutes} min ago',
      'relative.hoursAgo': '{hours} h ago',
      'relative.daysAgo': '{days} d ago',
      'error.idle': 'Not refreshed yet',
      'error.unconfigured': 'No OpenCode Go API key found: set one for OpenCode Go in Web Settings → Models',
      'error.connect': 'Cannot reach the OpenCode usage service: {detail}',
      'error.timeout': 'Request timed out',
      'error.unauthorized': 'Invalid or expired API key (HTTP 401/403)',
      'error.expired': 'API key expired: create a new personal API key in the OpenCode Console and paste it under Web Settings → Models → OpenCode Go (signing in again does not renew it)',
      'error.http': 'The OpenCode usage service returned HTTP {status}',
      'error.parse': 'The OpenCode usage service returned an unparsable response',
      'error.no-data': 'No usable usage data in the response',
      'bar.aria': 'OpenCode Go usage: 5h rolling / weekly / monthly quotas and reset countdown',
      'bar.updated': 'Updated {relative}',
      'bar.rolling.title': '5h rolling window reset countdown',
      'bar.stale': 'Refresh failed, showing previous data',
      'empty.note': 'The usage service returned no window data.',
      'health.live': 'Live',
      'health.stale': 'Stale',
      'error.connecting': 'Connecting to the usage service…',
      'refresh.idle': 'Refresh now',
      'refresh.loading': 'Refreshing…',
    }
    /** 本插件在 locale 服务里占用的命名空间。 */
    const USAGE_NS = 'go-models-sync-usage'

    /** 当前会话的模型是否来自本插件的分类路由。 */
    function isActive(state) {
      return state !== null && state !== undefined && state.current !== null && state.current !== undefined
        && GO_PROVIDERS.indexOf(state.current.provider) !== -1
    }

    async function fetchState() {
      // 首选本插件宿主路由；它尚未加载时（例如插件刚注入、宿主代码待重启生效）
      // 回退到已安装的 @cyrilmarin/dsh-opencode-go-usage 同名路由——同一官方
      // /v1/usage 数据源，保证额度条不因宿主侧时序而空白。
      const response = await fetch('/plugins/dsh-go-models-sync/state', { cache: 'no-store' })
      if (response.ok) return await response.json()
      const fallback = await fetch('/plugins/dsh-opencode-go-usage/state', { cache: 'no-store' })
      if (!fallback.ok) throw new Error(`state HTTP ${response.status}`)
      return await fallback.json()
    }
    async function refreshState() {
      const response = await fetch('/plugins/dsh-go-models-sync/refresh', { method: 'POST' })
      if (response.ok) return await response.json()
      const fallback = await fetch('/plugins/dsh-opencode-go-usage/refresh', { method: 'POST' })
      if (!fallback.ok) throw new Error(`refresh HTTP ${response.status}`)
      return await fallback.json()
    }

    /** 把一次样本投影为有序窗口视图（缺失窗口丢弃）。 */
    function usageWindows(usage, t) {
      if (usage === undefined || usage === null) return []
      const views = []
      for (const key of WINDOW_ORDER) {
        const window = usage[key]
        if (window === undefined || window === null) continue
        views.push({
          key,
          label: t(`window.${key}`),
          sublabel: WINDOW_SUBLABEL[key],
          percent: window.percent,
          resetsAt: Date.parse(window.resetsAt),
          periodMs: WINDOW_PERIOD_MS[key],
        })
      }
      return views
    }

    function percentTone(percent) {
      if (!Number.isFinite(percent)) return 'ok'
      if (percent >= 85) return 'danger'
      if (percent >= 60) return 'warn'
      return 'ok'
    }

    function formatRemainingCompact(resetsAt, now, t) {
      const diff = resetsAt - now
      if (!Number.isFinite(diff)) return '—'
      if (diff <= 0) return t('countdown.reset')
      const totalMinutes = Math.floor(diff / 60000)
      const days = Math.floor(totalMinutes / 1440)
      const hours = Math.floor((totalMinutes % 1440) / 60)
      const minutes = totalMinutes % 60
      const seconds = Math.max(0, Math.floor((diff % 60000) / 1000))
      if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`
      if (hours > 0) return `${hours}h${minutes}m`
      if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
      return `${seconds}s`
    }

    function formatRelative(fetchedAt, now, t) {
      if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt)) return t('relative.justNow')
      const seconds = Math.floor(Math.max(0, now - fetchedAt) / 1000)
      if (seconds < 10) return t('relative.justNow')
      if (seconds < 60) return t('relative.secondsAgo', { seconds })
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return t('relative.minutesAgo', { minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('relative.hoursAgo', { hours })
      return t('relative.daysAgo', { days: Math.floor(hours / 24) })
    }

    function stateHasUsage(state) {
      return state !== null && state !== undefined && state.usage !== undefined
    }

    /** 主题色取自 dsh 设计令牌，明暗主题自动跟随。 */
    const styles = {
      bar: {
        boxSizing: 'border-box',
        width: '100%',
        maxWidth: 'var(--dsh-chat-content-width)',
        padding: '4px calc(var(--dsh-composer-side-clearance) + 16px) 0',
        color: 'var(--dsw-alias-label-tertiary)',
        whiteSpace: 'nowrap',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        gap: '10px',
        margin: '0 auto',
        fontSize: '12px',
        lineHeight: '20px',
        overflow: 'hidden',
      },
      windows: { display: 'inline-flex', alignItems: 'center', gap: '10px', minWidth: 0 },
      window: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 },
      dot: { borderRadius: '50%', flex: 'none', width: '7px', height: '7px' },
      label: { color: 'var(--dsw-alias-label-secondary)' },
      percent: { fontVariantNumeric: 'tabular-nums' },
      countdown: { color: 'var(--dsw-alias-label-caption)', fontVariantNumeric: 'tabular-nums', display: 'inline-flex', alignItems: 'baseline', gap: '3px' },
      sep: { color: 'var(--dsw-alias-separator-primary)', flex: 'none' },
      meta: { display: 'inline-flex', alignItems: 'center', gap: '7px', minWidth: 0 },
      updated: { color: 'var(--dsw-alias-label-caption)', fontVariantNumeric: 'tabular-nums' },
      stale: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: '11px' },
      empty: { color: 'var(--dsw-alias-label-tertiary)' },
      refresh: {
        width: '20px',
        height: '20px',
        color: 'var(--dsw-alias-label-caption)',
        font: 'inherit',
        cursor: 'pointer',
        background: 'none',
        border: '0',
        borderRadius: '6px',
        display: 'inline-flex',
        justifyContent: 'center',
        alignItems: 'center',
        padding: '0',
        fontSize: '13px',
        lineHeight: '1',
      },
    }

    const toneColor = (tone) => (tone === 'danger'
      ? 'var(--dsw-alias-state-error-primary)'
      : tone === 'warn'
        ? 'var(--dsw-alias-state-warn-primary)'
        : 'var(--dsw-alias-state-success-primary)')

    function windowChip(window, now, t, separator, isRolling) {
      const tone = percentTone(window.percent)
      const children = []
      if (separator) children.push(react.createElement('span', { key: 'sep', style: styles.sep, 'aria-hidden': 'true' }, '|'))
      children.push(react.createElement('span', { key: 'w', style: styles.window, title: window.sublabel }, [
        react.createElement('span', { key: 'd', style: { ...styles.dot, background: toneColor(tone) }, 'aria-hidden': 'true' }),
        react.createElement('span', { key: 'l', style: styles.label }, window.label),
        react.createElement('span', { key: 'p', style: { ...styles.percent, color: tone === 'ok' ? undefined : toneColor(tone) } }, `${window.percent}%`),
        isRolling
          ? react.createElement('span', { key: 'c', style: styles.countdown, title: t('bar.rolling.title') }, [
            react.createElement('span', { key: 'i', 'aria-hidden': 'true' }, '↻'),
            formatRemainingCompact(window.resetsAt, now, t),
          ])
          : null,
      ]))
      return react.createElement(react.Fragment, { key: window.key }, children)
    }

    /** 额度条：仅在当前模型来自本插件分类路由时渲染，否则贡献零布局。 */
    function StatusBar(props) {
      const { directory, t } = props
      const state = react.useSyncExternalStore(
        (subscribe) => (directory !== undefined && directory !== null ? directory.subscribe(subscribe) : () => {}),
        () => (directory !== undefined && directory !== null ? directory.getSnapshot() : null),
      )
      const active = isActive(state)
      const [usage, setUsage] = react.useState(null)
      const [refreshing, setRefreshing] = react.useState(false)
      const [now, setNow] = react.useState(() => Date.now())

      react.useEffect(() => {
        if (!active) return undefined
        let alive = true
        const tick = async () => {
          try {
            const next = await fetchState()
            if (alive) setUsage(next)
          } catch {
            /* 宿主不可达时保持上次数据 */
          }
        }
        tick()
        const id = window.setInterval(() => { tick() }, POLL_MS)
        return () => { alive = false; window.clearInterval(id) }
      }, [active])

      react.useEffect(() => {
        if (!active) return undefined
        const id = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(id)
      }, [active])

      if (!active) return null

      const handleRefresh = async () => {
        if (refreshing) return
        setRefreshing(true)
        try {
          setUsage(await refreshState())
          setNow(Date.now())
        } catch {
          /* 忽略：健康状态由下次轮询反映 */
        } finally {
          setRefreshing(false)
        }
      }

      const windows = usageWindows(stateHasUsage(usage) ? usage.usage : undefined, t)
      const dotState = usage === null ? 'ongoing' : usage.health.status === 'ok' ? 'done' : stateHasUsage(usage) ? 'warning' : 'error'
      const errorText = () => {
        if (usage === null) return t('error.connecting')
        const error = usage.health.error
        if (error === undefined) return ''
        return t(`error.${error.code}`, error.params ?? {})
      }
      const title = usage === null
        ? t('error.connecting')
        : usage.health.status === 'ok'
          ? t('health.live')
          : stateHasUsage(usage)
            ? `${errorText()} · ${t('health.stale')}`
            : errorText()

      const children = [
        react.createElement('span', {
          key: 'dot',
          style: { ...styles.dot, width: '8px', height: '8px', background: dotState === 'done' ? toneColor('ok') : dotState === 'error' ? toneColor('danger') : dotState === 'warning' ? toneColor('warn') : 'var(--dsw-alias-label-caption)' },
          'aria-hidden': 'true',
        }),
        windows.length > 0
          ? react.createElement('span', { key: 'windows', style: styles.windows }, windows.map((window, index) => windowChip(window, now, t, index > 0, window.key === 'rolling')))
          : react.createElement('span', { key: 'empty', style: styles.empty }, t('empty.note')),
        react.createElement('span', { key: 'meta', style: styles.meta }, [
          usage !== null
            ? react.createElement('span', { key: 'u', style: styles.updated }, t('bar.updated', { relative: formatRelative(usage.usageFetchedAt ?? usage.health.fetchedAt, now, t) }))
            : null,
          usage !== null && stateHasUsage(usage) && usage.health.status !== 'ok'
            ? react.createElement('span', { key: 's', style: styles.stale }, t('bar.stale'))
            : null,
          react.createElement('button', {
            key: 'r',
            type: 'button',
            style: styles.refresh,
            onClick: () => { handleRefresh() },
            disabled: refreshing,
            'aria-label': refreshing ? t('refresh.loading') : t('refresh.idle'),
            title: refreshing ? t('refresh.loading') : t('refresh.idle'),
          }, refreshing ? '…' : '↻'),
        ]),
      ]

      return react.createElement('div', {
        style: styles.bar,
        title,
        'aria-label': t('bar.aria'),
        'data-provider': GO_PROVIDERS.join(','),
      }, children)
    }

    const inject = ['locale', 'slots']
    /**
     * 注册额度条到 composer 下方（conversation.composer.dock），并把当前会话的
     * 模型目录 store 通过 inject 面交给组件，用于判定归属 provider。
     */
    function apply(ctx) {
      const locale = ctx.locale
      ctx.effect(() => locale.register(USAGE_NS, { zh, en }), 'go-models-sync: dictionaries')
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'go-models-sync-usage',
        order: 1,
        locale: USAGE_NS,
        inject: (sessionId) => ({ directory: ctx.get('modelDirectories')?.directoryFor(sessionId).store }),
      }, StatusBar))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
