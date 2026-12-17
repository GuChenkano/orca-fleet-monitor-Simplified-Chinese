// The Fleet Monitor panel: an overview card per machine and a detail screen per machine, after
// the visual design (Main.dc.html in the design project). It draws toFleet() from
// fleet-binding.mjs and, for a machine's Activity tab and memory line, toActivityModel() from
// activity.mjs. Untrusted text (machine, workspace, process and error text) only ever becomes
// text nodes or attribute values; see dom.mjs.
import {
  arrangeRows,
  FIRST_ROWS,
  matchesSpoken,
  matchRows,
  processesSection,
  segControl,
  SORT_SPOKEN,
  suggestLine,
  TAB_IDS,
  TAB_PANEL_ID,
  tilesSection,
  toActivityModel
} from './activity.mjs'
import { chartSlot, createCharts } from './chart-view.mjs'
import { mountSpeedCard } from './speed/card.mjs'
import { frameOf } from './charts.mjs'
import { copyText, h, morphChildren, s, selectText } from './dom.mjs'
import { FIRST_VERSIONED, HISTORY_SLOTS, INSTALL_SOURCE, MAX_CORES_DRAWN, SLOT_MS, toFleet } from './fleet-binding.mjs'
import { createMotion } from './motion.mjs'
import { createCardDrag, createOrderStore, inOrder, mergeOrder, moved, revealCard } from './reorder.mjs'
import { ago, agoShort, duration, fillAgo, gb, loads, pct, share, size, temperature } from './format.mjs'

/** Where Orca pairs another machine. There is no host call that opens it, so the panel says where. */
export const PAIR_PATH = /^zh(?:-|$)/i.test(globalThis.orca?.locale ?? 'zh-CN')
  ? '设置 → 远程 Orca 服务器 → 添加服务器'
  : 'Settings → Remote Orca servers → Add server'
/** The one address the panel opens: its source, from the quiet "Star on GitHub" link. */
export const REPOSITORY_URL = 'https://github.com/mswdev/orca-fleet-monitor'
const COPIED_MS = 2_000
const RETRY_SETTLE_MS = 1_500
/** The span every chart shows. */
export const WINDOW_MS = HISTORY_SLOTS * SLOT_MS

// --- icons (16 px, stroked, from the design) ----------------------------------------------------

function icon(body, extra = {}) {
  return s(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: 16,
      height: 16,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
      ...extra
    },
    body
  )
}
const iconPlus = () => icon(s('path', { d: 'M8 3v10M3 8h10' }))
const iconBack = () => icon(s('path', { d: 'M10 3L5 8l5 5' }))
const iconDownload = () => icon(s('path', { d: 'M8 2v8M4.5 6.5L8 10l3.5-3.5M3 13.5h10' }), { class: 'fm-flex-none' })
const iconChevron = () => icon(s('path', { d: 'M6 3l5 5-5 5' }), { class: 'fm-chevron' })
const iconInfo = () =>
  icon([s('circle', { cx: 8, cy: 8, r: 5.5 }), s('path', { d: 'M8 7.25v3.5M8 5.25h.01' })], { class: 'fm-flex-none' })
const iconOffline = () =>
  icon([s('circle', { cx: 8, cy: 8, r: 5.5 }), s('path', { d: 'M4.1 4.1l7.8 7.8' })], { class: 'fm-offline-icon' })
const iconScreen = () =>
  s(
    'svg',
    {
      viewBox: '0 0 24 24',
      width: 36,
      height: 36,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      class: 'fm-empty-icon'
    },
    s('rect', { x: 3, y: 4, width: 18, height: 12, rx: 2 }),
    s('path', { d: 'M8 20h8M12 16v4' })
  )

// --- small pieces ------------------------------------------------------------------------------

/** One to four bars, so health never relies on colour alone. The reasons that set the level go
 *  in its tooltip and, for screen readers, after the label. */
function level(health, label, reasons = []) {
  const why = reasons.join('；')
  return h(
    'span',
    { class: 'fm-level', data: { health }, title: why || null },
    h('span', { class: 'fm-pips', 'aria-hidden': 'true' }, h('span'), h('span'), h('span'), h('span')),
    label,
    why ? h('span', { class: 'fm-sr' }, `：${why}`) : null
  )
}

function dot(m) {
  return m.online
    ? h('span', { class: 'fm-dot', data: { health: m.health }, 'aria-hidden': 'true' })
    : h('span', { class: 'fm-dot fm-dot--hollow', 'aria-hidden': 'true' })
}

function tag(text) {
  return text ? h('span', { class: 'fm-tag' }, text) : null
}

/** On a card, how long ago its newest reading came ("3s ago"), kept current by the one-second
 *  ticker, so the overview shows each machine is updating without opening it. Visual only: the
 *  card's label is not rewritten every second, and its detail says the same at the top. */
function cardAgo(m, now) {
  // Only once there is a reading: a machine merely reached has nothing to be "just now".
  if (m.readingAt === null) return null
  return since('span', { class: 'fm-card-ago', title: '最近一次收到读数的时间', 'aria-hidden': 'true' }, '{ago:short}', m.readingAt, now)
}

/** On a card, a small red tag where the machine's Fleet Monitor is behind the newest one in the
 *  fleet; its detail says which and how to update. The card's label says it too. */
function outdatedTag(m) {
  if (!m.fleetMonitor?.outdated) return null
  return h('span', { class: 'fm-tag fm-tag--warn', title: '此设备的 Fleet Monitor 版本较旧', 'aria-hidden': 'true' }, '版本较旧')
}

/** A big percentage. Its figure counts to a new reading rather than jump to it (motion.mjs). */
function big(value, large = false) {
  const text = pct(value)
  return h(
    'span',
    { class: large ? 'fm-big fm-big--lg' : 'fm-big' },
    h('span', { class: 'fm-num', 'data-num': text === '–' ? null : text }, text),
    h('span', { class: 'fm-unit' }, '%')
  )
}

/** Text that says how long ago something was, kept current by the panel's one-second ticker. */
function since(tagName, props, template, at, now) {
  return h(tagName, { ...props, data: { ...(props.data ?? {}), since: at, template } }, fillAgo(template, at, now))
}

function coresText(m) {
  return m.cores ? `${m.cores} 核` : ''
}

function memText(m, spaced) {
  if (m.mem.usedBytes === null || m.mem.totalBytes === null) return ''
  return `${gb(m.mem.usedBytes)}${spaced ? ' / ' : '/'}${gb(m.mem.totalBytes)} GB`
}

/** Beside the memory figure: used / total, or for a pressure reading only how much RAM there is
 *  (Orca's "used" on a Mac is pressure, not RAM in use). */
function memSub(m, spaced) {
  if (m.mem.kind === 'pressure') return m.mem.totalBytes === null ? '' : `${gb(m.mem.totalBytes)} GB`
  return memText(m, spaced)
}

const PRESSURE_WORD = { warning: '警告', critical: '危急', normal: '正常' }

/** A quiet word when macOS's memory pressure is not normal: yellow (warning) or red (critical). */
function pressureMarker(m) {
  const level = m.mem.mac?.pressure
  if (level !== 'warning' && level !== 'critical') return null
  return h('span', { class: 'fm-pressure', data: { health: level === 'critical' ? 'critical' : 'strained' } }, `压力${PRESSURE_WORD[level]}`)
}

/** Memory for a screen reader, named as the panel names it. */
function memAria(m) {
  if (m.mem.pct === null || !m.mem.reliable) return '内存占用未知'
  if (m.mem.kind === 'used') {
    const pressure = m.mem.mac?.pressure && m.mem.mac.pressure !== 'normal' ? `，内存压力：${PRESSURE_WORD[m.mem.mac.pressure]}` : ''
    return `RAM 已用 ${pct(m.mem.pct)}%（${gb(m.mem.usedBytes)} / ${gb(m.mem.totalBytes)} GB）${pressure}`
  }
  if (m.mem.kind === 'pressure') return `内存压力 ${pct(m.mem.pct)}%`
  return `内存 ${pct(m.mem.pct)}%`
}

function lastSeenText(m) {
  return m.lastSeenAt === null ? null : '上次在线：{ago}'
}

// --- overview ----------------------------------------------------------------------------------

function summaryText(fleet) {
  if (fleet.state === 'loading') return '正在连接设备…'
  if (fleet.state === 'error') return 'Fleet Monitor 无响应'
  if (fleet.remotes === 0) return fleet.cliError ? 'Orca CLI 不可用' : '暂无配对设备'
  return `在线 ${fleet.online} / ${fleet.total} 台`
}

function overviewHeader(fleet, ui) {
  return h(
    'header',
    { class: 'fm-top', 'data-key': 'top' },
    h(
      'div',
      { class: 'fm-top-text' },
      h('h1', { class: 'fm-title' }, 'Fleet Monitor'),
      h('p', { class: 'fm-summary', 'aria-live': 'polite' }, summaryText(fleet))
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'fm-icon-btn fm-ghost',
        'data-action': 'pair',
        'aria-label': '如何配对设备',
        'aria-expanded': ui.pairOpen ? 'true' : 'false',
        'aria-controls': 'fm-pair-hint',
        title: '如何配对设备'
      },
      iconPlus()
    )
  )
}

