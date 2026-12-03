# 站点常量核实记录

> 目的：把「站点赔付/倍率/机毁」相关的**现行**常量固化下来，以后有人质疑或站点改版时，能直接对照、快速重查。
> 规则：只记录片段与哈希，不把整份 bundle 放进仓库。

## 一、结论（2026-12-03 核实）

| 问题 | 结论 |
|---|---|
| 现行 bundle 里还有没有 `0.965` / `AC = $C/EC` 加成？ | **没有**。赔付乘数是 `h3 = 1`；全文搜 `.965` 为 0 处 |
| 是不是找错了 bundle？ | **不是**。旧记忆里的 `.13 / 50 / 100 / 1.18` 全部在同一张常量表里，只是变量名变了；用途与站点自己的文案对得上（见下） |
| 站点改过参数吗？ | **改过**：用户记忆的 `EC=.95 / $C=.965 / AC` 版本比归档最早的 2026-11-28 构建还早；**11-28 02:14 UTC 起的所有归档构建都已经是「乘数 = 1」**。归档没有更早的快照，**具体改版日期无法确定**，只能界定为「不晚于 2026-11-28 02:14 UTC」 |
| 机毁率 5% → 6% 能从 bundle 证实吗？ | **不能**。机毁率由服务端生成，前端 bundle 只有判定阈值 `t9 = 1`（安全线 < 100 米即机毁）。6% 只能靠实测数据（论坛 12,218 班开局机毁 813 班 ≈ 6.65%，对 5% 是 z≈8.4 排除） |

## 二、现行 bundle（主证据）

- URL：`https://casino.soliumbra.com/assets/index-C5dWnUw-.js`
- 抓取时间：2026-12-03 06:55 UTC（本地 2026-12-02 22:55 PST；同日 06:42 首次抓取，md5 一致）
- HTTP：`Last-Modified: Tue, 01 Dec 2026 07:22:43 GMT`，`ETag: "6b0e75c3-154dd8"`，`Content-Length: 1396184`
- 本地 md5：`114bdfc9d584e735f9120797985621a3`

### 常量表原文（同一行的连续声明）

```js
const pf=100, o3=.13, u3=50, d3=8e3, zi=8e3, h3=1, t9=1, s9=500, om=100, n9=14e3, i1=1.18;
```

| 常量 | 值 | 用途（站点自身文案/代码佐证） |
|---|---|---|
| `o3` | `.13` | 倍率每秒增长 13%。文案：`跳下去倍率每秒涨 ${Math.round(o3*100)}%` |
| `u3` | `50` | 安全线上限 50×（= 5,000 米）。文案：`多人同班 · 最高 ${u3}×`、`最深 ${ds(u3)}` |
| `om` | `100` | 米 / 倍换算。代码：`function gi(e){return Math.max(0,e)*om}` |
| `i1` | `1.18` | 「稳了」容差 18%。代码：`function f3(e,s){return e==null?!1:s>=e*i1}`；文案：`开伞后再往下掉 ${Math.round((i1-1)*100)}% 还没触地，就一定在安全线以内` |
| `h3` | `1` | **赔付乘数**。代码见下 |
| `t9` | `1` | 机毁阈值：安全线 < 1× 即机毁。文案：`安全线不到 ${ds(t9)}的那一班，舱门一开就炸` |
| `pf` | `100` | 与游戏无关（捐赠/批量提交上限），同名巧合，**不要当米换算用** |
| `d3` / `zi` | `8e3` | 入场/结算时间窗 8000ms |
| `s9` | `500` | 开伞往返延迟补偿 500ms |
| `n9` | `14e3` | 结算延迟 14000ms |

### 赔付函数原文

```js
function i9(e,s){const n=Math.round(s*om);return Math.floor(e*n*h3/om)}
```

即 `payment = floor(bet × round(multiplier × 100) / 100 × 1)`，**没有 1.015789 加成**。

## 三、归档旧版对照（证明「不是找错 bundle」）

来源：web.archive.org CDX，全部为 `casino.soliumbra.com` 的 `assets/index-*.js`。

| 归档时间 (UTC) | 文件 | 常量表原文 | `.965` |
|---|---|---|---|
| 2026-11-28 02:14 | `index-BcMQv4EY.js`（解压后 md5 `da99e8e4…`） | `Kh=100, C3=.13, A3=50, E3=8e3, pi=8e3, _3=1, m7=1, p7=500, Uf=100, x7=14e3, Cy=1.18` | 0 处 |
| 2026-11-30 22:47 | `index-CPzEFuN5.js`（解压后 md5 `4d04ea49…`） | `pf=100, c3=.13, o3=50, u3=8e3, zi=8e3, d3=1, t9=1, s9=500, om=100, n9=14e3, i1=1.18` | 0 处 |
| 2026-12-01 18:14 / 12-02 10:06 | `index-C5dWnUw-.js`（现行） | 见上 | 0 处 |

旧版赔付函数同构：`function j7(e,s){const n=Math.round(s*Uf);return Math.floor(e*n*_3/Uf)}`（`_3 = 1`）。

**读法**：11-28 的构建里 `o3/C3=.13`、`u3/A3=50`、`om/Uf=100`、`i1/Cy=1.18` 与用户记忆完全同值，只是混淆名不同；但 `EC=.95 / $C=.965 / AC=$C/EC` 三项在 11-28 已不存在，赔付乘数是 `1`。所以用户记忆的是**更早的构建**，站点确实改过；归档最早只到 11-28，无法精确到改版日期。

## 四、脚本里对应的常量

`sky-journal.user.js` 顶部（改这里即可，其余全部引用）：

```js
const AC = 1;              // 赔付加成（现行 h3 = 1）
const M_PER_UNIT = 100;    // om
const MAX_MULT = 50;       // u3
const CRASH_MASS = 0.06;   // 实测假设（bundle 无此常量，服务端生成）
const THEORY_RTP = 1 - CRASH_MASS; // 94%
```

校验页会显示「实测 vs 假设」：机毁率、RTP、赔付加成（用站点帧里的真实 `payout` 反推中位数）、顶格率。偏差超过阈值标红，提示常量过时。

## 五、复核方法（下次怀疑改版时照做）

```bash
# 1. 拿首页，找 bundle 文件名
curl -sL https://casino.soliumbra.com/ | grep -o 'assets/index-[^"]*\.js'

# 2. 拿 bundle 并记 HTTP 头（Last-Modified 能看出构建时间）
curl -sI https://casino.soliumbra.com/assets/index-XXXX.js | grep -iE 'last-modified|etag'
curl -sL https://casino.soliumbra.com/assets/index-XXXX.js -o /tmp/cur.js

# 3. 搜常量表与赔付函数
grep -o 'const [A-Za-z_$0-9]*=100,[^{;]*=\.13[^{;]*' /tmp/cur.js
grep -o 'function i9([^)]*){[^}]*}' /tmp/cur.js

# 4. 拿旧版对比（web.archive.org）
curl -sL "https://web.archive.org/cdx/search/cdx?url=casino.soliumbra.com/assets/*&output=json&limit=200"
```

发现常量变化时：先改 `sky-journal.user.js` 顶部常量，再更新本文件（抓取时间、ETag、常量表原文），最后跑 `node test-logic.cjs`（有常量断言）。
