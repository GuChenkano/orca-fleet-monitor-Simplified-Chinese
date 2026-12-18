import { join } from 'node:path'
import { digest } from './data.ts'

export const PAIRING_CHECK_MS = 5000
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export type Pairing = { id: string; key: string; runtimeId: string; online: boolean; remoteNow: number }

/** 名称、地址和排序不构成授权依据；重新配对、替换服务端或变更配对修订均需重新确认。 */
export function pairingKey(e: Record<string, unknown>): string | undefined {
  if (![e.id, e.pairedDeviceId, e.runtimeId].every(s => typeof s === 'string' && uuid.test(s)) ||
      !Number.isSafeInteger(e.pairingRevision) || Number(e.pairingRevision) < 1) return
  return digest(`fleet-terminal-v1:${e.id}:${e.pairedDeviceId}:${e.runtimeId}:${e.pairingRevision}`)
}

/** 正式安装按完整配置目录和发布者隔离，只有严格匹配的内容哈希段允许跨版本变化。 */
export function grantPath(home: string, file: string): string {
  // 盘符路径在 Windows 中不区分大小写；大小写差异不应使已撤销的授权复活。
  const entry = /^[a-z]:[\\/]/i.test(file) ? file.replaceAll('\\', '/').toLowerCase() : file
  const installed = /^(.*[\\/]plugins[\\/][a-z0-9_-]+\.fleet-monitor)[\\/](?:[a-f0-9]{64}|current)[\\/]src[\\/]worker\.ts$/i.exec(entry)
  // 独立版本域：旧代码的绝对路径授权不推断为新安装的授权。
  const scope = installed ? 'install:' + installed[1] : 'dev:' + entry
  return join(home, '.orca', 'fleet-monitor', 'paired-' + digest('v2:' + scope) + '.json')
}