/** Always drawn, hidden while closed, so the button's aria-controls names an element. */
function pairHint(open) {
  return h(
    'div',
    { class: 'fm-hint', id: 'fm-pair-hint', 'data-key': 'pair-hint', hidden: !open },
    iconInfo(),
    h(
      'p',
      {},
      '在 Orca 中前往“',
      h('strong', {}, PAIR_PATH),
      '”配对其他设备。配对后，设备会自动出现在这里。'
    )
  )
}

/** A card's sparkline of one metric's last 30 minutes, each part in the colour of its level (where
 *  the metric is judged). A zero line runs under it all: a machine with a few minutes of history
 *  draws only at the right-hand end, and the line says the rest is time not yet seen. */
function spark(metricModel, now, key) {
  return chartSlot(
    { kind: 'spark', frame: frameOf(metricModel.trend, now, WINDOW_MS), rule: metricModel.rule, label: null, current: currentOf(metricModel) },
    { class: 'fm-spark-box', 'data-key': key }
  )
}

/** A metric's newest reading unrounded, for the level of the point its line ends on. */
function currentOf(metricModel) {
  return metricModel.reliable === false ? null : metricModel.pct
}

/** "Last reading 2 min ago: memory pressure critical, …", kept current. */
function lostNote(tagName, className, m, now) {
  const lost = m.lost
  const template = lost.lastReadingAt === null ? `上次读数：${lost.summary}` : `上次读数（{ago}）：${lost.summary}`
  const props = { class: className, data: { health: lost.level } }
  return lost.lastReadingAt === null ? h(tagName, props, template) : since(tagName, props, template, lost.lastReadingAt, now)
}

/** `now` is the worker's clock, as the card's own "Last seen" text uses. */
function cardAria(m, now) {
  if (m.status === 'connecting') return `${m.name}，连接中。查看详情。`
  const lost = m.lost ? `内存占用较高时${m.lost.label}。上次读数${m.lost.lastReadingAt === null ? '' : `（${ago(m.lost.lastReadingAt, now)}）`}：${m.lost.summary}。` : ''
  if (!m.online) return `${m.name}，离线。${lost}${m.lastSeenAt === null ? '' : `上次在线：${ago(m.lastSeenAt, now)}。`}查看详情。`
  const cpu = m.cpu.estimated
    ? m.cpu.pct === null
      ? '无法估算 CPU 使用率'
      : `CPU 约 ${pct(m.cpu.pct)}%（估算值，不计入健康评估）`
    : m.cpu.pct === null
      ? 'CPU 使用率未知'
      : `CPU ${pct(m.cpu.pct)}%`
  const mem = memAria(m)
  const why = m.reasons.length > 0 ? `（${m.reasons.join('；')}）` : ''
  const outdated = m.fleetMonitor?.outdated ? '此设备的 Fleet Monitor 版本较旧。' : ''
  // As of this draw (each new reading redraws the card), not ticking: a label is not a live region.
  const fresh = m.readingAt === null ? '' : `最新读数：${agoShort(m.readingAt, now)}。`
  return `${m.name}${m.tag ? `（${m.tag}）` : ''}，${m.healthLabel}${why}。${cpu}，${mem}。${outdated}${fresh}查看详情。`
}

/** The card of a machine that stopped answering while its memory was elevated. */
function lostCard(m, now, props) {
  return h(
    'button',
    { ...props, class: 'fm-card fm-card--offline fm-card--lost', data: { health: m.lost.level } },
    h('span', { class: 'fm-card-head' }, dot(m), h('span', { class: 'fm-name' }, m.name), level(m.lost.level, m.lost.label, m.reasons)),
    lostNote('span', 'fm-card-note fm-lost-note', m, now)
  )
}

function metric(label, value, sub, tone, sparkline, marker = null) {
  return h(
    'span',
    { class: 'fm-metric', data: { tone } },
    h('span', { class: 'fm-metric-label' }, label, marker),
    h('span', { class: 'fm-metric-row' }, big(value), sub ? h('span', { class: 'fm-sub' }, sub) : null),
    sparkline
  )
}

function skeletonMetrics() {
  const column = (labelWidth) =>
    h(
      'div',
      { class: 'fm-skel-col' },
      h('div', { class: 'fm-skel-bar', style: { width: labelWidth, height: '9px' } }),
      h('div', { class: 'fm-skel-bar', style: { width: '54px', height: '18px' } }),
      h('div', { class: 'fm-skel-bar', style: { height: '26px' } })
    )
  return h('div', { class: 'fm-skel-row' }, column('30px'), column('44px'))
}

/** `drag`: whether this card is the one lifted, and whether there are others to move it among
 *  (a lifted card follows the pointer, so it never slides like the rest). */
function card(m, now, drag = { lifted: false, movable: false }) {
  const props = {
    type: 'button',
    'data-key': `card:${m.id}`,
    'data-flip': drag.lifted ? null : '',
    'data-dragging': drag.lifted ? '' : null,
    'data-action': 'open',
    'data-id': m.id,
    'aria-label': cardAria(m, now),
    'aria-keyshortcuts': drag.movable ? 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight' : null
  }
  if (m.status === 'connecting') {
    return h(
      'button',
      { ...props, class: 'fm-card fm-card--waiting' },
      h('span', { class: 'fm-card-head' }, dot(m), h('span', { class: 'fm-name' }, m.name), h('span', { class: 'fm-state' }, '连接中…')),
      h('span', { class: 'fm-skel', 'aria-hidden': 'true' }, skeletonMetrics())
    )
  }
  if (!m.online && m.lost) return lostCard(m, now, props)
  if (!m.online) {
    const seen = lastSeenText(m)
    return h(
      'button',
      { ...props, class: 'fm-card fm-card--offline' },
      h('span', { class: 'fm-card-head' }, dot(m), h('span', { class: 'fm-name' }, m.name), h('span', { class: 'fm-state' }, '离线')),
      seen
        ? since('span', { class: 'fm-card-note' }, seen, m.lastSeenAt, now)
        : h('span', { class: 'fm-card-note' }, '尚未连接成功')
    )
  }
  return h(
    'button',
    { ...props, class: 'fm-card' },
    // Tags follow the name, which gives way (an ellipsis) before they do. The time and the level
    // stay together on the right at one width, so the ticking time never moves the name or tags,
    // and wrap together to a line of their own when the head is too narrow.
    h(
      'span',
      { class: 'fm-card-head' },
      dot(m),
      h('span', { class: 'fm-card-title' }, h('span', { class: 'fm-name' }, m.name), tag(m.tag), outdatedTag(m)),
      h('span', { class: 'fm-card-status' }, cardAgo(m, now), level(m.health, m.healthLabel, m.reasons))
    ),
    m.lost ? h('span', { class: 'fm-lost-line', data: { health: m.lost.level } }, m.lost.label, ' · ', lostNote('span', 'fm-lost-note', m, now)) : null,
    h(
      'span',
      { class: 'fm-metrics' },
      metric('CPU', m.cpu.pct, m.cpu.estimated ? (m.cpu.pct === null ? '无法估算' : '估算') : coresText(m), m.cpu.tone, spark(m.cpu, now, 'spark:cpu')),
      metric(m.mem.label, m.mem.reliable ? m.mem.pct : null, memSub(m, false), m.mem.tone, spark(m.mem, now, 'spark:mem'), pressureMarker(m))
    )
  )
}

function loadingGrid() {
  return h(
    'div',
    { class: 'fm-grid', role: 'status', 'aria-label': '正在加载设备', 'data-key': 'loading' },
    [1, 2, 3].map(() =>
      h(
        'div',
        { class: 'fm-skel fm-skel-card' },
        h(
          'div',
          { class: 'fm-skel-head' },
          h('div', { class: 'fm-skel-bar fm-skel-dot' }),
          h('div', { class: 'fm-skel-bar', style: { width: '42%', height: '12px' } }),
          h('div', { class: 'fm-skel-bar fm-skel-end', style: { width: '48px', height: '12px' } })
        ),
        skeletonMetrics()
      )
    )
  )
}

function emptyBlock() {
  return h(
    'div',
    { class: 'fm-empty', 'data-key': 'empty' },
    iconScreen(),
    h('h2', {}, '尚未配对其他设备'),
    h('p', {}, '配对另一台运行 Orca 的设备，即可在这里查看它的 CPU、内存和资源占用靠前的工作区。'),
    h('p', { class: 'fm-path' }, PAIR_PATH)
  )
}

/** The Orca CLI cannot be found or run: nothing paired can be found or read, so say why rather
 *  than "nothing paired". */
function cliProblemBlock(fleet) {
  return h(
    'div',
    { class: 'fm-section fm-message', role: 'alert', 'data-key': 'cli-problem' },
    h('h2', {}, 'Fleet Monitor 无法使用 Orca CLI'),
    h('p', { class: 'fm-error-text' }, fleet.cliError),
    h(
      'p',
      {},
      '暂时只能显示本机，无法查找或读取已配对设备。如果 Orca CLI 不在默认位置，请在 Fleet Monitor 设置中指定路径。'
    )
  )
}

