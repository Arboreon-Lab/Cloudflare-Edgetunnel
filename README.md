# Cloudflare-Edgetunnel — 本地 Web 部署与优选向导

<p align="center">
  <strong>独立自研 VLESS over WebSocket 内核 · 基于 Cloudflare 官方最新 CLI <code>cf 1.0.0</code> · 全量 320 IP 四维优选</strong>
</p>

<p align="center">
  <a href="docs/release-notes-v2.0.0.md"><img src="https://img.shields.io/badge/release-v2.0.0-2563eb?style=flat-square" alt="Release v2.0.0"></a>
  <img src="https://img.shields.io/badge/Cloudflare%20CLI-cf%201.0.0-f38020?style=flat-square" alt="Cloudflare CLI cf 1.0.0">
  <img src="https://img.shields.io/badge/node-22.23%2B%20%7C%2024.22%2B%20%7C%2026.12%2B-339933?style=flat-square" alt="Node.js">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111827?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="docs/README.en.md">English</a> · <a href="docs/release-notes-v2.0.0.md">v2.0.0 更新日志</a>
</p>

本项目提供独立维护的 VLESS over WebSocket 节点、本地五步 Web 部署向导与本地订阅生成器。所有运行时代码均由本仓库源码直接构建，节点与订阅格式转换共用同一个 Cloudflare Pages 项目，零上游拉取、零冗余后台。

> 工具开源；Cloudflare 资源的费用与限制以账号套餐及平台规则为准，域名需自行准备。

## 界面演示（v2.0.0）

从认证、配置和部署，到使用「综合优先」筛选节点、查看出口 IP 和导入订阅。测速数据来自实际部署，域名、UUID 和订阅令牌均为示例值。延迟配色仅用于演示。

<p align="center">
  <img src="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.webp?v=5ffe6933" width="840" alt="Cloudflare-Edgetunnel v2.0.0 部署与优选演示">
  <br>
  <a href="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.mp4?v=9b40e17d">观看有声演示 · MP4 · 15 秒</a>
</p>

> 想先零风险体验界面流程？启动后直接访问 `http://localhost:3000/?demo=1`（演示模式不会创建任何 Cloudflare 资源）。

---

## v2.0.0 重大重构与升级（对比 v1.0.0）

`v2.0.0` 是一次面向独立性、性能与真实可用性的**架构级重构**：

| 维度 | v1.0.0 | v2.0.0（全新重构） |
|---|---|---|
| **Cloudflare 部署工具** | 依赖 `wrangler 4.x` | 全面替换为 Cloudflare 最新官方 CLI **`cf 1.0.0`**，彻底移除 Wrangler 依赖，自研内容哈希去重上传 + Manifest + Worker 包直传 |
| **上游依赖与内核架构** | 部署时拉取上游 `_worker.js`，附带在线后台与第三方转换 | **彻底脱离上游、独立自研内核**（已取消 Fork），砍掉冗余在线管理后台；后端源码精简 **23.7%**，Worker 构建体积缩减 **42.8%**，重复 YAML 转换提速 **165 倍** |
| **优选 IP 逻辑** | 仅按单一 TLS 握手延迟抽样排序 | 全新四维 **「综合优先」**（**可达性 → 稳定性 → 下载速率 → 延迟**）；全量扫描 320 候选 IP、4 轮连续探测、最长连续失败与负载下响应延迟、429 限流与握手失败错峰复查、达标门槛保护；**macOS 独立绑定物理网卡，不干扰本机代理** |
| **订阅分组与地区命名** | 单一节点列表 | 内置 **Google（含 Gemini / YouTube）、X（4 轮首页直测）、Telegram、GitHub、流媒体** 五大服务分组 + 自动选择 + 节点选择；按 Cloudflare 入口机房自动命名并保留多地区代表 |
| **导入与现有节点复用** | 仅订阅链接，重新优选需重跑部署 | 支持 **订阅链接 / 二维码 / YAML 文件** 三种导入方式；第 3 步新增 **「使用现有节点」** 入口，免重新部署即可测速与导出；**零后台 cron / hook 侵入** |
| **工程与测试保障** | 无自动化测试 | **54 项自动化测试**，覆盖本地 `workerd` 运行时、VLESS 协议、订阅生成、Mihomo 配置校验与多端响应式向导 |

---

## 核心能力

### 1. 五步本地 Web 向导
`认证 → 配置域名与 UUID → 部署 / 使用现有节点 → 优选 IP → 三种方式导入订阅`
- 自动创建或复用 KV 与 Pages 项目，自动配置自定义域名与 DNS 记录。
- 第 3 步支持 **「使用现有节点」**：已有线上部署或仅需重新优选时，核对自定义域与订阅即可直接进入优选与导入，无需重复发布。
- 第 5 步提供 **订阅链接**（供 FlClash / Mihomo 刷新）、**二维码**（扫码或存图导入）和 **YAML 快照文件**三种导出方式。

