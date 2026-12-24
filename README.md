# muse-usage · 用量与账单

一个 Muse Space 面板：把你的 Muse 用量、额外 token 和工作区存储放在一页里看，手机和电脑都能打开。Apple 设计 + iOS 液态玻璃风格，默认 50% 透明，设置里可调透明度、模糊和轻音效。

## 功能

- **本周剩余**：大字显示剩余百分比、进度条、重置时间和实时倒计时；剩余低于阈值（默认 15%）时在主聊天提醒一次，每周期不重复。
- **预算与预测**：平均每小时可用多少个百分点；完整记录满 3 天后给出保守预测，数据不足时明确说暂不预测。
- **今日用量**：今日已记录消耗（占周额度的百分点）、每小时柱状图、和昨日同期的对比。
- **额外 token**：紧凑小栏显示余额（中文单位万/亿），展开看今日与近 7 天净变化。
- **用量趋势**：7 / 14 / 30 天与本周期切换，每日柱状图、虚线日均、点哪天只高亮那根柱；含记录以来累计与历史周期归档。
- **工作区存储**：磁盘总量/已用/可用、文件分类构成、大文件清单（最大的 30 个文件，可展开和重新扫描）。
- 打开自动同步、每小时定时同步、手动刷新；同步状态（正常/延迟/失败）一眼可见。

## 数据口径（重要）

Muse 官方只公布周额度已用百分比、重置时间和额外 token 余额，不公布每日/每小时 token 明细，也不公布对话 / Space 构建 / 后台自动的分类拆分和生图生视频用量。

因此本项目：

- 本周剩余/已用、重置时间、额外 token 余额为**官方真实值**；
- 今日、小时、趋势、累计为**快照差值估算**：每次同步存一条周已用百分比快照，相邻差值按百分点累计，不换算 token；
- 首次快照只建基线，不把当时的已用百分比算作今日消耗；跨日缺口单列「未分配」，不硬塞给某一天；
- 分类拆分与生图/生视频因官方不公布，显示「—」，不编造数字；
- 额外 token 只报余额与净变化，没有可靠发放总量就不显示已用百分比。

## 安装 / 使用

这是一个 Muse TypeScript Space（React 客户端 + server actions + Drizzle/SQLite），在 Muse 里作为 Space 运行：

1. 把本仓库作为 Space 源码导入你的 Muse 工作区（`space.json` 已声明 runtime 与入口）；
2. 依赖见 `package.json`（`@hatch/space-sdk` 为 Muse 平台 SDK，由平台提供；其余为公开 npm 包）；
3. 首次打开会自动同步并建立基线，之后每小时自动同步；今日与趋势从记录当天起累计，完整记录满 3 天后才有预测和日均线。

> 注意：用量读取依赖 Muse 平台的订阅状态接口，工作区存储由后台任务实测回存。在 Muse 之外的环境里，这些数据接口不可用，面板只能展示空状态。

## 目录结构

```
client/    React 前端（液态玻璃 UI、图表）
server/    server actions、统计引擎（stats.ts）、特权数据读取（privileged.ts）
drizzle/   SQLite 迁移
space.json Space 元信息
```

## 截图
<img width="960" height="2304" alt="1微信图片_20261224162657_54_2" src="https://github.com/user-attachments/assets/f7931e16-07a8-4cf0-bd54-f4a19cc2dcad" width="300" />
<img width="1260" height="2800" alt="2微信图片_20261224162700_55_2" src="https://github.com/user-attachments/assets/f6c233bc-64ce-427e-bfd4-a5bb2e0a601e" width="300" />
<img width="1260" height="2800" alt="3微信图片_20261224162700_56_2" src="https://github.com/user-attachments/assets/8485c78e-3f7e-4e98-b593-7809bdf8d970" width="300" />
<img width="1260" height="2800" alt="4微信图片_20261224162701_57_2" src="https://github.com/user-attachments/assets/4b6c2e2f-3ceb-450b-8ebf-9921e08a6f29" width="300" />
<img width="1260" height="2800" alt="5微信图片_20261224162702_58_2" src="https://github.com/user-attachments/assets/7d201aa9-395d-421f-9cc4-a7e61f33fe1d" width="300" />
<img width="1260" height="2800" alt="6微信图片_20261224162703_59_2" src="https://github.com/user-attachments/assets/03d4c545-a141-4b22-aa61-98938ac41dd4" width="300" />
<img width="1260" height="2800" alt="7微信图片_20261224162704_60_2" src="https://github.com/user-attachments/assets/35352ee7-7cfd-4aa1-9337-54d5ef6cb63f" width="300" />
<img width="1260" height="3242" alt="8微信图片_20261224162705_61_2" src="https://github.com/user-attachments/assets/5cead613-c1a5-4048-81c2-1003d9f68458" width="300" />

（占位：在 Muse 里打开 Space 后自行截图放到 `docs/` 并在此引用。）

## 协议

[MIT](LICENSE)
