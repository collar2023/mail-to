# `mail-to` — 全球数字送达（Global Digital Delivery · SRD-V1）

> 线上地址：`https://to.aillm.net`  
> 重构日期：2026-12-02  
> 架构哲学：John Ousterhout APoSD（深模块、信息隐藏、把错误定义掉、Design it Twice）+ 零依赖原生 ESM + `cf deploy --prebuilt`

---

## 1. 重构背景与核心对比

`mail-to`（`to.aillm.net`）最初构建于 2025 年底，历经 189 次迭代与 `v10` DO 迁移后积累了严重的依赖膨胀与基础设施冗余。本次 v2 重构彻底剥离了「权益锚定（Anchor）」分支，聚焦单一核心定位——**全球数字送达**，在不牺牲任何核心能力的前提下完成极限瘦身：

| 维度 | 重构前（v1） | 重构后（v2） |
| :--- | :--- | :--- |
| **Worker 产物体积** | **1.9 MB**（52,602 行，手写代码仅占 0.95%） | **79.34 KiB（gzip 22.23 KiB）**，4 个纯 ESM 模块 |
| **前端构建与托管** | 独立 Vite + React SPA（460 KB），手动上传 R2 桶 `mail-to-ui-assets`（遗留大量历史僵尸文件） | 单文件内联原生 HTML/CSS/JS（0 第三方 JS），彻底移除第二个 R2 桶 |
| **npm 依赖与打包器** | 30+ 包（`@solana/web3.js`、`@cloudflare/puppeteer`、`resend`、`bn.js`、`borsh`、`ws`、`unenv`）+ `nodejs_compat` | **0 npm 依赖、0 `node_modules`、0 打包器**，关闭 `nodejs_compat` |
| **Cloudflare 绑定** | **6 件套**：D1 + DO (`LetterDO`) + R2×2 + Queue (`mail-to-pdf-gen`) + Browser Rendering | **2 件套**：1 个 D1 (`DB`) + 1 个 R2 (`CONTENT_BUCKET`) |
| **实体存证交付** | 每次同步拉起无头 Chromium 渲染 PDF（冷启动慢、成本高，队列消费者实为空壳） | **纯前端一键直下**：240 DPI 宣纸朱印原生 A4 PDF 1.4 + 离线自验真 `.html` 证书 |
| **视觉与排版** | 暗黑卡片 + 独立前端工程 | **纸笔墨香 / 书香风格**（`#faf7f0` 纸底、`#121212` 浓墨、`#003366` 财经蓝、`#a82e2e` 朱红印泥、`Noto Serif SC` + `IBM Plex Mono`） |

---

## 2. 关键架构决策（Design it Twice）

### 2.1 存储与状态机：D1 + 读时自愈（Read-Repair）替代 D1 + DO 分裂
- **旧版痛点**：状态同时散落在 D1 (`pending_emails`) 与 DO (`LetterDO`)；`/api/claim` 先把状态改为 `processing` 再校验 OTP，导致输错一次即永久卡死 `409 TX_PROCESSING`；`LetterDO` 在 `waitUntil` 里 `for (150)` 轮询 5 分钟挂起计费。
- **新版设计**：收敛为 D1 单表 `deliveries`（单一事实来源），生命周期 `preparing → pending → broadcasting → confirming → claimed`：
  - OTP 校验完全只读，不通过仅递增 `attempts`，从根源把“锁死错误”定义掉；
  - 校验通过后通过单条 SQL CAS 原子抢锁 `broadcasting`，广播失败立即回滚 `pending`；
  - 广播成功后写入 `confirming + tx_signature`；此后任意 `/api/status` 查询触发**读时自愈**，按需查询 Solana RPC 推进至 `claimed`（超时或链上失败自动回滚 `pending`），彻底消除 DO 后台长轮询与 `v10` 迁移包袱。

### 2.2 区块链代付存证路线选型
对比了线上已有的三条路线：
1. **Solana SAS (`witness-gateway`)**：每条存证新建 PDA 账户需永久锁 ~0.002 SOL 租金、依赖极重（1.9 MB + WebSocket）且丢失双签语义 → **淘汰**。
2. **Base 智能合约 (`witness-base-gateway`)**：Gas 极低、Event 检索优秀，但需引入 secp256k1/ethers 或跨 Worker Service Binding → **备选**。
3. **零依赖原生 Solana Memo 双签（最终采用）**：
   - 利用 Cloudflare Workers 原生 Web Crypto `Ed25519` + `HMAC-SHA256`，仅用 ~150 行纯 JS 实现 Base58、Legacy Transaction 二进制序列化与 JSON-RPC 传输；
   - 保留最核心的密码学语义：**收件人邮箱派生私钥（`userKeypair`）亲自签名 + 平台金库（`treasuryKeypair`）代付 Gas**，将 `SRD-V1:<64位内容SHA-256>|<PDA>` 永久写入 Solana 主网 Memo；
   - 零租金、零外部库。