function errorBlock(fleet) {
  return h(
    'div',
    { class: 'fm-section fm-message', 'data-key': 'error' },
    h('h2', {}, 'Fleet Monitor 无响应'),
    h('p', {}, `后台进程未响应${fleet.error ? `（${fleet.error}）` : ''}。面板每隔几秒会自动重试。`),
    h('button', { type: 'button', class: 'fm-btn fm-ghost', 'data-action': 'reload' }, '重试')
  )
}

function overview(fleet, ui, now) {
  const nodes = [overviewHeader(fleet, ui), pairHint(ui.pairOpen)]
  if (fleet.state === 'loading') {
    nodes.push(loadingGrid())
    return nodes
  }
  if (fleet.state === 'error') {
    nodes.push(errorBlock(fleet))
    return nodes
  }
  // In the person's order: the one being dragged, else the one kept (reorder.mjs).
  const movable = fleet.machines.length > 1
  const machines = inOrder(fleet.machines, ui.drag?.order ?? ui.order)
  nodes.push(h('div', { class: 'fm-grid', 'data-key': 'grid' }, machines.map((m) => card(m, now, { lifted: ui.drag?.id === m.id, movable }))))
  // Where a moved card went, for screen readers; present before any move, so the change is heard.
  nodes.push(h('p', { class: 'fm-sr', role: 'status', 'aria-live': 'polite', 'data-key': 'order-status' }, ui.orderSpoken))
  if (fleet.remotes === 0) nodes.push(fleet.cliError ? cliProblemBlock(fleet) : emptyBlock())
  else if (fleet.cliError) {
    nodes.push(h('p', { class: 'fm-notice', role: 'status', 'data-key': 'cli-error' }, `无法列出或读取已配对设备：${fleet.cliError}`))
  }
  if (fleet.omitted > 0) {
    const n = fleet.omitted
    nodes.push(
      h('p', { class: 'fm-notice', 'data-key': 'omitted' }, `单次返回的数据量有限，另有 ${n} 台已配对设备未显示。`)
    )
  }
  const foot = starFoot(fleet, ui)
  if (foot) nodes.push(foot)
  return nodes
}

/**
 * The quiet "Star on GitHub" link, below everything. Where this computer has the GitHub CLI, a
 * press stars the project with it and the link says so; where that fails, or there is no CLI, it
 * opens the project's page (only where the frame can: the desktop app). Orca opens a page only
 * within a few seconds of a press, so when a failed try took longer than that, the page is offered
 * as a link of its own.
 */
function starFoot(fleet, ui) {
  const version = fleet.version ? h('span', { class: 'fm-version', 'data-key': 'version', title: `Fleet Monitor ${fleet.version}` }, `v${fleet.version}`) : null
  // The person can turn the link off in settings (Show Star on GitHub); the version stays.
  const star = fleet.starLink === false ? null : starLink(ui)
  if (!star && !version) return null
  // The link on the left, the version on the right; the link's part announces its changing words.
  return h(
    'footer',
    { class: 'fm-foot', 'data-key': 'foot' },
    h('span', { class: 'fm-foot-star', 'data-key': 'foot-star', 'aria-live': 'polite' }, star),
    version
  )
}

function starLink(ui) {
  // Only in the desktop app, where the frame can open the page: Orca's browser and mobile clients
  // never had the link, and a press there would star from whatever computer runs the worker.
  if (!ui.canOpenExternal) return null
  // One button throughout, so the keyboard's focus stays on it as its words change; the footer
  // announces them. aria-disabled, not disabled: a disabled button drops focus to the page.
  const link = (action, label, more = {}) => h('button', { type: 'button', class: 'fm-foot-link', 'data-action': action, 'data-key': 'star', ...more }, label)
  if (ui.star === 'done') return link('star', '已在 GitHub 上加星，谢谢！', { 'aria-disabled': 'true' })
  if (ui.star === 'busy') return link('star', '正在加星…', { 'aria-disabled': 'true' })
  if (ui.star === 'failed') return link('star-open', '加星失败，前往 GitHub 查看')
  return link('star', '在 GitHub 上加星')
}

// --- detail ------------------------------------------------------------------------------------

function detailHeader(m, now, act, tab) {
  let subtitle
  if (m.status === 'connecting') subtitle = h('p', { class: 'fm-summary' }, '连接中…')
  else if (!m.online) {
    subtitle = m.lastSeenAt === null ? h('p', { class: 'fm-summary' }, '尚未连接成功') : since('p', { class: 'fm-summary' }, '上次在线：{ago}', m.lastSeenAt, now)
  } else if (m.updatedAt === null) subtitle = h('p', { class: 'fm-summary' }, m.tier === 'basic' ? '基础数据' : '等待读数')
  else subtitle = since('p', { class: 'fm-summary' }, m.tier === 'basic' ? '基础数据 · {ago}更新' : '{ago}更新', m.updatedAt, now)
  const reasons =
    m.online && m.reasons.length > 0 ? h('p', { class: 'fm-summary fm-reasons', data: { health: m.health }, title: m.reasons.join('；') }, `${m.healthLabel}：${m.reasons.join('；')}`) : null
  return h(
    'header',
    { class: 'fm-top fm-top--detail', 'data-key': `detail-top:${m.id}` },
    h(
      'button',
      { type: 'button', class: 'fm-icon-btn fm-ghost fm-back', 'data-action': 'back', 'aria-label': '返回设备列表', title: '返回' },
      iconBack()
    ),
    h(
      'div',
      { class: 'fm-detail-id' },
      h('div', { class: 'fm-detail-name-row' }, dot(m), h('h1', { class: 'fm-detail-name', title: m.name }, m.name), tag(m.tag)),
      subtitle,
      reasons
    ),
    m.online ? level(m.health, m.healthLabel) : m.lost ? level(m.lost.level, m.lost.label) : h('span', { class: 'fm-state' }, m.status === 'connecting' ? '连接中…' : '离线'),
    act?.tabs ? segControl(m.name, tab) : null
  )
}

/** At the top of a detail screen: this machine stopped answering, or its readings stopped, while
 *  its memory was elevated, with its last reading. */
function lostSection(m, now) {
  const lost = m.lost
  const heading = lost.how === 'stale' ? `${m.name} 的读数已中断` : `${m.name} 无响应`
  const why =
    lost.how === 'stale'
      ? 'Orca 仍能连接此设备，但内存不足时 Fleet Monitor 的读数中断了。设备内存可能即将耗尽。'
      : '设备在内存不足时失去响应，可能因内存耗尽而卡死。'
  return h(
    'section',
    { class: 'fm-section fm-lost', role: 'status', data: { health: lost.level }, 'data-key': 'lost' },
    h('h2', {}, heading),
    lostNote('p', 'fm-lost-note', m, now),
    h('p', {}, why)
  )
}

/**
 * A section's chart of the last 30 minutes: each minute's mean as a line in the colour of its level,
 * bands at the thresholds health judges it on (where it is judged), the range of each minute's
 * readings behind the line, the window's peak, and a slider that reads any minute (hover, or the
 * arrow keys). `what` names it: "CPU", "RAM used".
 */
function chart(metricModel, what, label, now, key) {
  const frame = frameOf(metricModel.trend, now, WINDOW_MS)
  const stats = metricModel.stats
  const peak = stats && frame.count >= 2 && Number.isFinite(stats.peakAt) ? { t: stats.peakAt, v: stats.peak } : null
  return h(
    'div',
    { class: metricModel.rule ? 'fm-chart fm-chart--ruled' : 'fm-chart' },
    chartSlot(
      { kind: 'detail', frame, rule: metricModel.rule, label, peak, range: true, scrub: `${what}，按分钟查看`, current: currentOf(metricModel) },
      { class: 'fm-plot', 'data-key': key }
    ),
    h('div', { class: 'fm-xaxis', 'aria-hidden': 'true' }, h('span', {}, '-30m'), h('span', {}, '-15m'), h('span', {}, '现在'))
  )
}

function statsText(stats) {
  return stats ? `平均 ${pct(stats.avg)}% · 峰值 ${pct(stats.peak)}%` : '暂无历史数据'
}

function chartLabel(what, value, stats) {
  const now = value === null ? '当前值未知' : `当前 ${pct(value)}%`
  return `${what} 最近 30 分钟：${now}${stats ? `，平均 ${pct(stats.avg)}%，峰值 ${pct(stats.peak)}%` : ''}`
}

/** Bars per row: past this, a group's cores wrap onto more rows (a 128-core server is four rows
 *  of 32), so a narrow panel never has to fit more bars side by side than it has room for. */
const CORES_PER_ROW = 32

function chunk(values, size) {
  const rows = []
  for (let i = 0; i < values.length; i += size) rows.push(values.slice(i, i + size))
  return rows
}

