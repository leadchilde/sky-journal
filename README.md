# 跳伞航班记录仪（sky-journal）

一个 Tampermonkey 用户脚本，给 `casino.soliumbra.com` 的「极限跳伞」加一块本地面板：

- 自动记录每一班的安全线、玩家的押注 / 开伞倍数 / 赔付 / 输赢
- 用实测数据对照理论分布（返还率 96.5%、机毁率 5%）
- 用已记录的班次离线回放任意注额策略，估算最终净额、最大回撤、破产概率
- 可选策略执行器：到点自动登机 / 开伞（**默认试运行，不点任何按钮**）

**本项目与站点运营方没有任何关系，不提供赌博建议。** 所有数据只存在浏览器本机 `localStorage`，不上传、不收集。

## 截图

以下截图全部来自 `devtest/replay-harness.html` 的合成数据（玩家名为「阿甲…阿辛」），不是真实玩家。

![概览](docs/overview.png)
![玩家](docs/players.png)
![策略页](docs/strategy.png)
![停靠模式](docs/docked.png)

## 安装

### 普通用户（只装脚本）

1. 浏览器先装 [Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge / Firefox 均可）。
2. 打开下面这个 raw 地址，Tampermonkey 会弹出安装页，点「安装」：

   ```
   https://raw.githubusercontent.com/leadchilde/sky-journal/main/sky-journal.user.js
   ```

   也可以在 Tampermonkey 的「实用工具 → 从 URL 安装」里粘贴同一地址。
3. 打开赌场的 `/sky` 航班页并刷新，面板出现在页面两侧（窄屏时为右下角浮窗）。

只需要这一个 `.user.js` 文件；Node / Playwright 只有开发和测试才需要。

### 本地安装（开发用）

```bash
cd sky-journal
python3 -m http.server 8765 --bind 127.0.0.1
```

浏览器打开 <http://127.0.0.1:8765/sky-journal.user.js>，Tampermonkey 弹出安装页后点「安装」。
装完可以关掉服务：`lsof -ti:8765 | xargs kill`。

### 发布前要改的占位符

脚本头和本 README 里的 `leadchilde` 需要换成实际 GitHub 用户名（或组织名），否则安装 / 更新地址无效：

- `sky-journal.user.js` 头部的 `@homepageURL` / `@supportURL` / `@updateURL` / `@downloadURL`
- 本 README 里的 raw 安装地址

## 功能

### 记录

- 每班：班次号、安全线（米 / 倍）、是否机毁、人数、总押注、总赔付、庄盈
- 每个玩家：局数、胜率、平均开伞倍数、总押注 / 赔付 / 净额
- 概览：安全线中位 / P90、机毁率（理论 5%）、顶格 5,000 米比例（理论 1.9%）、实际返还率（理论 96.5%）
- 校验页：每个开伞阈值 t 的实测存活率 vs 理论 `P(S≥t)=0.95/t`
- 导出 CSV；最多保留最近 400 班

### 概览图

- 折线 / 柱状切换，对数刻度
- 窗口可选最近 30 / 60 / 120 / 240 班（默认 60）
- 悬停任意数据点显示：班次号、安全线（米 / 倍）、落地或机毁、是否顶格

### 玩家 / 班次精简视图

- 玩家页默认只显示「最突出的前 5 名」（按净额绝对值，赢最多 / 输最多都算），可展开全部；表头排序保留
- 班次页默认最近 20 班，可展开全部
- 展开状态记在本机，刷新后保持

### 回放回测

用已记录的班次离线重放任意参数，不点站点按钮、不发请求、不会真下注：

| 项 | 说明 |
|---|---|
| 数据源 | 本机记录（最多 400 班），支持导入 / 导出 JSON |
| 注额模型 | 固定金额 / 余额百分比 / 连亏阶梯 |
| 参数 | 起始资金、目标开伞倍数、最多班数、止损、止盈、单注上限、阶梯参数 |
| 对比 | A / B / C 三组同时跑，基于同一批班次 |
| 输出 | 净额曲线、最终净额、最大回撤、最长连亏、破产班次、实际返还率（对照 96.5%） |
| 阶梯风险 | 历史重抽 + 理论抽样估算「打爆概率」和「平均第几班」，不显示就不让执行器跑阶梯 |

### 策略执行器（可选）

- 注额模式：固定金额（默认）/ 余额百分比 / 连亏阶梯（连亏 N 班起加注，赢一次回落）
- 风控：单注上限、单次止损 / 止盈、单日最大亏损、连亏冷却 M 班、单次会话时长上限
- 自动登机 / 自动开伞可分别关闭
- **默认勾选「试运行」**：只按目标倍数假算结果，不点任何按钮、不产生下注

> 自动点击站点按钮可能违反站点使用条款，存在封号、资金损失等风险。是否取消「试运行」、是否真操作，完全由使用者自行决定并承担后果。

## 风险声明（请先读）

- **返还率固定约 96.5%。** 这是赔付公式与 5% 机毁率共同决定的，任何注额策略（固定、百分比、阶梯/马丁）都不会改变长期期望，只改变波动和爆仓速度。
- 回放、破产概率、打爆班次都来自历史样本和理论分布抽样，**不是未来保证**；样本不足时偏差会很大。
- **自动点击可能违反站点条款**，可能导致封号、冻结或资金损失。脚本默认试运行；只有你手动取消勾选「试运行」后才会真的点「登机 / 开伞」。风险自负。
- 本项目与 `casino.soliumbra.com` 运营方无关，不构成任何投资、赌博或收益建议；请遵守所在地法律，未成年人禁止使用。
- 作者和贡献者不对使用本脚本造成的任何直接或间接损失负责（见 MIT 许可）。

## 隐私

- 不收集、不上传任何数据；没有统计、遥测、远程配置。
- 所有记录只在浏览器 `localStorage`：
  - `dsh.sky-journal.v1`：班次记录
  - `dsh.sky-journal.strategy.v1`：策略基础参数
  - `dsh.sky-journal.risk.v1`：注额模型 + 风控
  - `dsh.sky-journal.daily.v1`：当日累计净额
  - `dsh.sky-journal.backtest.v1`：回放参数
  - `dsh.sky-journal.chartw.v1` / `lists.v1` / `dockw.v1`：图表窗口 / 列表展开 / 停靠宽度
  - `dsh.sky-journal.size.v1` / `mode.v1`：浮窗尺寸 / 停靠模式
- 不读取账号密码，不提交表单，不改站点请求；只在已有 socket 状态里读取游戏帧，并用同站 `fetch` 轮询兜底。
- 导出的 CSV / JSON 只下载到本机。

## 已知限制

- 只记录**标签页开着**的时候；关掉页面期间的班次不会补。
- 依赖站点字段名（`roundNumber / safeMultiplier / planeExploded / players[].deployedMultiplier`）；站点改版可能失效。
- 输赢判定优先用玩家 `status`（`landed` / `safe` 为赢），缺失时退化为 `deploy <= safe`。
- 赔付按站点公式 `floor(bet × deploy × 0.965 / 0.95)` 复算。
- 执行器的「余额百分比 / 阶梯」按「策略预算 + 本次会话净额」计算，不读取站点真实余额。
- 停靠模式需要窗口宽度 ≥1280px 且正文两侧留白 ≥256px；否则自动退回右下角浮窗。
- 回放和执行器都是本地估算，不保证与站点实际结算完全一致。

## 开发与测试

需要 Node.js 20+。

```bash
npm install
npx playwright install chromium

node test-logic.cjs   # 49 项纯逻辑单测
npx playwright test   # 10 条浏览器用例（本地合成数据，不连站点）
```

- 纯逻辑（帧解析、赔付、聚合、回放、注额、风控、破产概率、窗口 / top-N）在 `test-logic.cjs`
- 浏览器用例在 `tests/`，配置 `playwright.config.ts`；只打开本地 `devtest/replay-harness.html`
- `devtest/replay-harness.html` 会写入 80 班确定性合成数据，并用假 WebSocket 推状态；支持 `?n=5`（5 班）、`?players=1`（合成玩家）、`?dock=1`（假站点布局）
- `devtest/drive-replay.cjs` / `drive-executor.cjs` 是早期 CDP 自测脚本，保留作手动排查参考（需要本机 Chrome 调试端口）

目录：

```
sky-journal/
├── sky-journal.user.js     # 油猴脚本主体
├── README.md
├── LICENSE                 # MIT
├── test-logic.cjs          # Node 纯逻辑单测
├── package.json
├── playwright.config.ts
├── devtest/                # 本地自测页 + CDP 脚本
├── docs/                   # 合成数据截图
└── tests/                  # Playwright 用例 + fixture
```

## 许可

MIT，见 [LICENSE](LICENSE)。版权行：`Copyright (c) 2026 sky-journal contributors`。