### 2.3 实体存证交付（零无头浏览器）
- **A4 PDF 存证（一键直下）**：前端 `<canvas>` 以 `1654×2339`（240 DPI）绘制宣纸双线边框 + 朱红方印「存证已讫」+ 全量元数据与完整 Memo 核验指引，再经 ~35 行纯 JS 按 PDF 1.4 `/DCTDecode` 封装为标准 `.pdf` 直接下载，移动端与桌面端 100% 稳定、中文字体零乱码。
- **离线验真包（`.html`）**：下载 ~8 KB 自包含宣纸风 HTML，内嵌纯 JS `SHA-256` 拖放验真器；即便站点未来下线，双击本地文件拖入原文件仍可独立比对哈希并打印归档。

---

## 3. 模块清单与数据契约

```text
/home/ubuntu/workers/mail-to/
├── index.js        # 薄 HTTP 路由 + Resend 原生 fetch 发信 + Turnstile 校验 + 惰性兼容桩
├── solana.js       # SolanaMemoAnchor：Base58 / Ed25519 PKCS#8 派生 / 双签 Memo 交易 / JSON-RPC
├── store.js        # DeliveryStore：D1 单表自动建表 / CAS 状态机 / 读时自愈 / 共享 OTP 防爆破
├── ui.js           # 纸笔墨香单文件前端 + AES-256-GCM 加解密 + 原生 PDF 1.4 + 离线验真包
├── build.mjs       # 零依赖生成 .cloudflare/output/v1/（匹配 Cloudflare Build Output Spec v1）
├── test.mjs        # Node.js 自动化测试（Base58 / RFC 8032 Ed25519 双签 / 状态机 / 前端语法）
├── wrangler.toml   # 参考配置清单（仅声明 DB + CONTENT_BUCKET）
└── README.md       # 本文档
```

### D1 表结构 (`deliveries`)
自动幂等建表（`DeliveryStore.ensureSchema`），不覆盖旧表 `pending_emails`：
```sql
CREATE TABLE IF NOT EXISTS deliveries (
  pda             TEXT PRIMARY KEY,
  recipient_email TEXT NOT NULL,
  content_hash    TEXT NOT NULL,
  otp_hash        TEXT NOT NULL,
  upload_token    TEXT,
  status          TEXT NOT NULL,     -- preparing | pending | broadcasting | confirming | claimed
  attempts        INTEGER NOT NULL DEFAULT 0,
  tx_signature    TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  uploaded_at     INTEGER,
  read_at         INTEGER,
  signed_at       INTEGER
);
```

### API 端点一览
| 方法与路径 | 说明 |
| :--- | :--- |
| `GET/HEAD /` | 返回纸笔墨香单文件前端（`?pda=...` 自动切换为签收/查证视图） |
| `GET /api/treasury` | 只读返回当前 Solana 代付金库公钥地址（绝不暴露私钥） |
| `POST /api/deliver` | 原子单接口送达：验 Turnstile / 邮箱 / 64 位 SHA-256 / 26 MB 上限 → 服务端独立生成 `salt` 与 `otp`（**绝不返回给发件人**）→ 写 R2 与 D1 (`pending`) → Resend 发信（失败自动回滚清理） |
| `GET /api/download?pda=` | 签收前校验 `X-Auth-OTP`（共享 5 次尝试上限），首次查阅幂等记录 `read_at`；前端解密后强制重算 `SHA-256` 比对防掉包 |
| `POST /api/claim` | 校验 OTP 与 `salt` → CAS 锁 `broadcasting` → 双签广播 Solana Memo → `confirming` |
| `GET /api/status?pda=` | 公开只读查证（过滤敏感字段），并在 `confirming` / 僵尸 `broadcasting` 时执行读时自愈 |

---

## 4. 全量代码复核与安全加固记录

