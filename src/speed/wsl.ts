import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function wsl(args: string[], signal: AbortSignal): Promise<Buffer> {
  const exe = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe')
  const { stdout } = await run(exe, args, { encoding: 'buffer', windowsHide: true, timeout: 5000, maxBuffer: 65_536, signal })
  return stdout
}

// Agent Speed REMOTE §12.3. Probe before each WSL scan. No cached UNC path
// is touched after a distribution disappears from the running list.
export async function runningWslHomes(signal: AbortSignal, query = wsl): Promise<string[]> {
  const raw = await query(['--list', '--running', '--quiet'], signal)
  const utf16 = (raw[0] === 255 && raw[1] === 254) || raw.subarray(0, 64).some((v, i) => i % 2 === 1 && v === 0)
  const lines = raw.toString(utf16 ? 'utf16le' : 'utf8').replaceAll('\0', '').split(/\r?\n/)
  const homes: string[] = []
  for (const line of lines) {
    const name = line.trim().replace(/^\* /, '')
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(name)) continue
    const result = await query(['--distribution', name, '--exec', '/usr/bin/printenv', 'HOME'], signal)
    const home = result.toString('utf8').trim()
    if (/^\/(?:root|home\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63})$/.test(home)) {
      homes.push(win32.join('\\\\wsl.localhost\\' + name, home))
    }
  }
  return homes
}
