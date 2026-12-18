import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { brotliCompressSync, constants } from 'node:zlib'

// 只打包插件中固定的采集、计量与序列化模块，不读取工作区、配置或任何用户文件。
let cached: string | undefined
function payload(): string {
  if (cached) return cached
  const files = [
    '../cadence', 'collector', 'sources', 'engine', 'pair', 'data',
    ...['agents', 'daily', 'estimate', 'live', 'prices', 'pricing', 'quotas'].map(n => 'engine/' + n),
    ...['antigravity', 'bitfun', 'buddy', 'claude', 'codex', 'discovery', 'droid', 'hermes', 'journals', 'session', 'sqlite', 'zstd'].map(n => 'sources/' + n)
  ]
  const units = Object.fromEntries(files.map(name => [new URL(name + '.ts', 'fleet:/speed/').href,
    readFileSync(new URL(name + '.ts', import.meta.url), 'utf8')]))
  cached = brotliCompressSync(JSON.stringify(units), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).toString('base64')
  return cached
}

/** 固定引导器先校验完整包；不接受路径、命令、脚本参数。断连没有续租时连同外壳自行退出。 */
export function collectorProgram(run: string) {
  if (!/^[0-9a-f]{16}$/.test(run)) throw new Error('无效批次')
  const data = payload()
  const hash = createHash('sha256').update(data).digest('hex')
  const boot = `
    const input=process.stdin,M=require('node:module'),stop=()=>process.exit(1);
    process.on('uncaughtException',stop).on('unhandledRejection',stop);
    if(process.platform!=='win32'||!M.registerHooks||!M.stripTypeScriptTypes)stop();
    let buf='',lease=setTimeout(stop,25000);
    input.setRawMode(true);
    input.setEncoding('ascii').on('end',stop).on('data',function load(chunk){
      buf+=chunk;
      if(buf.length<${data.length})return;
      if(require('node:crypto').createHash('sha256').update(buf).digest('hex')!=='${hash}')stop();
      input.off('data',load).on('data',x=>{if(x==='.')lease.refresh();else stop()});
      lease.refresh();
      const modules=JSON.parse(require('node:zlib').brotliDecompressSync(Buffer.from(buf,'base64')));
      buf='';
      M.registerHooks({
        resolve(s,c,next){if(s.startsWith('node:'))return next(s,c);const url=new URL(s,c.parentURL).href;if(!Object.hasOwn(modules,url))stop();return {url,shortCircuit:true}},
        load(url,c,next){if(url.startsWith('node:'))return next(url,c);return {format:'module',source:M.stripTypeScriptTypes(modules[url]),shortCircuit:true}}
      });
      import('fleet:/speed/collector.ts').then(m=>m.collect('${run}'))
    });
    console.log('FM'+'READY'+'${run}');`
  const command = `cd /d %SystemRoot% && set "NODE_OPTIONS=" && node.exe --no-warnings -e "${boot.replace(/\s*\n\s*/g, '')}" & exit`
  return { command, chunks: data.match(/.{1,24000}/g)! }
}
