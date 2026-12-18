import { h } from '../dom.mjs'
import { t } from '../i18n.mjs'

/** 操作区与打开详情的按钮并列，避免嵌套按钮、拖动卡片或重绘时意外授权。 */
export function accessCard(card, machine, metric, ui) {
  const access = metric?.access
  if (!access) return card
  const { key, state, granted } = access
  const pending = state === 'revokePending'
  const open = ui.accessOpen === key
  const enable = metric.state === 'disabled'
  const button = (action, label, disabled = false) => h('button', { type: 'button', class: 'fm-ghost',
    'data-action': 'remote', 'data-id': machine.id, 'data-grant': key, 'data-op': action,
    'aria-expanded': action === 'toggle' ? String(open) : null, disabled: disabled || !!ui.accessBusy }, label)
  const status = state === 'starting' ? t('speed.state.loading') : state === 'paused' ? t(`speed.state.${enable ? 'disabled' : 'offline'}`)
    : state === 'retry' ? t('view.offlineSection.retrying') : t(`speed.remote.${state}`)
  return h('div', { class: 'fm-device', 'data-key': `device:${machine.id}` }, card,
    h('div', { class: 'fm-access' },
      button('toggle', granted ? `Agent · ${status}` : status),
      open && h('p', { class: 'fm-note' }, t('speed.remote.scope', { name: machine.name })),
      open && state === 'unsupported' && h('p', { class: 'fm-note' }, t('speed.remote.requires')),
      pending && h('p', { role: 'alert', class: 'fm-note' }, t('speed.remote.revokeWarning')),
      pending && h('div', { class: 'fm-access-actions' }, button('revoke', t('speed.remote.retryRevoke'))),
      open && !pending && h('div', { class: 'fm-access-actions' },
        enable ? button('enable', t('speed.remote.enable')) : granted ? button('reconnect', t('view.offlineSection.retry'), !machine.online)
          : button('grant', t('speed.remote.grant'), !machine.online),
        granted && button('revoke', t('speed.remote.revoke'))),
      !pending && ui.accessError === key && h('p', { role: 'alert', class: 'fm-note' }, t('speed.remote.error'))))
}