### 2. 更贴近真实体验的优选逻辑
第 4 步「筛选规则」分为性能排序与单项服务筛选两类：
- **性能排序**：`延迟优先（默认）`、`速率优先`、`综合优先`
- **服务筛选**：`Google`、`Gemini`、`X`（单项规则至少 5 个不同 IP 连续通过 4 轮才更新名单）

**「综合优先」执行流程与排序权重**：
1. **全量扫描 + 错峰复查**：从全部 320 个候选 Cloudflare IP 起步，对首次 TLS 握手失败的地址降低并发复查。
2. **五类服务四轮连续探测**：对所有 TLS 可达入口并行探测 **Google、X、Telegram、GitHub、流媒体** 各 4 轮（按服务限流防拥塞）。
3. **下载速率 + 负载下延迟**：任意一类连续 4 轮通过的候选进入 [OVHcloud 鲁贝测速源](https://proof.ovh.net/) 下载测速，同时在下载期间叠发小请求测量「负载下响应延迟」；遇到测速站 `HTTP 429` 自动暂停退避并逐个复测。
4. **严格四维排序**：依次按 **可达服务数 → 稳定性（最长连续失败 → 多轮通过率 → 负载延迟增幅）→ 下载速率 → 空闲响应中位数** 排序，取代旧版简单加权分。
5. **达标保护与地区代表**：五类服务各自至少有 5 个不同 IP 通过四轮及下载复核后才写入全部合格节点（不足时保留现有名单不污染订阅），并保留多地区机房代表。节点命名为 `地区-优化[序号][-Gemini]`（如 `香港-优化2-Gemini`）。

> **各服务探测口径**：Google 测基础连通性并附测 Gemini 网页入口；X 每轮直接验证首页（HTTP 200、HTML 且无交互验证）；Telegram 测网页入口；GitHub 测公开仓库 HTTPS Git 端点；流媒体测 Netflix 公开入口（账号与片源地区仍需在客户端确认）。

### 出口地区与一致性

在第 4 步点击「只测当前订阅」，向导会只读核对已部署节点，对当前订阅中匹配本项目候选池及连接配置的入口去重检测。选择「综合优先」时，向导和 CLI 也会在下载测速后检测通过下载的入口。即使某个服务的合格数不足，仍可查看出口结果。

每个入口分别建立三次独立的节点连接，访问 [IPQuery](https://ipquery.io/docs)，显示检测站看到的出口地区、自治系统号（ASN）、运营商和网络类型。三次有效且地址相同才显示 IP 一致，出现多个地址则显示 IP 变化，其余情况标为样本不足。数据库未标明的类型显示为未知。不同目标站可能走不同的线路，地区和网络类型仅供参考。

原始出口 IP 只在本次检测中比对。检测站限流时停止采样。出口结果不参与优选排名和写入门槛，也不会写入 KV 或订阅。

### 3. 物理网卡隔离与零侵入刷新
- **不干扰本机代理**：在 macOS 上，手动测速会自动绑定当前活跃的 Wi-Fi 或有线物理 IPv4 网卡，避免本机已有代理/TUN 接管测试连接导致失真。
- **零 cron / 零 hook**：不安装任何后台定时进程或客户端钩子。需要更新节点时在向导手动测速写回，FlClash / Mihomo 开启订阅自动更新或手动刷新即可同步最新名单。

---

## 前置准备

1. **Node.js**：`22.23+`、`24.22+` 或 `26.12+`（适配官方 `cf 1.0.0`，范围见 [package.json](package.json)）。
2. **Cloudflare 托管域名**：一个状态为 Active 的域名（[Cloudflare 添加站点教程](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/)）。
3. **Cloudflare API Token**（任选一种方式创建）：
   - **所需权限**：
     - Account：`Workers Scripts → Edit`、`Workers KV Storage → Edit`、`Cloudflare Pages → Edit`
     - Zone（限定到你的域名）：`Zone → Read`、`DNS → Edit`
   - **方式 A（推荐 · 使用官方 `cf 1.0.0` CLI）**：
     登录 `cf auth login` 后，可直接用 `cf accounts tokens create` 创建受限权限 Token 并通过 `pbcopy` 复制到剪贴板（也可先加 `--dry-run` 预检）。
   - **方式 B（Cloudflare 控制台）**：
     前往 [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens) 套用 "Edit Cloudflare Workers" 模板，并补加 `DNS → Edit` 与 `Cloudflare Pages → Edit`。

---

## 快速开始

### 方式一：本地 Web 向导（推荐）

```bash
git clone https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel.git
cd Cloudflare-Edgetunnel
npm ci
npm start
```

打开 `http://localhost:3000`，按页面引导完成 5 步即可（访问 `http://localhost:3000/?demo=1` 可无 Token 预览完整流程）。

### 方式二：命令行无头部署

```bash
CF_API_TOKEN=xxxxx node scripts/deploy-cli.mjs \
  --zone=yourdomain.com \
  --subdomain=cloudflare-edgetunnel \
  --optimize \
  --rule=balanced
```

所有带值参数均使用 `--参数=值` 格式：
- `--zone`：主域名（必填）
- `--subdomain`：子域标签，默认 `cloudflare-edgetunnel`
- `--uuid`：自定义 UUID（留空则自动复用线上 UUID 或随机生成）
- `--optimize`：部署完成后立即执行优选
- `--rule`：配合 `--optimize` 指定规则：`latency`（默认）、`speed`、`balanced`、`google`、`gemini`、`twitter`

---

## 从 v1.0.0 升级到 v2.0.0

- **订阅链接保持兼容**：在同一子域重新部署时，Web 向导与 CLI 会自动读取并沿用原 UUID，只要域名与 UUID 不变，原有订阅地址无需更换。
- **Node.js 升级**：由于迁移至官方 `cf 1.0.0`，请确保本地 Node.js 版本满足 `22.23+ / 24.22+ / 26.12+`。
- **破坏性变更（Breaking Changes）**：
  - 移除了旧版在线管理后台（`/<UUID>` 登录页与后台 KV 编辑器），所有配置与优选统一在本地向导完成。
  - 移除了 `wrangler` 依赖、BestCF 在线优选、Telegram 通知与第三方订阅转换服务。
  - 移除了 `ChatGPT` 分组与 `-GPT` 节点标签（受 Cloudflare Workers 出站 TCP 限制影响）；原有 Gemini 与谷歌服务合并为 **Google** 分组，Twitter 更名为 **X** 分组。
- **零部署体验新版优选**：如果你已有线上节点且暂不重新部署，可在向导第 3 步点击 **「使用现有节点」** 直接接入并运行新版优选。

---

## 工作原理

```text
浏览器 (localhost:3000)
    │  fetch /api/*
    ▼
本地 Express 服务 ──► Cloudflare REST API（Zones / Pages / KV / DNS）
                     │
                     ├─► 本地构建 runtime/（esbuild）→ 内容哈希去重上传 → cf pages deployments create
                     │                                                    └─► VLESS + 多分组订阅
                     └─► 本地优选引擎（物理网卡隔离 → 320 IP 探测 → 写回 KV ADD.txt / ADD.services.json）
```

- 协议采用 VLESS over WebSocket（TLS），支持 WebSocket early data 与 UDP/53 DNS。
- 订阅路径沿用域名 + UUID 的双 MD5 派生规则，Clash/Mihomo、sing-box 与 base64 VLESS 均在节点本地生成。
- **资源命名**：Pages 项目 `edt-pages-<子域标签>`，KV 命名空间 `edt-kv-<子域标签>`。同一子域复用 `config.json`、`ADD.txt` 及 `ADD.services.json`。

---

## 边缘出站说明与可选自有出口

入口 TLS 可达后，仍需以实际目标站连通性为准。Cloudflare 明确限制 Workers 通过 TCP 直连其自家 IP 网段，自助服务协议 §2.2.1 亦对代理用途有相应条款，请在合规的隔离环境中测试与使用。[Workers 出站 TCP 限制](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations) · [Cloudflare 服务条款](https://www.cloudflare.com/terms/)

如需为受限域名配置自有出口，可在你能访问目标站的自有主机上运行 `npm run egress`（设置至少 32 位高强度 `EGRESS_TOKEN`，默认监听 `127.0.0.1:18791`，可通过 `EGRESS_PORT` 指定并通过自有 HTTPS 反向代理转发 WebSocket），再在 Pages 生产环境变量中配置 `EGRESS_URL` 与 `EGRESS_TOKEN`（Secret）后重新部署。

---

## 常见踩坑

**1. 换子域标签或重新部署时，如何保留旧订阅？**
- 同一子域重部署：第 2 步自动读取并预填已部署 UUID，不会擅自更换。
- 更换子域标签会对应不同的 `edt-pages-<标签>` 与 `edt-kv-<标签>` 资源；跨主域复用同名子域标签前请先核对资源归属。

**2. Pages 发布返回 `8000119` 时怎么办？**
- `8000119` 表示 Cloudflare 拒绝发布新版本，但此前已上线的节点通常仍在运行。
- 可在第 3 步点击 **「使用现有节点」** 核对线上部署与订阅，通过后即可继续手动优选和导出；若需恢复发布新版，请携项目名、报错时间与错误码联系 Cloudflare 核查。

**3. 部署时出现 `fetch failed` 或 `UND_ERR_CONNECT_TIMEOUT`**
- 请检查本机到 `api.cloudflare.com` 的网络连通性。由于静态资源按内容哈希上传后由 `cf` 提交 Manifest 与 Worker 包，遇网络中断可先在 Pages 控制台确认是否已生成部署再重试。

---

## 开发、贡献与许可

- 核心协议位于 `runtime/tunnel.mjs`，订阅生成位于 `runtime/subscription.mjs`，优选调度位于 `lib/filter-rules.mjs` 与 `lib/balanced-metrics.mjs`。
- 运行 `npm test` 执行全部 54 项自动化测试（含本地 `workerd` 运行时、订阅与导出校验）。
- 贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)，安全上报见 [SECURITY.md](SECURITY.md)。
- 源码采用 [MIT 许可](LICENSE)，历史归属与第三方说明见 [NOTICE.md](NOTICE.md)。
