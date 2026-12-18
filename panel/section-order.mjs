import { h, s } from './dom.mjs'
import { t } from './i18n.mjs'
import { inOrder, moved } from './reorder.mjs'

const sortable = new Set(['cpu', 'memory', 'speed', 'workspaces', 'facts:System'])

/** 仅替换可见卡片的槽位，其他设备上才有的卡片留在原位；忽略旧版误存的告警。 */
export function mergeSectionOrder(shown, saved) {
  const visible = new Set(shown)
  const order = saved.filter(id => sortable.has(id))
  // 第一次就从缺卡的设备排序时，未写过的隐藏卡也有自己的默认槽位。
  for (const [index, id] of [...sortable].entries()) if (!order.includes(id)) order.splice(index, 0, id)
  let next = 0
  return order.map(id => visible.has(id) ? shown[next++] : id)
}

/** 为概览整张卡片添加独立手柄，图表和正文保留原有交互。 */
export function decorateSections(sections, order) {
  const cards = sections.map(node => ({ id: node.getAttribute('data-key'), node })).filter(item => sortable.has(item.id))
  const ordered = inOrder(cards, order)
  let next = 0
  for (const [index, node] of sections.entries()) {
    if (!sortable.has(node.getAttribute('data-key'))) continue
    const { id, node: section } = ordered[next++]
    sections[index] = section
    section.setAttribute('data-section-id', id)
    const handle = sectionHandle(id)
    // DOM 岛由 Speed 卡片自行保留手柄，其余卡片随 morph 更新。
    if (!section.hasAttribute('data-island')) section.insertBefore(handle, section.childNodes[0] ?? null)
  }
}

/** 可聚焦的六点拖拽手柄，支持键盘调整。 */
export function sectionHandle(id) {
  return h('button', { type: 'button', class: 'fm-section-handle',
    'data-section-handle': id, title: t('sections.drag'), 'aria-label': t('sections.drag'),
    'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown' },
  s('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' },
    [4, 8, 12].flatMap(cy => [5, 10].map(cx => s('circle', { cx, cy, r: 1.2 })))))
}

/** 只从手柄启动 Pointer Events 拖拽，适配 Orca HTML 面板的原生拖放限制。 */
export function createSectionDrag({ root, changed, refresh, frame = null, win = globalThis.window }) {
  const doc = root.ownerDocument
  let drag = null
  let scheduled = false
  const cards = () => [...root.querySelectorAll('.fm-sections [data-section-id]')]
  const ids = () => cards().map(el => el.getAttribute('data-section-id'))

  function sync() {
    if (!drag) return
    const { card } = drag
    // 换设备即使有同名卡片也不能继续拖动；可见卡片集合改变时同样取消。
    if (!root.contains(card) || ids().join() !== (drag.order ?? drag.before).join()) return finish(false)
    card.style.removeProperty('transform')
    if (!drag.active) return
    const rect = card.getBoundingClientRect()
    card.classList.add('fm-section-dragging')
    card.style.setProperty('transform', `translateY(${drag.y - drag.grab - rect.top}px)`)
  }

  function track() {
    if (!drag?.active) return
    const all = cards()
    const from = all.indexOf(drag.card)
    if (from < 0) return finish(false)
    let to = from
    for (let index = 0; index < all.length; index++) {
      if (index === from) continue
      const rect = all[index].getBoundingClientRect()
      const mid = (rect.top + rect.bottom) / 2
      if (index < from && drag.y < mid) { to = index; break }
      if (index > from && drag.y > mid) to = index
    }
    if (to !== from) {
      drag.order = moved(ids(), drag.id, to)
      refresh()
    }
    sync()
  }

  function scrollFrame() {
    scheduled = false
    if (!drag?.active) return
    const top = root.querySelector('.fm-top')?.getBoundingClientRect().bottom ?? 0
    const by = drag.y < top + 40 ? -12 : drag.y > win.innerHeight - 40 ? 12 : 0
    if (by && typeof win.scrollBy === 'function') {
      const before = win.scrollY
      win.scrollBy({ top: by, behavior: 'instant' })
      if (before !== win.scrollY) track()
    }
    if (frame) { scheduled = true; frame(scrollFrame) }
  }

  function finish(commit, redraw = true) {
    if (!drag) return
    const previous = drag
    const { card, order } = previous
    drag = null
    card.classList.remove('fm-section-dragging')
    card.style.removeProperty('transform')
    if (root.hasPointerCapture?.(previous.pointer)) root.releasePointerCapture(previous.pointer)
    if (commit && order && order.join() !== previous.before.join()) changed(order)
    if (order && redraw) refresh()
  }

  function down(event) {
    const handle = event.target.closest?.('[data-section-handle]')
    if (!handle || !root.contains(handle) || event.button !== 0 || event.isPrimary === false || drag) return
    const card = handle.closest('[data-section-id]')
    if (!card) return
    event.preventDefault()
    handle.focus({ preventScroll: true })
    drag = { card, id: card.getAttribute('data-section-id'), pointer: event.pointerId,
      start: event.clientY, y: event.clientY, grab: event.clientY - card.getBoundingClientRect().top,
      active: false, before: ids() }
    root.setPointerCapture?.(event.pointerId)
  }

  function move(event) {
    if (!drag || event.pointerId !== drag.pointer) return
    if (event.pointerType === 'mouse' && event.buttons === 0) return finish(false)
    drag.y = event.clientY
    if (!drag.active && Math.abs(drag.y - drag.start) < 5) return
    drag.active = true
    event.preventDefault()
    track()
    if (frame && !scheduled) { scheduled = true; frame(scrollFrame) }
  }
  function up(event) {
    if (event.pointerId !== drag?.pointer) return
    const outside = event.clientX < 0 || event.clientY < 0 || event.clientX >= win.innerWidth || event.clientY >= win.innerHeight
    finish(!outside)
  }
  const cancel = event => { if (event.pointerId === drag?.pointer) finish(false) }
  const blur = () => finish(false)
  function key(event) {
    if (event.key === 'Escape' && drag) {
      event.preventDefault()
      event.stopImmediatePropagation()
      finish(false)
      return
    }
    const handle = event.target.closest?.('[data-section-handle]')
    const by = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    if (drag || !handle || !root.contains(handle) || !event.altKey || !by) return
    event.preventDefault()
    const id = handle.getAttribute('data-section-handle')
    const order = ids()
    const to = order.indexOf(id) + by
    if (to < 0 || to >= order.length) return
    changed(moved(order, id, to))
    refresh()
    root.querySelector(`[data-section-handle="${id}"]`)?.focus({ preventScroll: true })
  }
  root.addEventListener('pointerdown', down)
  doc.addEventListener('pointermove', move)
  doc.addEventListener('pointerup', up)
  doc.addEventListener('pointercancel', cancel)
  root.addEventListener('lostpointercapture', cancel)
  doc.addEventListener('keydown', key, true)
  win?.addEventListener?.('blur', blur)
  return { sync, order: () => drag?.order, dispose() {
    finish(false, false)
    root.removeEventListener('pointerdown', down)
    doc.removeEventListener('pointermove', move)
    doc.removeEventListener('pointerup', up)
    doc.removeEventListener('pointercancel', cancel)
    root.removeEventListener('lostpointercapture', cancel)
    doc.removeEventListener('keydown', key, true)
    win?.removeEventListener?.('blur', blur)
  } }
}
