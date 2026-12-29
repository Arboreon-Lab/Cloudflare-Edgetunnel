# Cloudflare-Edgetunnel

**简体中文** · [English](docs/README.en.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全说明](SECURITY.md) · [MIT 许可](LICENSE) · [历史归属](NOTICE.md)

```sh
npx --yes @arboreon-lab/edgetunnel@latest
```

本机单行启动本地 Web 部署与优选向导，当前 npm 已发布 `@arboreon-lab/edgetunnel@2.1.0`（`latest=2.1.0`）。项目无需 Git、克隆仓库、全局安装或另装 `cf`。

环境需要 Node.js `22.23+`、`24.22+` 或 `26.12+`（范围见 [package.json](package.json)，推荐 `24.22+`）与 npm，已在 macOS 的 Node `24.24.0` 与 npm `11.17.0` 冷启动中实测拉起浏览器。首次运行需要联网下载依赖，`--yes` 仅跳过 npm 安装确认，Cloudflare 授权仍由本人完成。保持终端开启，结束时按 `Ctrl+C` 停止服务。

## 界面演示（v2.0.0）

以下为 v2.0.0 演示视频，当前界面以 2.1.0 为准。测速数据来自实际部署，域名、UUID 和订阅令牌均为示例值，延迟配色仅用于演示。

<p align="center">
  <img src="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.webp?v=5ffe6933" width="840" alt="Cloudflare-Edgetunnel v2.0.0 部署与优选演示">
  <br>
  <a href="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.mp4?v=9b40e17d">观看有声演示 · MP4 · 15 秒</a>
</p>

## 核心流程

向导包含五步，依次为认证、配置域名与 UUID、部署或复用已有节点、手动优选、导入订阅。

### 自动启动与首次授权

执行命令后，本地服务仅监听回环地址，默认尝试 `http://127.0.0.1:3000/`，端口被占用时自动改选空闲端口并打开浏览器。未自动打开时复制终端打印的地址。启动向导本身不会部署资源或更改 DNS。

