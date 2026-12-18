# 本地开发与验证

简中版独立编号。1.6.2 在[简中版 1.5.3](https://github.com/GuChenkano/orca-fleet-monitor-Simplified-Chinese/tree/fea2e486980feb3ca0fd1b9e9effc7af6bab40a3) 的基础上合入 [Fleet Monitor v1.6.1](https://github.com/mswdev/orca-fleet-monitor/tree/eff8516be9966ece9137d490ba31e1e1da66e6da)。安装、权限、历史位置和回退见 [README](../README.md)。

## 开发与检查

在可信源码的隔离副本中，使用 Node.js 24、npm、Git 和带插件开发命令的 Orca CLI。以下为 PowerShell 命令；用户安装运行包无需 npm。

```powershell
chcp 65001
npm install --ignore-scripts --no-audit --no-fund
npm run typecheck
npm test
npm run validate
orca plugin check . --json
Get-ChildItem -Path panel/locales/*.mjs -Exclude index.mjs | ForEach-Object {
  node tools/check-locale.mjs $_.FullName
  if ($LASTEXITCODE -ne 0) { throw "语言检查失败：$($_.Name)" }
}
```

- `npm run typecheck` 先生成本地 Orca 类型再检查 TypeScript。`npm test` 使用 Orca 测试工具；`plugin check` 不替代 HTML 面板交互验收。语言检查覆盖键、占位符和复数形式，不保证译文质量。
- `npm run preview` 提供本机预览服务，打开 `http://127.0.0.1:4173/tools/preview/` 查看示例界面。用模拟数据覆盖窄侧栏、深浅色、键盘、断流和取消拖动；不要把含真实数据的录屏或快照放进发布树。
- 可用 [Agent Speed 固定版本](https://github.com/zoefix/agent-speed/tree/19dc20fa3dcc8b7b7e81425e0c91c3bea6d0fa08) 的公开样例：向 `tools/speed-sources-fixtures.mjs` 传入 `spec/fixtures`，向 `tools/speed-engine-check.mjs` 传入 `spec`。`tools/speed-sources-cli.mjs` 另需自行准备的脱敏样本目录。不要使用真实账号或日志作夹具。

## 读数与交互

- `speed.overview` 仅在首页可见时按秒读取缓存，不另起扫描。tok/s 使用近 3 秒输出量，含估算时加 `≈`；活跃请求统计生成中的请求，不含工具执行或空闲。当前没有有效采样时显示缺测，不能从今日总量推断空闲。
- 实测和估算序列按采样秒对齐。两张 30 分钟趋势图按设备和指标分别保存峰值与末点，不补造采样。离线、缺测或过期后清空旧趋势。独立速度页默认显示所有主机，`agent-speed` 闪电状态项始终显示合计，点击执行 `speed.show`；关闭采集隐藏该项。原 `fleet` 状态栏与健康告警独立。
- 概览手柄支持拖动及 Alt+上/下键；失焦、切机、窗口外释放或按 Escape 取消。有效放下后才保存到 `fleet-monitor.sections`，首页设备顺序仍用 `fleet-monitor.order`。告警固定置顶，隐藏卡保留槽位。

## 配对采集与数据边界

- 单机授权要求配对的 Windows 无头 Orca、可用的本地原生主工作区、配对终端、`cmd.exe` 和 Node.js 24。临时终端 `Fleet · Agent Speed` 以远端用户身份执行采集程序，在内存中加载经 SHA-256 核对的模块，不在远端安装插件或开启日志分享。仅使用远端当前用户的默认来源目录，不套用本机自定义来源、账号别名或 WSL 设置。遇到目录联接或符号链接时跳过受限路径。
- 授权文件位于 `~/.orca/fleet-monitor/paired-*.json`，按本机用户和独立版本域隔离。正式安装仅识别 `<Orca 数据目录>/plugins/<发布者>.fleet-monitor/<64 位十六进制内容哈希或 current>/src/worker.ts`，以完整数据目录和发布者区分，不以变动的版本目录区分；其余按完整入口路径隔离。不会自动导入旧文件。授权保存环境、配对设备、配对修订和运行时身份组合的指纹。改名不授权新设备；身份改变需要重新确认。创建与续租前复核配对。关闭采集只暂停；撤销保留历史，保存失败时应重试，不能据此假定重启后仍停采。
- 远端约每秒扫描，本机约每 5 秒批读；约每 10 秒续租，无法正常关闭时采集程序在停止续租约 25 秒后退出。断流重连会重建内存游标，较大历史分批回放。数据库分页或等待只暂缓相应来源的历史，分批文件回放期间保护已有历史。
- `src/speed/collector.ts` 在编码前清空 Agent 行和额度。`src/speed/pair.ts` 与 `src/speed/data.ts` 编码采样和发送时间、批次与序号、回放及可用状态、速率、估算占比、计数、趋势、按来源统计和日汇总，含费用估算、缺价数、峰值时间及计量时长。每帧还可带最近 5 分钟内结束的最多 32 条实测响应的来源、计量起止时间、输出 token 数和去重指纹；上限按帧计算。指纹可关联同一响应，时间可反映活动规律。
- 只有直采额外分批发送已完成响应的日期、来源、指纹、输入和输出量、请求数、实测时长和费用估算。每帧最多 192 条，压缩前整帧上限 19456 字符；配对分享日志仍限 7168 字符，不含该页。历史页不含逐条起止时间。按配对、日期和来源合并唯一指纹，持久化指纹与合计，不保存每条用量；轮换后补上未见过的响应，不将旧合计再叠加到冷扫，也不把历史重新填入实时曲线。停存时只在内存合并。
- 断流期间若丢失了尚未同步指纹的日志，只能保留已知的完整汇总和已收到的指纹并集，不能精确归因未收到的部分。等待分页结束或重连补齐；旧版汇总也不会凭空生成响应指纹。运行 `npm test` 使用隔离的多页合成记录和模拟的安装切换、撤销失败及重试，不代表在真实设备上验证。
- 直采不回传原始日志、对话、密钥、项目、模型或额度。日志分享通道的可见字段更多，详见[跨机与隐私](../README.md#跨机与隐私)。同一设备优先直采；消息重发不刷新采样寿命，旧发送端缺少的时间信息无法追溯。修改任一通道的字段时务必同时检查授权提示、设置说明和文档。

## 构建运行包

先确认工作树干净并完成上述检查。打包脚本根据 Git 跟踪清单复制**磁盘内容**，不要在带有未提交改动的目录中构建。输出路径须为仓库外的新目录。

```powershell
$release = Join-Path $env:TEMP ("fleet-dist-" + [guid]::NewGuid().ToString("N"))
.\tools\package-speed.ps1 -ReleaseDirectory $release
```

脚本校验解压前后每个文件的 SHA-256，并对两个目录执行离线 `validate` 和 `inspect`。复核版本、插件键、许可、内容哈希和 ZIP 摘要。GitHub 自动源码包来自整个标签树，需另查提交身份、历史、文档及媒体；运行包不含测试、开发说明和构建依赖。不要把校验目录、私有日志或测试报告随包发布。
