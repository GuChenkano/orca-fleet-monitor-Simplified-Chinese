# Changelog

简中版从上游 1.5.1 分出，独立编号。[简中版发布页](https://github.com/GuChenkano/orca-fleet-monitor-Simplified-Chinese/releases) · [上游发布页](https://github.com/mswdev/orca-fleet-monitor/releases)

## [1.5.3](https://github.com/GuChenkano/orca-fleet-monitor-Simplified-Chinese/releases/tag/v1.5.3) · 2026-12-17

- 在「设备 → 概览」的内存卡下方新增 **Agent Speed**。表盘、生成状态、工具数和今日统计只显示所选设备的读数。
- 可切换 1、2、5 分钟曲线，用鼠标悬停或方向键查看每秒读数。点击「完整面板」查看来源、Agent 列表和历史，独立面板保留自己的主机选择。
- 远端未分享、读数过期或采集关闭时显示对应提示。离开概览即停止卡片刷新，不改变后台采集设置。
- 本次公开发布包含 1.5.2 的全部简中功能。相对 1.5.2 未增加权限，采集、WSL、分享和接收仍默认关闭。安装、隐私与退回方式见 [README](README.md)。

## 1.5.2 · 简中本地版

- 增加独立的 Agent 速度面板，显示生成速度、来源、Agent、每日用量、费用估算和默认网卡流量。
- 新增 23 个来源的分批日志回算、日汇总持久化及可选的 WSL 与配对设备统计。采集、WSL、分享和接收默认关闭。
- 原有 Fleet 设备面板、设置、内存提醒和读数发布保持独立。安装、隐私与回退方式见中文 README。

## 1.5.1 · 简中基线

- 汉化设备面板、图表、进程筛选、内存提醒、设置及命令。下方为上游原始版本记录。

## 1.5.1

- A new setting, **Show Star on GitHub**, hides the Star on GitHub link at the foot of the panel when you turn it off. The version number stays.
- 1.5.1 asks for no new access, so an update keeps its approval.

893 tests.

## 1.5.0

Your own order of machines on the overview, and the CPU's and the GPU's temperatures.

### Your own order

- Drag a machine's card on the overview to a new place. There is nothing to turn on, and a click still opens the card. On a touch screen, hold a card for a moment before you drag it, so a swipe still scrolls. Near the top or bottom of the panel, a dragged card scrolls it, and Escape puts the card back where it was.
- With the keyboard, Alt (Option on a Mac) and an arrow key move the focused card one place, and screen readers hear where it went.
- The order is kept in the panel's own storage on each computer, so it survives closing the panel, restarting Orca and updating Fleet Monitor. Machines you pair later come after the ones you placed. Until you move a card, the order is the same as before: this computer first, then the others by name. Fleet Monitor asks for no new access to keep it.

### Temperatures

- A machine's System section has the CPU's and the GPU's temperature, after its load average, in °C. A new setting, **Temperatures in Fahrenheit**, shows them in °F.
- Nothing needs administrator rights or an install. A Mac reads the SMC keys its chip has, from the M1 to the M6, the A18 Pro and Intel; Linux reads the kernel's hardware sensors and `nvidia-smi`. Each is read about every 30 seconds, and on a Mac not while memory pressure is critical.
- Windows gives the CPU's own temperature only with administrator rights, so a Windows machine has a **Thermal zone** row instead: its hottest ACPI thermal zone, which is often the motherboard's. A Windows desktop with an NVIDIA GPU has the GPU's temperature from `nvidia-smi`; a laptop's NVIDIA GPU is not asked, as asking would wake it from sleep.
- A GPU that switches its sensors off when idle, as an M2 Pro's does, has a row that says "idle".
- An M2's CPU row stays while the Mac is quiet. An M2 Max's cores switch their sensors off then, E-cores too, so its CPU figure comes from sensors beside the cores that read the whole time.
- A Windows desktop's NVIDIA GPU has its temperature when Fleet Monitor runs in Orca. Orca starts a plugin with only a few environment variables, and `nvidia-smi` could not start NVIDIA's driver library without `ProgramFiles`, so the row was missing; it is now given one.
- A paired machine sends its temperatures in its beacon. Older versions ignore them, and a machine on an older version shows no temperature rows.

### Updating

Update each machine from **Settings → Plugins** in Orca on that machine. From a terminal on it, a copy installed from the catalog updates with `orca plugin update mswdev.fleet-monitor --environment local` (`orca-ide` instead of `orca` on Linux). 1.5.0 asks for no new access, so an update keeps its approval. A machine's temperatures need 1.5.0 both on that machine and on the computer showing it. The order of the cards is kept by each computer that shows them.

890 tests.

## 1.4.0

Charts that show what health was doing, a panel that moves smoothly, every disk by name, and which version each machine runs.

### Charts

- Each part of a CPU or memory line is drawn in the colour of the level it was at, so a machine that was strained ten minutes ago and is fine now shows both.
- Faint bands mark the thresholds health is judged on. CPU uses the CPU thresholds. RAM in use on a Mac has one band, at the **RAM used busy at** setting, because its strained and critical come from memory pressure, which that chart does not plot. Memory pressure and other machines' memory use the memory thresholds. A CPU estimate from the load average stays one colour with no bands, because it is never judged.
- A soft band behind the line shows each minute's lowest and highest reading, and the window's peak is marked where it happened.
- Point at a chart, or tab to it and use the arrow keys, to read any minute: how long ago, its average, its level and its range. Screen readers hear the same.
- Lines are smoothed without ever rising above a reading, a dot marks the newest reading, and detail charts are taller.
- A reading at an OK level is drawn in the same green as an OK machine's dot. Orca's theme accent is its text colour, so before this a healthy machine's charts, bars and dots were plain white in a dark theme and black in a light one. On a tinted theme where the green would be hard to see, the panel picks a colour that stands out.

### Colours

- Four new settings, **OK colour**, **Busy colour**, **Strained colour** and **Critical colour**, let you pick your own colour for each level, for example if you are colour-blind and cannot tell the green from the orange or red. Type a hex code such as `#0072b2` or a colour name such as `blue`. The panel changes as soon as you do, in light and dark themes alike, and leave one empty to keep Fleet Monitor's own.

### Motion

- Charts glide to each new reading, and a detail chart rises from its baseline when it opens. Minutes are counted on the clock, so the chart scrolls as time passes instead of redrawing.
- Figures count up or down to their new values, per-core bars and meters grow and shrink, and level colours fade into each other.
- Workspace and process rows that change place slide there, on lists of up to 60 rows.
- Opening a machine, going back and switching between Overview and Activity slide the screen.
- With the system's reduce motion setting on, nothing moves. Between readings no animation runs.

### Disks

- The Activity tab shows how full each local disk is, by name, up to eight. On a Mac these are the startup disk and the other volumes Finder shows that can be written to; APFS volumes that share one disk's space are one row. On Linux they are the filesystems on the machine's own disks and its ZFS pools (each pool's space as `zfs list` gives it), without boot partitions, snaps or container storage. On Windows they are the fixed drives, named as Explorer names them, such as `Data (D:)`, and fixed volumes mounted in a folder. Network shares are never included.
- With one disk, the tile names it. With several, a wide **Disks** tile has a row for each, coloured busy from 90% full and strained from 95%. Read and write speed stays the total over every disk.

### Versions

- The foot of the overview shows this computer's version of Fleet Monitor, with **Star on GitHub** moved to the left.
- A machine's detail lists the version it runs under **System**.
- When a machine runs an older version than another, its card has a red **Outdated Version** tag, and its detail opens with a red notice naming the newer version and where it runs, and how to update it there: a Copy button for the exact `orca plugin update` command when the panel can tell how it was installed, or where to find it in settings when it cannot. This computer can be the one behind too.
- Fleet Monitor 1.4 publishes its version. A paired machine on an older version shows as older than 1.4.0. One whose version cannot be told is never called out of date.

### The overview

- Each card shows how long ago its newest reading came, counting up every second, so you can see machines updating without opening them.
- The ticking time keeps one width, so it never moves the machine's name or tags such as **This Mac** beside it.
- The memory pressure word wraps in a narrow panel instead of pushing it sideways.

### Updating

Update each machine from **Settings → Plugins** in Orca on that machine. From a terminal on it, a copy installed from the catalog updates with `orca plugin update mswdev.fleet-monitor --environment local` (`orca-ide` instead of `orca` on Linux); approve when it asks. Once this computer runs 1.4.0, a machine that is behind says how to update it, with the exact command when the panel can tell how it was installed. Disk names and versions need 1.4.0 both on the machine and on the computer showing it.

831 tests.