第 1 步点击 **连接 Cloudflare**，首次使用按官方页面完成本机 [`cf` OAuth 登录](https://developers.cloudflare.com/cf/get-started/)，已有登录可直接复用。

### 账号权限与 Token

如需自备密钥，可在第 1 步展开 **手动输入 Token**。[创建自定义 Token](https://dash.cloudflare.com/profile/api-tokens) 时，账号范围需要 `Pages 编辑` 与 `Workers KV 存储编辑`，目标域名范围需要 `Zone 读取` 与 `DNS 编辑`。连接阶段只读检查资源可见性，写入权限在部署时校验。

具备[令牌创建权限](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/)且授权范围允许的账号，可在第 2 步主动确认生成仅供本次向导使用的临时令牌，最长有效 2 小时。普通连接不会创建令牌。点击 **断开连接** 会销毁本地会话并尝试撤销本次临时令牌，不会退出本机 `cf`。仅关闭标签页不会立即撤销该令牌。

### 选择域名与部署

使用前需在 Cloudflare 托管一个状态为 Active 的自有域名（见 [Cloudflare 添加站点教程](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/)）。第 2 步选择域名并确认子域标签与 UUID。

向导按子域标签创建或复用 Pages 项目 `edt-pages-<子域标签>` 与 KV 命名空间 `edt-kv-<子域标签>`，并自动配置自定义域名与 DNS 记录。同一子域重新部署会自动沿用已部署 UUID，保持原有订阅链接不变。更换子域标签会对应不同资源，跨主域复用同名子域标签前请先核对归属。

发布后向导最多等待 7 分钟，确认域名已生效且 HTTPS 订阅与本次发布匹配。超时后点 **重新检测** 只核对线上状态，不会重新发布。

### 复用已有节点

已有线上部署、只需重新优选或遇到 Pages 发布报错 `8000119` 时，可在第 3 步点击 **使用现有节点**。向导核对自定义域名与线上订阅后，直接进入优选和导入，无需再次发布。

### 手动优选

本项目不安装后台 cron 或客户端 hook。需要更新节点时在第 4 步手动测速并写回，随后在 FlClash 或 Mihomo 中手动刷新或开启客户端订阅更新。在 macOS 上，手动测速会绑定当前活跃的 Wi-Fi 或有线物理 IPv4 网卡，降低本机代理或 TUN 的干扰。

筛选规则包括性能排序（`延迟优先` 默认、`速率优先`、`综合优先`）和服务筛选（`Google`，附测 Gemini 网页入口）。命令行另保留单独的 `gemini` 规则。单项服务规则需要至少 5 个不同 IP 连续通过 4 轮才更新名单。

`综合优先` 从全部 320 个候选 Cloudflare IP 起步，对首次 TLS 握手失败的地址降并发复查，再并行探测四个服务各 4 轮。任一服务连续通过 4 轮的候选进入 [OVHcloud 鲁贝测速源](https://proof.ovh.net/) 测速，同时测量负载下响应延迟。遇到 `HTTP 429` 会显示倒计时并逐个复测，等待期间可停止，持续限流时保留原订阅。结果依次按可达服务数、稳定性（最长连续失败、多轮通过率、负载延迟增幅）、下载速率与空闲响应中位数排序。四个服务各自至少有 5 个不同 IP 通过 4 轮及下载复核后才写回 KV（`ADD.txt` 与 `ADD.services.json`），否则保留现有名单。节点保留多地区机房代表并命名为 `地区-优化[序号][-Gemini]`（例如 `香港-优化2-Gemini`）。

写回后向导最多用 2 分钟读回核对线上名单，综合优选还会核对四类分组。仍在同步时点 **重新检测** 只读取订阅，不重复测速或写入。缺少分组信息的旧版订阅按入口 IP 集合核对。

### 三种导入方式

第 5 步提供三种导入方式，节点本地生成 Clash/Mihomo、sing-box 与 base64 VLESS 订阅。

- **订阅链接** 供 FlClash / Mihomo 刷新同步。
- **二维码** 供扫码或保存图片导入。
- **YAML 快照文件** 导出本次快照，导出前会重新核对线上同步。若旧版线上部署的链接或二维码仍包含已停用的 X 分组，用当前向导下载 YAML 会移除旧分组及对应规则，更新后需重新下载。

## 分组与探测边界

订阅内置 **4 个服务分组**（**Google** 含 Gemini 与 YouTube、**Telegram**、**GitHub**、**流媒体**）以及 **2 个通用分组**（**自动选择**、**节点选择**）。

各服务探测与出口检查均存在明确边界，入口 TLS 可达不代表目标站实际可用。

- **Google** 探测基础连通性并附测 Gemini 网页入口。
- **Telegram** 探测网页入口。
- **GitHub** 探测公开仓库 HTTPS Git 端点。
- **流媒体** 探测 Netflix 公开入口，账号状态与片源地区仍需在客户端确认。
- **出口地区与一致性** 在第 4 步点击 **只测当前订阅** 可只读检测当前订阅中匹配候选池与连接配置的去重入口，`综合优先` 也会在下载测速后检测通过下载的入口（即使某服务合格数不足仍可查看）。每个入口建立三次独立连接访问 [IPQuery](https://ipquery.io/docs)，展示出口地区、ASN、运营商与网络类型。三次有效且地址一致显示 IP 一致，出现多个地址显示 IP 变化，其余标为样本不足，未标明的类型显示为未知。原始出口 IP 仅在内存中比对，检测站限流时停止采样，不参与排序、写入门槛、KV 或订阅。不同目标站可能走不同线路，结果仅供参考。

## 只订阅模式与条款限制

验证部署链路或订阅导出时，可为向导或命令行设置环境变量 `EDGETUNNEL_SUBSCRIPTION_ONLY_HOST` 为完整的独立临时域名。只订阅模式会限制部署目标并禁用 WebSocket 转发，适用于验收 Pages、KV、DNS、TLS 延迟优选与客户端导入。

Cloudflare 限制 Workers 通过 TCP 直连其自家 IP 网段（见 [Workers 出站 TCP 限制](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations)），自助服务协议 §2.2.1 亦对代理服务用途设有明确限制（见 [Cloudflare 服务条款](https://www.cloudflare.com/terms/)）。请使用自有域名，在合规的隔离环境中测试与使用，并遵守 Cloudflare 的服务条款与账号限制。

## 高级用法

### 启动参数

- 传入 `--port 3100` 指定端口，传入 `--port 0` 由系统分配端口。
- 传入 `--no-open` 仅启动本地服务，不打开浏览器。
- 传入 `--version` 查看当前版本。
- 若浏览器未能打开授权页，先运行 `npx --yes cf@1.0.0 auth login` 再重新连接。

### 从源码无头部署

以下命令适用于已执行 `npm ci` 的源码目录。命令行优先读取任务环境注入的 `CF_API_TOKEN` 或 `CLOUDFLARE_API_TOKEN`，未设置时复用本机 `cf` 登录。云端作业需单独授权，请勿将密钥写入命令历史或提交到仓库。

```sh
node scripts/deploy-cli.mjs \
  --zone=yourdomain.com \
  --subdomain=cloudflare-edgetunnel \
  --optimize \
  --rule=balanced
```

带值参数统一使用 `--参数=值` 格式。

- `--zone` 指定主域名（必填）。
- `--subdomain` 指定子域标签，默认为 `cloudflare-edgetunnel`。
- `--uuid` 指定自定义 UUID，留空则沿用线上 UUID 或随机生成。
- `--optimize` 在部署完成后立即执行优选。
- `--rule` 配合 `--optimize` 指定规则，可选 `latency`（默认）、`speed`、`balanced`、`google`、`gemini`。

### 可选自有出口

如需配置自有 HTTPS 出口，可在自有主机上运行 `npm run egress`，设置至少 32 位高强度 `EGRESS_TOKEN`（默认监听 `127.0.0.1:18791`，可用 `EGRESS_PORT` 修改并通过自有 HTTPS 反向代理转发 WebSocket），随后在 Pages 生产环境变量中设置 `EGRESS_URL` 与 `EGRESS_TOKEN`（Secret）并重新部署。

### 常见问题

- Pages 发布返回 `8000119` 表示 Cloudflare 拒绝发布新版本，已有线上部署通常仍在运行。可在第 3 步使用 **使用现有节点** 继续优选和导出，如需恢复发布请携带项目名、报错时间与错误码联系 Cloudflare 核查。
- 出现 `fetch failed` 或 `UND_ERR_CONNECT_TIMEOUT` 时，请检查本机到 `api.cloudflare.com` 的连通性，并在重试前于 Pages 控制台确认是否已生成部署。

## 开发、贡献与许可

协议实现位于 `runtime/tunnel.mjs`（VLESS over WebSocket，支持 early data 与 UDP/53 DNS），订阅生成位于 `runtime/subscription.mjs`，优选调度位于 `lib/filter-rules.mjs` 与 `lib/balanced-metrics.mjs`。运行 `npm test` 执行包含本地 `workerd` 运行时、VLESS、部署就绪、限流恢复与订阅导出的自动化测试。

参与贡献与行为准则请见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)，安全漏洞上报请见 [SECURITY.md](SECURITY.md)。项目采用 [MIT 许可](LICENSE)，历史归属与第三方说明见 [NOTICE.md](NOTICE.md)。