function cores(groups) {
  const total = groups.reduce((n, g) => n + g.values.length, 0)
  const note = groups.length > 1 && groups.every((g) => g.short) ? groups.map((g) => `${g.values.length}${g.short}`).join(' + ') : `${total} 核`
  const dense = total > 24
  // Every group gets the same number of rows, so bars keep one width across groups.
  const rowCount = Math.max(1, Math.ceil(total / CORES_PER_ROW))
  return h(
    'div',
    { class: 'fm-cores' },
    h('div', { class: 'fm-section-head fm-cores-head' }, h('h3', {}, '各核心负载'), h('span', { class: 'fm-sub fm-sub--xs' }, note)),
    h(
      'div',
      { class: 'fm-core-groups' },
      groups.map((g) => {
        const perRow = Math.max(1, Math.ceil(g.values.length / rowCount))
        const tones = chunk(g.tones, perRow)
        return h(
          'div',
          { class: 'fm-core-group', style: { 'flex-grow': perRow } },
          h(
            'div',
            {
              class: rowCount > 1 ? 'fm-core-rows fm-core-rows--multi' : 'fm-core-rows',
              role: 'img',
              'aria-label': `${g.label}负载：${g.values.map((v) => `${Math.round(v)}%`).join('、')}`
            },
            chunk(g.values, perRow).map((row, r) =>
              h(
                'div',
                { class: dense ? 'fm-core-bars fm-core-bars--dense' : 'fm-core-bars' },
                row.map((v, i) =>
                  h('div', { class: 'fm-core', data: { tone: tones[r][i] } }, h('div', { class: 'fm-core-fill', style: { transform: `scaleY(${Math.max(3, Math.min(100, v)) / 100})` } }))
                )
              )
            )
          ),
          h('div', { class: 'fm-core-label' }, g.label)
        )
      })
    )
  )
}

function estimateNote(m) {
  if (!m.cpu.estimated) return null
  return h(
    'p',
    { class: 'fm-note' },
    m.cpu.pct === null
      ? '无法估算：此设备没有提供平均负载（Windows 不提供此数据）。仅根据内存评估健康状况。'
      : 'CPU 使用率由平均负载估算，并非实测值。仅根据内存评估健康状况。'
  )
}

function cpuSection(m, now) {
  const sub = [coresText(m), m.cpu.estimated ? (m.cpu.pct === null ? '无法估算' : '估算') : ''].filter(Boolean).join(' · ')
  return h(
    'section',
    { class: 'fm-section', data: { tone: m.cpu.tone }, 'aria-label': 'CPU', 'data-key': 'cpu' },
    h('div', { class: 'fm-section-head' }, h('h2', {}, 'CPU'), sub ? h('span', { class: 'fm-sub' }, sub) : null),
    h('div', { class: 'fm-reading' }, big(m.cpu.pct, true), h('span', { class: 'fm-sub' }, statsText(m.cpu.stats))),
    estimateNote(m),
    chart(m.cpu, m.cpu.estimated ? 'CPU 估算值' : 'CPU', chartLabel(m.cpu.estimated ? 'CPU 估算值' : 'CPU', m.cpu.pct, m.cpu.stats), now, 'chart:cpu'),
    m.cpu.groups
      ? cores(m.cpu.groups)
      : m.cpu.coresHidden > 0
        ? h('p', { class: 'fm-note', 'data-key': 'cores-hidden' }, `超过 ${MAX_CORES_DRAWN} 核时不显示各核心负载。`)
        : null
  )
}

/** Page rates as a person reads them: "12", "0.4", "<0.1". */
function rate(value) {
  if (value === null || value === undefined) return '–'
  if (value > 0 && value < 0.1) return '<0.1'
  return value >= 10 ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
}

/** Rows under a Mac's own reading: what the RAM in use is made of, swap, and macOS's pressure. */
function macRows(m) {
  const mac = m.mem.mac
  const swapNote = [
    mac.swapTotalBytes !== null ? `共 ${size(mac.swapTotalBytes)}` : '',
    mac.swapInsPerSec || mac.swapOutsPerSec ? `换入 ${rate(mac.swapInsPerSec)} · 换出 ${rate(mac.swapOutsPerSec)} pages/s` : ''
  ]
    .filter(Boolean)
    .join(' · ')
  const level = mac.pressure
  const pressureValue = [
    level ? h('span', { class: 'fm-pressure-value', data: { health: level === 'critical' ? 'critical' : level === 'warning' ? 'strained' : 'ok' } }, PRESSURE_WORD[level]) : null,
    level && mac.availablePct !== null ? ' · ' : null,
    mac.availablePct !== null ? `可用 ${pct(mac.availablePct)}%` : null
  ]
  const rows = [
    { k: '应用内存', v: size(mac.appBytes) },
    { k: '联动内存', v: size(mac.wiredBytes) },
    { k: '压缩内存', v: size(mac.compressedBytes) },
    { k: '缓存文件', v: size(mac.cachedBytes) },
    { k: '已用交换空间', v: size(mac.swapUsedBytes), note: swapNote },
    { k: '内存压力', v: level || mac.availablePct !== null ? pressureValue : '–' }
  ]
  return h('dl', { class: 'fm-facts fm-mem-facts', 'data-key': 'mem-facts' }, rows.map(factRow))
}

/** Rows under a Windows computer's own reading, as Task Manager's memory page has them. */
function winRows(m) {
  const w = m.mem.win
  const rows = [
    { k: '使用中', v: size(w.inUseBytes) },
    { k: '可用', v: size(w.availableBytes) },
    { k: '已提交', v: size(w.committedBytes), note: w.committedBytes !== null && w.commitLimitBytes !== null ? `上限 ${size(w.commitLimitBytes)}` : '' },
    { k: '已缓存', v: size(w.cachedBytes) },
    { k: '分页池', v: size(w.pagedPoolBytes) },
    { k: '非分页池', v: size(w.nonPagedPoolBytes) }
  ]
  return h('dl', { class: 'fm-facts fm-mem-facts', 'data-key': 'mem-facts' }, rows.map(factRow))
}

const PRESSURE_NOTES = {
  install: '在该设备上安装 Fleet Monitor 即可查看实际 RAM 占用、交换空间和内存压力。',
  enable: '在该设备上启用 Fleet Monitor 即可查看实际 RAM 占用、交换空间和内存压力。',
  quiet: '收到该设备的 Fleet Monitor 读数后，即可查看实际 RAM 占用、交换空间和内存压力。',
  update: '将该设备上的 Fleet Monitor 更新至 1.1 或更高版本，即可查看实际 RAM 占用、交换空间和内存压力。',
  own: '暂时无法读取这台 Mac 的内存数据。'
}

function memorySection(m, now, suggest = null) {
  const value = m.mem.reliable ? m.mem.pct : null
  // A Mac's own reading, or a Windows computer's: RAM in use, as Activity Monitor or Task Manager.
  const used = m.mem.kind === 'used' || Boolean(m.mem.win)
  // With the install row on screen, it says what installing adds; the note does not repeat it.
  const note =
    m.mem.kind === 'pressure' && m.mem.pressureNote ? (m.mem.pressureNote === 'install' && m.install ? '' : PRESSURE_NOTES[m.mem.pressureNote]) : null
  return h(
    'section',
    { class: 'fm-section', data: { tone: m.mem.tone }, 'aria-label': m.mem.label, 'data-key': 'memory' },
    h('div', { class: 'fm-section-head' }, h('h2', {}, m.mem.label), h('span', { class: 'fm-sub' }, memSub(m, true))),
    h('div', { class: 'fm-reading' }, big(value, true), used ? h('span', { class: 'fm-sub' }, '已用') : null, h('span', { class: 'fm-sub' }, statsText(m.mem.stats))),
    suggestLine(suggest),
    note !== null ? h('p', { class: 'fm-note', 'data-key': 'pressure-note' }, `这里显示的是 Orca 读取的内存压力，并非 RAM 占用。${note}`) : null,
    m.mem.kind === 'unavailable'
      ? h('p', { class: 'fm-note', 'data-key': 'unavailable-note' }, '内存数据不可用：Orca 目前仅报告空闲内存，无法反映 RAM 占用或内存压力，因此不展示，也不计入健康评估。')
      : null,
    used && m.mem.carriedSec !== null
      ? h('p', { class: 'fm-note', 'data-key': 'carried-note' }, `无法读取该 Mac 的部分数据，已沿用 ${m.mem.carriedSec} 秒前的读数。`)
      : null,
    chart(m.mem, used ? 'RAM 占用' : m.mem.label, chartLabel(used ? 'RAM 占用' : m.mem.label, value, m.mem.stats), now, 'chart:mem'),
    used && m.mem.mac ? macRows(m) : null,
    m.mem.win ? winRows(m) : null
  )
}

