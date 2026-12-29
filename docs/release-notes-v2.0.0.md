# v2.0.0 — 独立自研内核 · 官方 `cf 1.0.0` CLI · 全量 320 IP 四维优选

> **English summary below** | **从 v1.0.0 全面架构级重构**

<p align="center">
  <img src="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.webp?v=5ffe6933" width="820" alt="Cloudflare-Edgetunnel v2.0.0 Demo">
  <br>
  <a href="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.mp4?v=9b40e17d">观看有声演示 · MP4 · 15 秒</a>
</p>

## 核心升级亮点（相比 v1.0.0）

### 1. 全面迁移至 Cloudflare 最新官方 CLI `cf 1.0.0`
- 彻底移除 `wrangler 4.x` 依赖与锁文件。
- 内置完整的 Pages Direct Upload 流程：按内容哈希（BLAKE3）去重上传静态资源 → 生成 Manifest → 通过 `cf pages deployments create` 提交 Worker 包，支持与官方 `cf accounts tokens create` 工作流无缝衔接。

### 2. 完全脱离上游、重构精简后端内核
- 取消 Fork 成为独立仓库，不再拉取任何上游 `_worker.js` 或依赖第三方订阅转换服务。
- 砍掉冗余的在线管理后台（`/<UUID>` 登录页与后台 KV 编辑器），所有配置与优选回归清爽的本地五步向导。
- 实测工程与性能收益：
  - **后端源码精简**：`-23.7%`
  - **Worker 构建体积缩减**：`-42.8%`
  - **重复 YAML 转换提速**：`165×`
  - **模拟测速调度提速**：`3.68×`
  - **自动化测试覆盖**：`54/54` 通过（覆盖本地 `workerd` 运行时、协议、订阅生成与 Mihomo 配置校验）

### 3. 全新四维「综合优先」优选引擎
- 告别 v1.0.0 单一 TLS 握手延迟排序，升级为 **可达性 → 稳定性 → 下载速率 → 延迟** 严格四维排序。
- **全量 320 候选 IP 扫描**：对首次握手失败地址降并发错峰复查，对测速站 `HTTP 429` 自动退避等待后逐个复测。
- **更真实的稳定性指标**：五类服务各连续探测 4 轮，记录最长连续失败次数、多轮通过率以及下载期间的负载响应延迟；任一类别不足 5 个合格节点时自动拦截写入，保护原有订阅不被污染。
- **物理网卡隔离 + 零后台侵入**：macOS 测速连接自动绑定物理 Wi-Fi/有线网卡，不干扰本机现有代理；不安装任何后台 cron 或客户端 hook。

### 4. 五大服务分组与三种零门槛导入
- Clash / Mihomo 订阅内置 **Google（合并 Gemini / YouTube）、X（4 轮首页直测）、Telegram、GitHub、流媒体** 五大服务分组 + 自动选择 + 节点选择，节点按入口机房地区自动命名并保留多地区代表。
- 完成页支持 **订阅链接 / 二维码 / YAML 文件** 三种导入方式。
- 第 3 步新增 **「使用现有节点」** 快捷入口，已有节点或仅需重新优选时无需重新部署 Pages。

### 5. 向导与出口检测
- 权限、UUID 和日志按需展开。测速可停止，结果可按服务筛选。
- 可只读检测当前订阅。每个入口独立采样三次，显示出口地区、ASN、网络类型和 IP 变化。

## Breaking Changes & 从 v1.0.0 升级指南

- **Node.js 要求变更**：配合 `cf 1.0.0`，Node.js 需升级至 `22.23+`、`24.22+` 或 `26.12+`。
- **移除项**：移除旧版在线管理后台、Wrangler、BestCF 在线优选、Telegram 通知，以及受 Cloudflare 出站 TCP 限制影响的 `ChatGPT` 分组与 `-GPT` 标签；Gemini 合并入 `Google` 分组，Twitter 更名为 `X` 分组。
- **旧订阅无感保留**：在同一子域重新部署时自动沿用原 UUID，保留原域名即可维持订阅地址不变；也可直接在第 3 步点「使用现有节点」接管现有部署。

---

## English Release Notes

### Highlights (vs. v1.0.0)
- **Official Cloudflare CLI `cf 1.0.0`**: Completely replaced `wrangler` with `cf 1.0.0` using built-in content-hash asset upload, manifest generation, and Worker direct upload.
- **100% Independent Core & Optimization**: Detached from upstream worker fetches and removed the legacy web admin dashboard—reducing backend source by **23.7%**, Worker bundle size by **42.8%**, and speeding up repeated YAML export by **165×** (54/54 automated tests passing).
- **4D Balanced IP Optimizer**: Upgraded from latency-only sorting to **Reachability → Stability (4-round consecutive checks, max consecutive failures, under-load latency) → Download Speed → Idle Latency** across all 320 candidate IPs, with automatic 429 backoff, macOS physical NIC binding, and zero background cron/hooks.
- **5 Service Groups & 3 Import Options**: Built-in **Google (incl. Gemini/YouTube), X, Telegram, GitHub, and Streaming** routing groups; import via **URL, QR Code, or YAML file**; new **"Use Existing Node"** flow in Step 3.

- The wizard now supports cancellable tests, service filters and a read-only exit check with three samples per entry.

### Breaking Changes
- Requires Node.js `22.23+`, `24.22+`, or `26.12+`.
- Removed the legacy web admin dashboard, `wrangler`, third-party converters, and the `ChatGPT` group / `-GPT` tag.
- Keep your original subdomain and UUID to preserve existing subscription URLs seamlessly.
