# Cloudflare-Edgetunnel — 本地 Web 部署向导

本项目提供独立维护的 VLESS over WebSocket 节点、本地部署向导和节点后台。部署时从仓库里的源码构建，节点、后台与订阅格式转换共用一个 Cloudflare Pages 项目。

工具开源；Cloudflare 资源的费用与限制以账号套餐及平台规则为准，域名需自行准备。

For English setup instructions, see the [English guide](docs/README.en.md).

## 界面演示

<p align="center">
  <img src="https://github.com/Royo-Qiao/Cloudflare-Edgetunnel/releases/download/v1.0.0/demo.webp" width="800" alt="Cloudflare-Edgetunnel Web 向导界面演示">
</p>

## 能做什么

- 部署流程由本地 Web 向导完成：认证 → 配置域名/UUID → 部署 → 优选 IP → 获取订阅链接
- 自动创建 KV 与 Pages 项目，并配置自定义域名和 DNS
- 从 320 个候选 Cloudflare IP 中，按当前网络下携带节点域名 SNI 的 TLS 建连耗时排序，将至多 30 个可连接地址写入订阅配置；此测量不代表下载吞吐或代理全链路速度
- 第 4 步「筛选规则」分为两组。性能排序包括延迟优先（默认）、速率优先和综合优先。服务筛选包括 ChatGPT、Gemini、Twitter 和谷歌服务，经已部署节点探测对应端点，仅保留通过的 IP
- 速率和综合规则使用 [OVHcloud 鲁贝测速文件](https://proof.ovh.net/) 作为统一的下载目标
- 节点采用 `地区-优化[序号][-Gemini][-GPT]` 格式，例如 `新加坡-优化2-Gemini-GPT`。地区取自候选 IP 的 Cloudflare 机房。后缀分别表示 Gemini 网页入口和 OpenAI API 探测通过
- Clash/Mihomo 订阅内置「节点选择」「自动选择」「ChatGPT」「Gemini」「Twitter」「谷歌服务」。ChatGPT 和 Gemini 优先提供对应实测标签的节点，并保留手动选择入口。域名规则由本仓库维护，Gemini 匹配排在谷歌通用规则之前。
- 优选名单为空时，订阅先提供一个通过部署域名连接的默认节点。旧配置显式开启随机 IP 时仍按配置生成。

## 边缘验收

2026-12-09 在隔离的 Pages 项目与 KV 上验证了后台登录、节点列表写入、订阅读取、Mihomo 经 VLESS 访问 Google、Gemini、UDP/53 DNS 和下载测速。OpenAI API 和 X 在独立节点的 TCP 出口断连，同一边缘 IP 上的旧节点分别返回 401 和 200。通过自有出口的路径已在本地 workerd 与 Mihomo 验证，Cloudflare 边缘修复版尚待验收。Cloudflare 对 [Workers 出站 TCP](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations) 有目的地址限制。

### 使用自有 HTTPS 出口

默认使用 Pages 的 TCP 出口。可在一台能够访问目标站的自有机器上运行 `npm run egress`，环境变量 `EGRESS_TOKEN` 使用随机生成的高强度密钥（至少 32 个字符）。服务默认监听 `127.0.0.1:18791`；通过自有 HTTPS 反向代理转发 WebSocket 升级请求，监听端口可通过 `EGRESS_PORT` 指定。

在 Pages 的 production 环境中设置 `EGRESS_URL` 为该代理的 HTTPS 基址，`EGRESS_TOKEN` 为同一密钥（Secret），重新部署使其生效。Worker 对 VLESS 请求中精确指定的 `api.openai.com:443` 和 `x.com:443` 使用这条线路，客户端与目标站之间仍然进行 TLS 握手。配置缺失一项、鉴权失败或出口离线时，这两条连接报错。其他域名以及仅包含目的 IP 的请求仍按原规则直连。生产出口应由你控制并保持在线；本机临时出口只用于验收。

## 独立构建

部署使用 `runtime/`、随包后台静态资源与锁定版本的 Cloudflare CLI `cf 1.0.0`。仓库内置候选 IP 和服务分组，运行时没有上游 Worker 下载、订阅转换服务或魔戒订阅地址。Cloudflare 是部署平台，Google 等站点及 OVHcloud 是实际测速目标。

## 前置准备

- Node.js 22.23+、24.22+ 或 26.12+，范围以 `package.json` 为准
- 一个已经托管在 Cloudflare、状态是 Active 的域名，参考：[Cloudflare 添加站点教程](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) 流程很简单：  

  买一个域名 → 登录 Cloudflare 添加站点 → 选 Free 套餐 → 把域名注册商那边的 Nameserver 改成 Cloudflare 给你的两条 NS 记录，等几分钟状态变成 Active 就行

- 在 [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens) 建一个 API Token，需要这些权限：
  - Zone → Zone → Read
  - Zone → DNS → Edit
  - Account → Workers Scripts → Edit
  - Account → Workers KV Storage → Edit
  - Account → Cloudflare Pages → Edit
  - Zone Resources 限定成你自己的域名

  嫌麻烦可以直接套官方 "Edit Cloudflare Workers" 模板，再加上 DNS Edit 和 Pages Edit 两条权限。

## 快速开始

```bash
git clone https://github.com/Royo-Qiao/Cloudflare-Edgetunnel.git
cd Cloudflare-Edgetunnel
npm ci
npm start
```

打开 `http://localhost:3000`，跟着页面走：认证 → 配置 → 部署 → 优选 IP → 完成。

不想用界面，命令行也能直接部署：

```bash
CF_API_TOKEN=xxxxx node scripts/deploy-cli.mjs --zone=yourdomain.com --subdomain=cloudflare-edgetunnel
```

将 `xxxxx` 和 `yourdomain.com` 替换为自己的 Token 与域名。所有带值参数使用 `--参数=值` 格式。

参数：
- `--zone` 域名，必填
- `--subdomain` 子域，默认 `cloudflare-edgetunnel`
- `--uuid` 自定义 UUID，不填就随机生成
- `--optimize` 部署完进行优选，默认按 TLS 建连延迟排序
- `--rule` 搭配 `--optimize` 指定筛选规则：`latency`（默认）、`speed`、`balanced`、`openai`、`gemini`、`twitter`、`google`

重新部署已有节点时，Web 与 CLI 均沿用原 UUID。请保留原节点域名，已有订阅地址由该域名和 UUID 共同决定。

### 完成后检查

- 在 Cloudflare 控制台确认 Pages 自定义域状态。
- 将生成的订阅链接导入客户端，并确认节点可以连接。
- 保存部署时使用的域名、UUID 与订阅信息，重新部署前先核对。

## 工作原理

```
浏览器 (localhost:3000)
    │  fetch /api/*
    ▼
本地 Express 服务 ──► Cloudflare REST API（ zones / pages / kv / dns ）
                     │
                     └─► 本地构建 runtime/ → cf pages deployments create
                                           └─► VLESS + 订阅 + 管理后台
```

- 协议使用 TLS 上的 WebSocket，支持 VLESS TCP、WebSocket early data 和 UDP/53 DNS。TCP 出站使用 Cloudflare sockets，遵循平台的目的地址限制。
- 订阅使用既有域名和 UUID 的双 MD5 派生方式。Clash/Mihomo、sing-box 和 base64 VLESS 链接均在节点本地生成。
- 在相同子域标签下复用已有 KV 的 `config.json` 与 `ADD.txt`。后台支持登录、编辑这两个文件和获取订阅。
- BestCF 在线优选、第三方订阅转换服务和 Telegram 通知已从节点后台移除。七条优选规则位于本地向导第 4 步。

- Web 和 CLI 入口都使用携带节点域名 SNI 的 TLS 建连测试，默认对每个 IP 测两次并取较小耗时；排序结果写进 KV 的 `ADD.txt`，同时关闭 `config.json` 的「随机IP」
- **资源按子域标签命名**：Pages 项目 `edt-pages-<子域标签>` + KV 命名空间 `edt-kv-<子域标签>`。不同标签对应不同资源；同一账号跨主域复用相同标签时，应先核查资源复用。


## 常见踩坑

**⚠️ 换子域标签或重新部署时，如何保留旧订阅？**

资源名只包含子域标签，不包含主域。使用不同标签会对应不同的 Pages/KV 资源；同一账号下跨主域使用相同标签时，不应假定资源完全隔离。

- 同一个子域重新部署：向导第 2 步会自动读取该子域对应项目的 UUID 并预填沿用，**不会擅自生成新 UUID**
- 网络不通时读不到已部署 UUID，请重试查询或手动填写原 UUID
- 换成不同的子域标签会使用不同资源；已有标签重新部署前，先核对 UUID 与订阅配置


**⚠️ 部署时 fetch failed - 网络问题**

部署过程中如遇报错 `fetch failed` / `UND_ERR_CONNECT_TIMEOUT`，请检查本地是否能连上 `api.cloudflare.com`。

部署先按内容哈希上传缺失的静态文件，再用 `cf` 提交清单与 Worker 包。发布请求发生网络错误时，先在 Pages 控制台确认是否已生成部署，再重试。


## 进阶

部署完成后会提供后台地址：`https://<子域>.<域名>/<UUID>`，管理员密码就是 UUID

节点协议实现位于 `runtime/tunnel.mjs`，订阅生成位于 `runtime/subscription.mjs`。运行 `npm test` 在本地 Workers 运行时验证协议、订阅和后台。

## 贡献

欢迎提 issue 讨论问题，或直接开 PR。环境要求与本地开发步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)；提交 PR 前请先阅读该文档，参与即视为同意 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 许可

当前项目源码采用 [MIT 许可](LICENSE)。旧版本使用的组件及其来源见 [NOTICE.md](NOTICE.md)。