function workspacesSection(m) {
  return h(
    'section',
    { class: 'fm-section', 'aria-label': '高占用工作区', 'data-key': 'workspaces' },
    h('h2', {}, '高占用工作区'),
    h('div', { class: 'fm-ws-head', 'aria-hidden': 'true' }, h('span', {}, '工作区'), h('span', {}, 'CPU'), h('span', {}, '内存')),
    h(
      'ol',
      { class: 'fm-ws-list' },
      m.workspaces.map((w) =>
        h(
          'li',
          { class: 'fm-ws', 'data-key': `ws:${w.id}`, 'data-flip': '', 'aria-label': `${w.name}：CPU ${share(w.cpuPct)}，内存 ${size(w.memBytes)}` },
          h('span', { class: 'fm-ws-name', title: w.repo ? `${w.name} (${w.repo})` : w.name }, w.name),
          h('span', { class: 'fm-ws-cpu' }, share(w.cpuPct)),
          h('span', { class: 'fm-ws-mem' }, size(w.memBytes)),
          h('span', { class: 'fm-ws-bar', 'aria-hidden': 'true' }, h('span', { style: { width: `${Math.min(100, Math.max(2, w.cpuPct))}%` } }))
        )
      )
    )
  )
}

const INSTALL_TEXT = {
  absent: '在此设备上安装 Fleet Monitor，查看实测 CPU、活动和进程',
  installed: '此设备已安装 Fleet Monitor，但未运行',
  quiet: '此设备正在运行 Fleet Monitor，但未收到读数'
}
/** On a Mac, installing it also replaces Orca's memory pressure figure with RAM in use. */
const INSTALL_TEXT_MAC = {
  ...INSTALL_TEXT,
  absent: '在此设备上安装 Fleet Monitor，查看实际 RAM 占用、活动和进程'
}

/** The install row's body, drawn closed too (hidden) so the toggle's aria-controls names it. One
 *  install row is shown at a time, so its id is fixed: a machine id is remote text. */
const INSTALL_BODY_ID = 'fm-install-body'

function installBody(m, ui, open) {
  const hint = m.install
  const props = { class: 'fm-install-body', id: INSTALL_BODY_ID, hidden: !open }
  if (hint.reason === 'installed') {
    return h('div', props, h('p', {}, '请在该设备的 Orca 插件设置中启用 Fleet Monitor，约半分钟后即可查看详情。'))
  }
  if (hint.reason === 'quiet') {
    return h(
      'div',
      props,
      h('p', {}, '请在该设备的 Fleet Monitor 设置中检查并开启“发布本机读数”。')
    )
  }
  if (!hint.command) {
    // Neither its name nor its id can go into a command safely: say what to do instead.
    return h(
      'div',
      props,
      h(
        'p',
        {},
        `设备名无法安全地用于命令。请先在本机运行 ${hint.launcher ?? 'orca'} environment list 查找设备 ID，再运行 ${hint.launcher ?? 'orca'} plugin install ${INSTALL_SOURCE} --environment=<that id>（将 <that id> 替换为设备 ID）。`
      )
    )
  }
  return h(
    'div',
    props,
    h(
      'p',
      {},
      '请在本机运行此命令。Orca 将列出 Fleet Monitor 请求的权限并给出授权命令。只有执行授权命令后才会安装。'
    ),
    commandBox(m, ui, hint.command)
  )
}

/** A command to run on this computer, with a Copy button (the copy action finds it by the machine's
 *  id: its install command, or the update command of an out-of-date one). */
function commandBox(m, ui, command) {
  const copied = (ui.copied.get(m.id) ?? 0) > Date.now()
  const failed = ui.copyFailed.has(m.id)
  return [
    h(
      'div',
      { class: 'fm-command' },
      // Short words stay whole when the command wraps (no break inside --environment); a word
      // too long for a narrow panel may still break.
      h(
        'code',
        { 'data-command': m.id },
        command.split(' ').map((word, i) => [i > 0 ? ' ' : null, word.length <= 18 ? h('span', { class: 'fm-word' }, word) : word])
      ),
      h(
        'button',
        { type: 'button', class: 'fm-copy fm-ghost', 'data-action': 'copy', 'data-id': m.id, 'aria-label': copied ? '已复制' : '复制命令' },
        copied ? '已复制' : '复制'
      )
    ),
    failed ? h('p', { class: 'fm-note' }, '复制失败，已选中命令。请按 ⌘C 或 Ctrl+C 复制。') : null,
    // Present before anything is copied, so the change is announced.
    h(
      'p',
      { class: 'fm-sr', role: 'status', 'aria-live': 'polite', 'data-key': 'copy-status' },
      copied ? '已复制命令' : failed ? '复制失败，已选中命令。' : ''
    )
  ]
}

/**
 * At the top of a machine's detail when its Fleet Monitor is behind the newest one any machine runs:
 * which it runs, which is newer and where, and the command that updates it. Machines on different
 * versions read and report different things (an older one may lack activity, RAM in use, …).
 */
function versionWarning(m, ui) {
  const fm = m.fleetMonitor
  if (!fm?.outdated || !fm.newest) return null
  const runs = fm.version ? `Fleet Monitor ${fm.version}` : `Fleet Monitor（早于 ${FIRST_VERSIONED}）`
  const where = m.local ? '本机使用的是' : '此设备使用的是'
  return h(
    'section',
    { class: 'fm-section fm-version-warn', 'aria-label': 'Fleet Monitor 版本较旧', 'data-key': 'version-warn' },
    h('h2', {}, '此设备的 Fleet Monitor 版本较旧'),
    h('p', {}, `${where} ${runs}，${fm.newestOn ?? '另一台设备'} 使用的是 ${fm.newest}。请更新，以便所有设备提供相同的指标。`),
    fm.update
      ? commandBox(m, ui, fm.update)
      : h('p', { class: 'fm-note' }, m.local ? '请在本机的 Orca 插件设置中更新。' : '请在该设备的 Orca 插件设置中更新。')
  )
}

function installRow(m, ui) {
  const open = ui.installOpen.has(m.id)
  return h(
    'div',
    { class: open ? 'fm-install is-open' : 'fm-install', 'data-key': 'install' },
    h(
      'button',
      {
        type: 'button',
        class: 'fm-install-toggle fm-ghost',
        'data-action': 'install',
        'data-id': m.id,
        'aria-expanded': open ? 'true' : 'false',
        'aria-controls': INSTALL_BODY_ID
      },
      iconDownload(),
      h('span', { class: 'fm-install-text' }, (m.install.mac ? INSTALL_TEXT_MAC : INSTALL_TEXT)[m.install.reason]),
      iconChevron()
    ),
    installBody(m, ui, open)
  )
}

function factRow(f) {
  return h('div', { class: 'fm-fact' }, h('dt', {}, f.k), h('dd', {}, f.v, f.note ? h('span', { class: 'fm-fact-note' }, f.note) : null))
}

function factsSection(key, title, facts) {
  return h(
    'section',
    { class: 'fm-section', 'aria-label': title, 'data-key': `facts:${key}` },
    h('h2', {}, title),
    h('dl', { class: 'fm-facts' }, facts.map(factRow))
  )
}

function chipLabel(m) {
  return m.platform === 'darwin' && /apple/i.test(m.chip ?? '') ? '芯片' : 'CPU'
}

/** The CPU's and the GPU's temperature, in °C or, with the setting on, °F. A Windows machine's
 *  is its hottest ACPI thermal zone, which is often not the CPU's, so it says so. A GPU at rest
 *  whose sensors are off (Apple silicon) has its row, with a dash; a figure the machine does not
 *  report has none. */
function tempFacts(m, fahrenheit) {
  const t = m.temp
  if (!t) return []
  const facts = []
  if (t.cpuC !== null) facts.push(t.cpuZone ? { k: '热区温度', v: temperature(t.cpuC, fahrenheit), note: 'ACPI，不一定是 CPU 温度' } : { k: 'CPU 温度', v: temperature(t.cpuC, fahrenheit) })
  if (t.gpuC !== null || t.gpuOff) facts.push({ k: 'GPU 温度', v: temperature(t.gpuC, fahrenheit), note: t.gpuOff ? '空闲' : '' })
  return facts
}

function systemFacts(m, fahrenheit) {
  const facts = []
  if (m.tier === 'basic') {
    if (m.cores) facts.push({ k: '核心数', v: String(m.cores) })
  } else if (m.chip) facts.push({ k: chipLabel(m), v: m.chip })
  if (m.load) {
    const full = m.load.five !== null && m.load.fifteen !== null
    facts.push({ k: '平均负载', v: loads(m.load), note: full ? '1m · 5m · 15m' : '1m' })
  }
  facts.push(...tempFacts(m, fahrenheit))
  if (m.uptimeSec !== null) facts.push({ k: '运行时间', v: duration(m.uptimeSec) })
  if (m.orca) facts.push({ k: 'Orca 自身', v: `${share(m.orca.cpuPct)} CPU · ${size(m.orca.memBytes)}` })
  const fm = m.fleetMonitor
  if (fm) {
    const version = fm.version ?? (fm.legacy ? `早于 ${FIRST_VERSIONED}` : '未知')
    facts.push({
      k: 'Fleet Monitor',
      v: fm.outdated ? h('span', { class: 'fm-version-old' }, version) : version,
      note: fm.outdated ? `版本较旧 · 设备中最新为 ${fm.newest}` : ''
    })
  }
  return facts
}