上线后针对鲁棒性与边界条件进行了全量审计，修复以下 5 项问题：
1. **`/api/notify` 防重放与防并发双发**：补齐 `status === 'preparing'`、`otp_hash` 及 `deriveIdentity` 强校验；先原子 CAS 切至 `pending` 再发信，发信失败自动 `rollbackToPreparing`。
2. **`/api/download` 封堵 OTP 爆破口**：新增 `DeliveryStore.verifyDownloadOtp`，与 `/api/claim` 共享同一套 5 次错误上限。
3. **`/api/upload` 体积硬拦截与重试容错**：增加 26 MB 服务端硬限制（`413`）；改为先校验 `canUpload` → 写入 R2 → 再消费 `upload_token`；`/api/init` 严格校验邮箱与 64 位十六进制 `content_hash`。
4. **前端异常兜底**：为 `doDecrypt` 增加 `try/catch` 防止错密钥/损坏密文卡死提示；投递失败时自动 `turnstile.reset()` 刷新一次性人机验证 Token。
5. **Solana RPC 超时保护**：`rpcCall` 增加 `AbortSignal.timeout(12000)` 防止 RPC 挂起拖死 Worker。

> **历史资源无损兼容说明**：`index.js` 末尾保留了 2 行惰性空桩（`export class LetterDO {}` 与 `async queue() {}`），仅用于满足 Cloudflare 线上遗留的 DO 命名空间与 Queue Consumer 绑定检查，v2 运行时完全不绑定、不调用、零开销。

---

## 5. 运维与部署指南（`cf` CLI 唯一标准）

### 本地验证与发布
```bash
cd /home/ubuntu/workers/mail-to
node test.mjs                         # 运行 Base58 / Ed25519 双签 / 状态机 / 前端语法测试
node build.mjs                        # 生成 .cloudflare/output/v1/（零依赖）
CI=1 cf deploy --prebuilt --force     # 直推上线至 to.aillm.net
```

### Secrets 清单（已注入线上 `mail-to`）
- `MASTER_SECRET`：收件人身份派生主密钥
- `RESEND_API_KEY`：Resend 发信 API Key
- `TREASURY_SECRET`：Solana 代付金库私钥（支持 Base58 或 JSON 字节数组）
- `TURNSTILE_SECRET`：Cloudflare Turnstile 服务端密钥（对应站点公钥 `0x4AAAAAACNqhda1Tki08uzy`）
- `SOLANA_RPC_URL`：Helius Solana 主网 RPC（已从旧版源码硬编码迁移至 Secret）

### 线上排障记录（2026-12-02）
- 首次实测 `/api/claim` 报错：`Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.`
- 通过新增 `GET /api/treasury` 查得代付金库地址为 `R4DjGezavQ11BJD2QL3GyTADjhCWJR5ciY9UXywhd9h`，链上余额为 `0 SOL`；补充 SOL 后重新点击签收即刻上链，0.79 秒后读时自愈自动确认 `claimed`。

---

## 6. 下一步演进路线：双链并行锚定（Dual-Chain Anchoring）

依托当前已解耦的深模块契约（`deriveIdentity` / `broadcastMemo` / `checkSignatureStatus`），下一阶段演进目标为 **「Solana 主网（全球跨境公开核验）+ 国家区块链（国内权威司法凭证）」双链并行锚定**：

1. **统一存证通道接口（`AnchorProvider` 契约）**：
   - 保持 `store.js`、`ui.js` 与 `POST /api/deliver` 核心流程零改动；
   - 新增独立深模块 `cn-chain.js` 对接国家区块链 / 权威司法存证开放接口，与 `solana.js` 实现同一套签名/锚定/状态查验契约。
2. **双链并行写入与独立容错**：
   - 签收时并行触发 Solana 主网 Memo 双签与国家区块链存证，D1 扩展 `cn_tx_id` / `cn_cert_no` 字段；
   - 单链网络波动不阻塞另一条链的确认，继续沿用读时自愈（Read-Repair）自动补齐双链终态。
3. **双凭证融合交付**：
   - 宣纸朱印 A4 PDF 存证证书与离线自验真 `.html` 包同步展示 **Solana 交易哈希（全球跨境公开核验）** 与 **国家区块链存证编号（国内权威司法凭证）**，实现境内外场景的一体化举证闭环。

---

## 7. 版权声明（License）

`Copyright (c) 2025-2026 Fu Teng (collar2023). All Rights Reserved.`

本项目为专有闭源软件，保留全部商业版权与著作权。未经版权人书面许可，禁止任何形式的复制、分发、修改、转授权、托管提供服务或商业/非商业使用。详见 [LICENSE](./LICENSE)。