function offlineSection(m, ui, now) {
  const retrying = ui.retrying.has(m.id)
  const seen = m.lastSeenAt !== null
  return h(
    'section',
    { class: 'fm-section fm-offline', 'data-key': 'offline' },
    h(
      'div',
      { class: 'fm-offline-row' },
      iconOffline(),
      h(
        'div',
        { class: 'fm-offline-text' },
        h('h2', {}, `${m.name} 已离线`),
        seen
          ? since('p', {}, '上次在线：{ago}。重新连接后将恢复实时图表。', m.lastSeenAt, now)
          : h('p', {}, '自 Fleet Monitor 启动以来，Orca 尚未连接到此设备。连接后将显示实时图表。'),
        m.error ? h('p', { class: 'fm-error-text' }, m.error) : null
      )
    ),
    h(
      'button',
      // aria-disabled, not disabled: a disabled button drops keyboard focus to the page.
      { type: 'button', class: 'fm-btn fm-ghost', 'data-action': 'retry', 'data-id': m.id, 'aria-disabled': retrying ? 'true' : null },
      retrying ? '正在重试…' : '重新连接'
    )
  )
}

function lastKnownFacts(m) {
  const facts = []
  if (m.lastKnown.cpuPct !== null) facts.push({ k: 'CPU', v: `${pct(m.lastKnown.cpuPct)}%` })
  if (m.lastKnown.memPct !== null) {
    const mem = memSub(m, true)
    facts.push({ k: m.mem.label, v: mem ? `${pct(m.lastKnown.memPct)}% · ${mem}` : `${pct(m.lastKnown.memPct)}%` })
  }
  if (m.chip) facts.push({ k: chipLabel(m), v: m.chip })
  return facts
}

/** The Activity tab: the tiles, then the Processes card. */
function activitySections(m, act, ui, now, list) {
  const sections = [tilesSection(act.tiles)]
  if (act.processes) {
    sections.push(
      processesSection(act.processes, {
        ...list,
        open: ui.openKey,
        machineName: m.name,
        announce: ui.announce,
        since: (tagName, props, template, at) => since(tagName, props, template, at, now)
      })
    )
  }
  return sections.filter(Boolean)
}

function detail(m, ui, now, act, list, fahrenheit) {
  const sections = []
  const tab = act?.tabs ? ui.tab : 'overview'
  // Out of date here: said first on either tab, with the command that updates it.
  const warning = m.online ? versionWarning(m, ui) : null
  if (tab === 'activity') {
    if (warning) sections.push(warning)
    sections.push(...activitySections(m, act, ui, now, list))
    // Why part of this tab is missing (a Windows machine whose PowerShell cannot run the reader).
    if (act?.notice) sections.push(h('p', { class: 'fm-notice', 'data-key': 'activity-notice' }, act.notice))
  } else if (m.status === 'connecting') {
    sections.push(h('section', { class: 'fm-section fm-skel', 'aria-label': '连接中', 'data-key': 'waiting' }, skeletonMetrics()))
  } else if (!m.online) {
    if (m.lost) sections.push(lostSection(m, now))
    sections.push(offlineSection(m, ui, now))
    const facts = lastKnownFacts(m)
    if (facts.length > 0) sections.push(factsSection('Last known', '上次读数', facts))
  } else {
    if (m.lost) sections.push(lostSection(m, now))
    if (warning) sections.push(warning)
    sections.push(cpuSection(m, now), memorySection(m, now, act?.suggest ?? null))
    if (ui.canSpeed) sections.push(h('section', {
      class: 'fm-section fm-speed', 'aria-label': 'Agent Speed', 'data-key': 'speed', 'data-island': ''
    }))
    if (m.workspaces.length > 0) sections.push(workspacesSection(m))
    if (m.install) sections.push(installRow(m, ui))
    const facts = systemFacts(m, fahrenheit)
    if (facts.length > 0) sections.push(factsSection('System', '系统', facts))
    if (act?.notice) sections.push(h('p', { class: 'fm-notice', 'data-key': 'activity-notice' }, act.notice))
  }
  const panel = act?.tabs ? { role: 'tabpanel', id: TAB_PANEL_ID, 'aria-labelledby': TAB_IDS[tab] } : {}
  return [detailHeader(m, now, act, tab), h('div', { class: 'fm-sections', 'data-key': `sections:${m.id}`, ...panel }, sections)]
}

// --- mounting ----------------------------------------------------------------------------------

/** A field, where a typed "/" is text rather than the search shortcut. */
function isField(node) {
  return node instanceof Element && (['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName) || node.isContentEditable === true)
}

/** How long after typing stops the live region says how many processes match. */
const ANNOUNCE_MS = 500
const TAB_ORDER = ['overview', 'activity']

/**
 * Draws the panel into `root` and keeps it current. `binding` is createFleetBinding(...); a
 * machine's process list is watched through `binding.watchProcesses` only while that machine's
 * Activity tab is on screen.
 * Other options are test seams: `now`, `setInterval`, `clearInterval`, `setTimeout`.
 */
export function mountFleetView(
  root,
  {
    binding,
    now = () => Date.now(),
    setInterval: every = setInterval,
    clearInterval: stop = clearInterval,
    setTimeout: later = setTimeout,
    openExternal = null,
    frame = typeof globalThis.requestAnimationFrame === 'function' ? (fn) => globalThis.requestAnimationFrame(fn) : null,
    clock = () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()),
    reducedMotion = () => typeof globalThis.matchMedia !== 'function' || globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches,
    order: orderStore = createOrderStore()
  } = {}
) {
  const doc = root.ownerDocument
  const motionOn = () => !reducedMotion()
  const hidden = () => doc.visibilityState === 'hidden'
  const charts = createCharts({ frame, clock, motion: motionOn, hidden })
  const motion = createMotion({ frame, clock, motion: motionOn, hidden })
  /** The screen last drawn: rows slide only within one screen. */
  let screen = null
  /** Counts changes of screen, so each knows whether it is still the newest. */
  let navSeq = 0
  let speedCard = null
  const ui = {
    canSpeed: typeof binding.watchSpeed === 'function' && typeof binding.openSpeed === 'function',
    canOpenExternal: typeof openExternal === 'function',
    /** The binding can ask the worker to star; whether this computer can is the fleet's `canStar`. */
    canStar: typeof binding?.star === 'function',
    /** 'idle', then 'busy' while the worker tries, then 'done' or 'failed'. */
    star: 'idle',
    nav: { view: 'overview', id: null },
    pairOpen: false,
    installOpen: new Set(),
    copied: new Map(),
    copyFailed: new Set(),
    retrying: new Set(),
    overviewScroll: 0,
    // A machine's detail: its tab and its Processes card. All of it is forgotten when the machine
    // is left, so every machine opens on Overview with the list sorted by CPU.
    tab: 'overview',
    sort: 'cpu',
    sortShown: 'cpu',
    query: '',
    showAll: false,
    /** The open row's key; one at a time. */
    openKey: null,
    /** The row holding the list's one tab stop. */
    rowFocus: null,
    /** The list's last order, as keys: kept while a row is open or focus is inside the list. */
    held: null,
    matches: 0,
    announce: '',
    /** Machine id → the newest answer binding.watchProcesses gave for it. */
    lists: new Map(),
    /** The process list being watched: { id, stop }, or null. */
    watch: null,
    /** The overview's order as kept, by machine id; empty until a card is first moved. */
    order: orderStore.load() ?? [],
    /** A card being dragged: { id, from, order }, the order when it lifted and as it stands. */
    drag: null,
    /** Where the last moved card went, said once. */
    orderSpoken: ''
  }
  /** Drags the overview's cards; made before the first draw, which it follows. */
  let cardDrag = null
  let announceToken = 0
  let view = binding.current()
  /** This frame's clock moved onto the worker's, which history and "last seen" times use. */
  const workerNow = () => now() + (Number.isFinite(view?.clockOffsetMs) ? view.clockOffsetMs : 0)
  let fleet = toFleet(view, workerNow())

  /**
   * Opens the project's page; resolves false when Orca would not. Orca opens a page only within a
   * few seconds of a press in this frame, and asks the person before a host the first time (their
   * "no" is an answer, not a failure).
   */
  function openRepository() {
    if (typeof openExternal !== 'function') return Promise.resolve(false)
    try {
      return Promise.resolve(openExternal(REPOSITORY_URL)).then(
        (answer) => !(answer && answer.opened === false && answer.reason !== 'cancelled'),
        () => false
      )
    } catch {
      // Not offered after all: nothing to open.
      return Promise.resolve(false)
    }
  }

  function resetActivity() {
    Object.assign(ui, { tab: 'overview', sort: 'cpu', sortShown: 'cpu', query: '', showAll: false, openKey: null, rowFocus: null, held: null, matches: 0, announce: '' })
    ui.lists = new Map()
    announceToken += 1
  }

  /** The order holds still while a row is open or focus is inside the list. */
  function listHeld() {
    if (ui.openKey !== null) return true
    const list = root.querySelector('.fm-procs')
    const active = doc.activeElement
    return Boolean(list && active && list.contains(active))
  }

  /** The rows to draw (ordered, searched, cut), how many matched, and which row is the tab stop. */
  function arrange(p) {
    if (p.state !== 'ready') return { shown: [], matches: 0, tabStop: null }
    const ordered = arrangeRows(p.rows, p.sort, ui.held && listHeld() ? ui.held : null)
    ui.held = ordered.map((r) => r.key)
    const matched = matchRows(ordered, p.query)
    const shown = ui.showAll ? matched : matched.slice(0, FIRST_ROWS)
    const keys = new Set(shown.map((r) => r.key))
    if (ui.openKey !== null && !keys.has(ui.openKey)) ui.openKey = null
    ui.matches = matched.length
    const tabStop = [ui.rowFocus, ui.openKey].find((k) => k !== null && keys.has(k)) ?? shown[0]?.key ?? null
    return { shown, matches: matched.length, tabStop }
  }

  let drawing = false
  let redraw = false
  function draw() {
    drawing = true
    try {
      drawOnce()
    } finally {
      drawing = false
    }
    if (redraw) {
      redraw = false
      draw()
    }
  }

  function drawOnce() {
    const t = workerNow()
    fleet = toFleet(view, t)
    if (ui.nav.view === 'detail' && fleet.state === 'live' && !fleet.machines.some((m) => m.id === ui.nav.id)) {
      ui.nav = { view: 'overview', id: null }
      resetActivity()
    }
    const machine = ui.nav.view === 'detail' ? fleet.machines.find((m) => m.id === ui.nav.id) : null
    let act = null
    let list = null
    if (machine) {
      act = toActivityModel({ machine, list: ui.lists.get(machine.id), ui: { sort: ui.sort, query: ui.query }, now: t })
      if (!act.tabs) ui.tab = 'overview'
      if (ui.tab === 'activity' && act.processes) {
        ui.sortShown = act.processes.sort
        list = arrange(act.processes)
      }
    }
    const next = machine ? `detail:${machine.id}:${act?.tabs ? ui.tab : 'overview'}` : 'overview'
    const same = next === screen
    screen = next
    if (same) motion.measure(root)
    root.dataset.screen = machine ? 'detail' : 'overview'
    morphChildren(root, machine ? detail(machine, ui, t, act, list, fleet.fahrenheit) : overview(fleet, ui, t))
    charts.sync(root)
    motion.settle(root, { moved: same })
    syncFields()
    watch(machine, act)
    const slot = root.querySelector('.fm-speed')
    if (slot !== (speedCard?.slot ?? null)) {
      speedCard?.stop()
      speedCard = slot ? { slot, stop: mountSpeedCard(slot, machine, binding) } : null
    }
    cardDrag?.sync()
  }

  /**
   * Changes screen (`update` draws the new one), sliding the old one out and the new one in where
   * the browser can (view transitions) and motion is welcome; `after` runs once the new screen is
   * in the page: scrolling and focus must wait for it. Without, it all happens at once.
   */
  function changeScreen(direction, update, after, animate = true) {
    const start = typeof doc.startViewTransition === 'function' && animate && motionOn() && !hidden()
    if (!start) {
      update()
      after()
      return
    }
    const html = doc.documentElement
    html.dataset.fmNav = direction
    // Only the newest change of screen owns the direction: an earlier one finishing late (it was
    // cut short by this one) must not clear it.
    const mine = (navSeq += 1)
    const clean = () => {
      if (navSeq === mine) delete html.dataset.fmNav
    }
    try {
      const transition = doc.startViewTransition(update)
      transition.updateCallbackDone.then(after, after)
      // A transition skipped by the next one (a quick back and forth) rejects these: nothing to do.
      transition.ready?.catch?.(() => {})
      transition.finished.then(clean, clean)
    } catch {
      // Refused (another transition, a hidden frame): change at once.
      delete html.dataset.fmNav
      update()
      after()
    }
  }

  /** Morphing sets attributes only: the search text and the sort are properties of their fields. */
  function syncFields() {
    const input = root.querySelector('[data-input="search"]')
    if (input && input.value !== ui.query) input.value = ui.query
    const select = root.querySelector('[data-input="sort"]')
    if (select && select.value !== ui.sortShown) select.value = ui.sortShown
  }

  /** Watches the shown machine's process list while its Activity tab is on screen (the binding
   *  asks for it on its own beat, never while the panel is hidden); stops when the tab hides or
   *  the machine changes. */
  function watch(machine, act) {
    const id = machine && ui.tab === 'activity' && act?.processes && typeof binding.watchProcesses === 'function' ? machine.id : null
    if (ui.watch?.id === id) return
    if (ui.watch) {
      // A list from before is not shown as current when the tab comes back: it loads again.
      ui.watch.stop()
      ui.lists.delete(ui.watch.id)
    }
    ui.watch = null
    if (id === null) return
    const run = { id, stop: () => {} }
    ui.watch = run
    run.stop = binding.watchProcesses(id, (answer) => {
      if (ui.watch !== run) return
      ui.lists.set(id, answer)
      if (drawing) redraw = true
      else draw()
    })
  }

  function focusSoon(selector) {
    const node = root.querySelector(selector)
    if (node instanceof HTMLElement) node.focus({ preventScroll: true })
  }

  /** `moveFocus` is for a person's click or key: focus follows to the new screen's control, and the
   *  screens slide. A call from code (the preview) changes at once. */
  function open(id, moveFocus = true) {
    cardDrag?.cancel()
    ui.orderSpoken = ''
    ui.overviewScroll = window.scrollY
    ui.nav = { view: 'detail', id }
    resetActivity()
    changeScreen(
      'forward',
      draw,
      () => {
        window.scrollTo(0, 0)
        if (moveFocus) focusSoon('[data-action="back"]')
      },
      moveFocus
    )
  }

  function back(moveFocus = true) {
    const id = ui.nav.id
    ui.nav = { view: 'overview', id: null }
    resetActivity()
    const scroll = ui.overviewScroll
    changeScreen(
      'back',
      draw,
      () => {
        window.scrollTo(0, scroll)
        if (id && moveFocus) focusSoon(`[data-action="open"][data-id="${CSS.escape(id)}"]`)
      },
      moveFocus
    )
  }

  /** Overview or Activity. Switching keeps the header, scrolls to the top and closes an open row. */
  function selectTab(tab, moveFocus = false, animate = true) {
    const focus = () => {
      if (moveFocus) focusSoon(`#${TAB_IDS[ui.tab]}`)
    }
    if (ui.tab === tab) {
      focus()
      return
    }
    const direction = TAB_ORDER.indexOf(tab) > TAB_ORDER.indexOf(ui.tab) ? 'forward' : 'back'
    ui.tab = tab
    ui.openKey = null
    ui.rowFocus = null
    ui.held = null
    ui.announce = ''
    changeScreen(
      direction,
      draw,
      () => {
        window.scrollTo(0, 0)
        focus()
      },
      animate
    )
  }

  function clearSearch(focusField) {
    ui.query = ''
    ui.announce = ''
    announceToken += 1
    draw()
    if (focusField) focusSoon('[data-input="search"]')
  }

  function copy(id) {
    const m = fleet.machines.find((x) => x.id === id)
    // A basic machine's install command, or an out-of-date one's update command: never both.
    const command = m?.install?.command ?? (m?.fleetMonitor?.outdated ? m.fleetMonitor.update : null)
    if (!command) return
    if (copyText(command)) {
      ui.copyFailed.delete(id)
      ui.copied.set(id, Date.now() + COPIED_MS)
      draw()
      later(draw, COPIED_MS + 50)
    } else {
      ui.copyFailed.add(id)
      draw()
      const code = root.querySelector(`[data-command="${CSS.escape(id)}"]`)
      if (code) selectText(code)
    }
  }

  function retry(id) {
    if (ui.retrying.has(id)) return
    ui.retrying.add(id)
    draw()
    void binding.retry(id).finally(() =>
      later(() => {
        ui.retrying.delete(id)
        draw()
      }, RETRY_SETTLE_MS)
    )
  }

  /** The overview's ids as they stand. */
  const shownIds = () => inOrder(fleet.machines, ui.order).map((m) => m.id)

  /** "Build Box, place 2 of 5". */
  function placeSpoken(id, ids) {
    const name = fleet.machines.find((m) => m.id === id)?.name ?? '设备'
    return `${name}，第 ${ids.indexOf(id) + 1} 台，共 ${ids.length} 台`
  }

  /** Keeps `ids` as the overview's order, said for screen readers as it now stands (a machine may
   *  have come or gone while a card was dragged). */
  function keepOrder(id, ids) {
    ui.order = mergeOrder(ids, ui.order)
    orderStore.save(ui.order)
    ui.orderSpoken = placeSpoken(id, shownIds())
  }

  /** A draw that moves cards, with the page held where it was: Chromium scrolls it when a focused
   *  card is moved (the CSS turns its scroll anchoring off in the grid too). */
  function drawInPlace() {
    const y = window.scrollY
    draw()
    if (window.scrollY !== y) window.scrollTo(0, y)
  }

  /** Alt and an arrow key: the focused card one place earlier (up, left) or later (down, right). */
  function moveCard(id, by) {
    const ids = shownIds()
    const at = ids.indexOf(id)
    const to = Math.max(0, Math.min(ids.length - 1, at + by))
    if (at < 0 || to === at) return
    keepOrder(id, moved(ids, id, to))
    drawInPlace()
    // Moving a node can drop the focus held in it: it stays on the card, which stays in view.
    const selector = `[data-action="open"][data-id="${CSS.escape(id)}"]`
    focusSoon(selector)
    revealCard(root, root.querySelector(selector))
  }

  cardDrag = createCardDrag({
    root,
    doc,
    later,
    frame,
    motion: () => motionOn() && !hidden(),
    canDrag: () => ui.nav.view === 'overview' && fleet.state === 'live' && fleet.machines.length > 1,
    begin(id) {
      const ids = shownIds()
      ui.drag = { id, from: ids, order: ids }
      drawInPlace()
    },
    move(ids) {
      if (!ui.drag) return
      ui.drag.order = ids
      drawInPlace()
    },
    end(commit) {
      const drag = ui.drag
      ui.drag = null
      // Kept only when it changed: a card put back where it was leaves the order as it was.
      if (commit && drag && drag.order.join('\n') !== drag.from.join('\n')) keepOrder(drag.id, drag.order)
      // Called off from inside a draw (its card is gone): drawn again once that one is done.
      if (drawing) redraw = true
      else drawInPlace()
    }
  })

  // Another Fleet Monitor panel (another window) moved a card.
  const stopOrderWatch =
    orderStore.onChange?.(() => {
      ui.order = orderStore.load() ?? []
      if (!ui.drag) draw()
    }) ?? (() => {})

  root.addEventListener('click', (event) => {
    // The release that ends a drag is not a press of the card.
    if (cardDrag.consumeClick(event)) return
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null
    if (!target || !root.contains(target) || target.hasAttribute('disabled') || target.getAttribute('aria-disabled') === 'true') return
    const id = target.getAttribute('data-id') ?? ''
    switch (target.getAttribute('data-action')) {
      case 'open':
        open(id)
        break
      case 'back':
        back()
        break
      case 'tab':
        if (TAB_ORDER.includes(target.getAttribute('data-tab'))) selectTab(target.getAttribute('data-tab'))
        break
      case 'proc':
        ui.openKey = ui.openKey === id ? null : id
        ui.rowFocus = id
        draw()
        break
      case 'clear-search':
        clearSearch(true)
        break
      case 'show-all':
        ui.showAll = true
        draw()
        break
      case 'show-fewer':
        // Back to the first rows; a row open or focused further down goes with the rest (arrange).
        ui.showAll = false
        draw()
        break
      case 'pair':
        ui.pairOpen = !ui.pairOpen
        draw()
        break
      case 'install':
        if (ui.installOpen.has(id)) ui.installOpen.delete(id)
        else ui.installOpen.add(id)
        draw()
        break
      case 'copy':
        copy(id)
        break
      case 'retry':
        retry(id)
        break
      case 'reload':
        void binding.refresh()
        break
      case 'star':
        // With the GitHub CLI on this computer, the worker stars the project for the person.
        if (ui.canStar && ui.star === 'idle' && fleet.canStar === true) {
          ui.star = 'busy'
          draw()
          void Promise.resolve()
            .then(() => binding.star())
            .catch(() => false)
            .then((starred) => {
              if (starred === true) return 'done'
              // Could not star from here: the page instead, at once. Orca opens it only while the
              // press is still fresh; past that, the link below offers it for a press of its own.
              return openRepository().then((opened) => (opened ? 'idle' : 'failed'))
            })
            .then((state) => {
              ui.star = state
              draw()
            })
          break
        }
        void openRepository()
        break
      case 'star-open':
        void openRepository().then((opened) => {
          if (!opened) return
          ui.star = 'idle'
          draw()
        })
        break
    }
  })

  // Search as typed; the live region says how many match once typing stops.
  root.addEventListener('input', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.getAttribute('data-input') !== 'search') return
    ui.query = String(target.value ?? '')
    draw()
    const token = ++announceToken
    later(() => {
      if (token !== announceToken) return
      ui.announce = ui.query.trim() ? matchesSpoken(ui.matches, ui.query) : ''
      draw()
    }, ANNOUNCE_MS)
  })

  root.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.getAttribute('data-input') !== 'sort') return
    const sort = String(target.value ?? '')
    if (!SORT_SPOKEN[sort]) return
    ui.sort = sort
    // A sort a person chose applies at once, held order or not.
    ui.held = null
    ui.announce = SORT_SPOKEN[sort]
    draw()
  })

  // The list's one tab stop follows focus (roving tabindex).
  root.addEventListener('focusin', (event) => {
    const row = event.target instanceof Element ? event.target.closest('.fm-proc-row') : null
    const key = row?.getAttribute('data-id') ?? null
    if (key !== null && key !== ui.rowFocus) {
      ui.rowFocus = key
      draw()
    }
  })

  function onTabKey(target, event) {
    const at = TAB_ORDER.indexOf(target.getAttribute('data-tab') ?? '')
    const next = { ArrowRight: TAB_ORDER[(at + 1) % 2], ArrowLeft: TAB_ORDER[(at + 1) % 2], Home: 'overview', End: 'activity' }[event.key]
    if (!next || at < 0) return
    event.preventDefault?.()
    selectTab(next, true)
  }

  function onRowKey(target, event) {
    const rows = [...root.querySelectorAll('.fm-procs .fm-proc-row')]
    const at = rows.indexOf(target)
    if (at < 0) return
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[event.key]
    if (to === undefined) return
    event.preventDefault?.()
    const row = rows[Math.max(0, Math.min(rows.length - 1, to))]
    ui.rowFocus = row.getAttribute('data-id')
    draw()
    row.focus({ preventScroll: false })
  }

  /** Esc, innermost first: clear the search, else close the open row, else go back. */
  function onEscape(event) {
    if (ui.nav.view === 'detail') {
      if (ui.tab === 'activity' && ui.query) {
        event.preventDefault?.()
        const active = doc.activeElement
        clearSearch(active instanceof Element && active.getAttribute('data-input') === 'search')
        return
      }
      if (ui.tab === 'activity' && ui.openKey !== null) {
        const key = ui.openKey
        ui.openKey = null
        draw()
        focusSoon(`.fm-proc-row[data-id="${CSS.escape(key)}"]`)
        return
      }
      back()
    } else if (ui.pairOpen) {
      ui.pairOpen = false
      draw()
      focusSoon('[data-action="pair"]')
    }
  }

  doc.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return
    if (event.key === 'Escape') {
      // A drag first: Escape puts the card back where it was.
      if (cardDrag.cancel()) {
        event.preventDefault?.()
        return
      }
      onEscape(event)
      return
    }
    if (ui.nav.view === 'overview') {
      const by = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key]
      const card = event.target instanceof Element && root.contains(event.target) ? event.target.closest('.fm-grid [data-action="open"][data-id]') : null
      if (by && card && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && !cardDrag.dragging()) {
        event.preventDefault?.()
        moveCard(card.getAttribute('data-id'), by)
      }
      return
    }
    if (ui.nav.view !== 'detail') return
    const target = event.target instanceof Element && root.contains(event.target) ? event.target : null
    if (event.key === '/' && ui.tab === 'activity' && !isField(doc.activeElement) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const field = root.querySelector('[data-input="search"]')
      if (field instanceof HTMLElement) {
        event.preventDefault?.()
        field.focus()
      }
      return
    }
    if (target?.getAttribute('role') === 'tab') onTabKey(target, event)
    else if (target?.matches('.fm-proc-row')) onRowKey(target, event)
  })

  // "Updated 4s ago" and friends move every second without redrawing the rest.
  const ticker = every(() => {
    if (doc.visibilityState === 'hidden') return
    const t = workerNow()
    for (const node of root.querySelectorAll('[data-since]')) {
      const at = Number(node.getAttribute('data-since'))
      const text = fillAgo(node.getAttribute('data-template') ?? '{ago}', at, t)
      if (node.textContent !== text) node.textContent = text
    }
  }, 1_000)

  const unsubscribe = binding.subscribe((next) => {
    view = next
    draw()
  })

  return {
    /** For tests and the preview: the model last drawn. */
    model: () => fleet,
    /** Shows one machine's detail, or the overview with no id, without moving focus. */
    show: (id) => (id ? open(id, false) : back(false)),
    /** For the preview: shows a tab of the machine on screen, without moving focus. */
    showTab: (tab) => selectTab(tab, false, false),
    dispose() {
      stop(ticker)
      speedCard?.stop()
      ui.watch?.stop()
      ui.watch = null
      cardDrag.dispose()
      stopOrderWatch()
      unsubscribe()
    }
  }
}
