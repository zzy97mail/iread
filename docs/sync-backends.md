# iRead 存储与同步后端：多后端适配详细设计

> 版本 v0.2 · 2026-12-28
> 配套文档：[总体架构分析](iread-architecture-analysis.md) · [同步系统详细设计](sync-design.md) · [阅读统计详细设计](statistics-design.md)
> 范围：**自托管同步服务**的文件存储后端——内置服务器磁盘 / WebDAV / S3 兼容对象存储。结构化数据（进度、书架、标注、笔记、统计事件）的同步协议与合并规则见 [sync-design.md](sync-design.md)。**v0.7（m00571）：三种存储后端全部在 M1 交付**（提前，不再留到 M2），含 `direct` 直连与 `local ↔ WebDAV/S3` 切换迁移。

> **v0.2 变更（2026-12-28 确认）**
> 1. **WebDAV 的目标服务端就是 AList**：AList 用 `/dav/` 对外提供 WebDAV，iRead 的 `webdav` 适配器以"AList WebDAV 实测通过"为验收基线（见 §3.4）。要接阿里云盘、OneDrive、123pan 等，由 AList 挂载后经 WebDAV 接入，iRead 不内置这些网盘的直连驱动。
> 2. **允许客户端直连**：后端可按管理员配置以 `direct` 模式工作，客户端拿到授权后直接与 WebDAV/S3 通信；**默认仍是 `proxy`**（经 sync-server 代理）。WebDAV 直连的代价是凭据要下发到客户端（见 §1.3、§6）。
> 3. **S3 预签名直传/直下默认关闭**：即使后端是 `direct` 模式，S3 预签名也要单独开启（`presignEnabled`）。
> 4. 管理后台带 Web 界面（见 §6、§8）；Linux 客户端首发出 `.deb`。

---

## 1. 先厘清一件事："服务器同步 / WebDAV / S3" 不是三套并行的同步器

用户提出"同步服务希望能提供多种方式：服务器同步、WebDAV 同步、S3 同步等等"。落地时最容易走偏的是做成三套各写各的同步逻辑。**本设计的结论：只有一套同步协议，存储后端可换。**

| 层 | 内容 | 谁负责 |
|---|---|---|
| **同步协议层**（唯一） | 用户名密码登录、设备、增量 push/pull、HLC 合并、冲突处理、统计事件 | `sync-server` + PostgreSQL |
| **文件存储层**（可插拔） | 电子书原文、字体二进制、导出包等大文件 blob | 存储适配器：`local` / `webdav` / `s3` |

也就是说：

- **"服务器同步"** = 默认形态：sync-server 自带磁盘存储（`local`），PostgreSQL 存结构化数据，零外部依赖，一个 `docker compose up` 即可用；
- **"WebDAV 同步"** = 把文件 blob 放到 **AList** 的 WebDAV（`/dav/`）；AList 后面可以挂本地存储、阿里云盘、OneDrive、123pan、WebDAV、S3 等多种驱动。sync-server 仍负责账号、权限与结构化数据合并。**以 AList 为目标服务端，不内置网盘直连驱动**；
- **"S3 同步"** = 把文件 blob 放到 S3 兼容存储（MinIO、AWS S3、Cloudflare R2、Backblaze B2 等）。

客户端**不感知后端类型**：结构化数据与授权永远走 sync-server 的 `/v1/*` 接口；后端切换后客户端无感，目录、进度、笔记不变，只是文件的物理位置变了。**文件传输**有两种方式（§1.3）：默认经 sync-server 代理；管理员开启后可让客户端直连后端（WebDAV 凭据直连 / S3 预签名直连，后者默认关闭）——但无论哪种，客户端拿到的只是后端无关的授权响应。

### 1.1 为什么结构化数据不走 WebDAV/S3 直写

一个自然的想法是"既然有 WebDAV/S3，干脆把 SQLite/JSON 放进网盘目录同步，省掉 sync-server"。**明确不采纳**，理由：

1. **没有字段级合并**：对象存储/WebDAV 是整文件 PUT，没有事务；两台设备离线同时改书签/进度就是整文件互相覆盖，或产生冲突副本，无法按 [sync-design.md §5 合并矩阵](sync-design.md) 逐字段裁决。
2. **没有增量与顺序**：没有用户级单调 `seq` 与 `processed_op` 幂等去重；需要整文件轮询、下载全量。
3. **没有账号与权限**：注册开关、管理员禁用用户、设备令牌撤销、下载授权、配额，都需要服务端；WebDAV/S3 的凭据不适合直接下发给每台客户端（尤其多用户场景）。
4. **可靠性**：覆盖写没有 CAS 语义的网盘会造成静默丢失；对象存储的强一致读后写也替代不了业务级合并规则。

**结论**：WebDAV/S3 只做"blob 后端"，绝不替代 sync-server。若真的只想零服务端，只能牺牲并发合并（单设备写入）并接受整文件同步，这不在本设计范围内。

### 1.2 选型表

| 方案 | 适合 | 优点 | 代价 | 定位 |
|---|---|---|---|---|
| `local` 内置磁盘 | 默认、个人 VPS、NAS Docker | 零外部依赖；快；支持原生 Range 断点续传与原子 rename | 存储在本机，扩容/备份自己管；多实例需共享卷 | **默认推荐** |
| `webdav` | **已有 AList**（后面挂了网盘/本地盘），或想用通用 WebDAV 服务器（Nextcloud 等） | 复用现有存储；接上 AList 等于一次性支持几十种网盘；跨机可访问 | 能力依 AList 版本与底层驱动；网盘限速/配额/风控仍是问题；`Range`、`MOVE` 等需按矩阵实测 | **M1 交付**（v0.7 提前；**目标服务端 = AList**） |
| `s3` | 已有 MinIO/S3/R2/B2；大文件多、想要对象存储的耐久性 | 成熟的对象 API；分片上传；校验；可预签名直传/直下；易扩容 | 引入外部服务/费用；需配置 bucket 与凭据 | **M1 交付**（v0.7 提前；推荐生产用） |

### 1.3 文件传输的两种方式：`proxy`（默认）与 `direct`

v0.1 写的是"客户端只和 sync-server 对话、拿不到后端凭据"。用户确认**允许客户端直连**后，改为按后端配置的两种传输方式：

| | `proxy`（默认） | `direct`（管理员开启） |
|---|---|---|
| 数据路径 | 客户端 ⇄ sync-server ⇄ 存储后端 | 客户端 ⇄ 存储后端（sync-server 只发授权与协调） |
| 凭据暴露 | 后端凭据只在服务端 | **WebDAV：凭据会下发到客户端**；S3：用预签名 URL（不暴露长期密钥） |
| 服务器带宽 | 占用（可限速） | 不占 |
| 统一鉴权/配额/可随时禁用 | 强（每一字节都过服务器） | 弱：直连后无法中途拦截；WebDAV 凭据一旦下发，在凭据轮换前都有效 |
| 适用 | 默认；小规模；想最安全 | 已信任的客户端；大文件多、服务器带宽/流量有限 |
| 兼容性 | 只依赖 sync-server | 依赖客户端能直连后端地址（HTTPS 证书、网络可达、iOS ATS 等） |

**直连不是另一个同步器**：结构化数据、目录、权限判定、下载授权、上传完成校验仍在 sync-server；`direct` 只改变"字节从哪条路走"。后端配置字段：

```
storage_backend.access_mode   'proxy' | 'direct'      -- 默认 'proxy'
storage_backend.access_options jsonb                  -- 如 { presignEnabled: false, credentialHandoff: true }
```

- 管理员在 Web 管理后台为每个后端选择 `access_mode`；`direct` 需显式开启并确认风险提示（见 §6.2）。
- 设备可以仍然选择走代理（客户端设置"文件传输：自动/总是代理"）；`direct` 是**允许**，不是强制。
- 切换 `proxy ↔ direct` 不需要迁移数据，立即生效；已发出的预签名 URL 在过期前仍有效（≤15 分钟）。
- **S3 预签名**是 `direct` 下的一种方式，由 `presignEnabled` 单独控制，**默认 false**：即使 `access_mode='direct'`，S3 也走服务端流式代理，除非管理员显式打开预签名。
- **WebDAV 直连**没有"预签名"这种东西（WebDAV 协议只有 Basic 认证），所以直连必须把 WebDAV 的 URL 与凭据（用户名/密码或 App Password）交给客户端。这是 `direct` 模式的主要安全代价，务必读 §6.2。

---

## 2. 总体架构

```
                     ┌───────────────────────────────┐
                     │        sync-server (单服务)     │
  Web/Windows/Android│  /auth  /sync  /blobs  /uploads│
  ────────────────▶ │  /admin                        │
                     │  ├─ 认证/设备/权限/配额          │
                     │  ├─ 同步合并 (PostgreSQL)       │
                     │  └─ blob 适配层 (BlobStore)     │
                     └──────┬────────────────┬───────┘
                            │                │
                    PostgreSQL         存储后端（三选一）
                    (权威元数据)     ┌──────┴───────────────┐
                                     ▼       ▼       ▼
                                  local   webdav    s3
                               ($DATA_DIR) (PUT/GET) (S3 API)
```

- **PostgreSQL 是权威状态**（账号、实体、blob 元数据、上传会话、配额）。文件 blob 本体在后端；即使后端暂时不可用，已下载的书照常阅读。
- **授权在服务端，字节有两条路**：默认 `proxy` 模式下客户端拿不到 WebDAV/S3 凭据，由 sync-server 代理流式转发；管理员开启 `direct` 后，客户端可直连后端（WebDAV 凭据直连；S3 用预签名且默认关闭）。两条路都先向 sync-server 要授权/上传会话。
- 部署形态：`docker compose` 起 `sync-server` + `postgres`（+ 可选 `minio` 作为 S3 示例，+ 可选 `alist` 作为 WebDAV 示例）。详细见 §8。
- **管理后台带 Web 界面**：用户、注册开关、存储后端、健康检查、迁移任务、配额都在浏览器里操作（§6.1、§8）。

```
   客户端（Web/Windows/Android/Linux）
        │  结构化数据：REST（始终经 sync-server）
        │  文件字节：proxy（默认）经 sync-server ── 或 ── direct 直连后端
        ▼                                   │
  sync-server ──授权/会话──┐                │
        │                 ▼                ▼
   PostgreSQL         ┌──────────┐    ┌──────────────┐
                      │  local   │    │ WebDAV(AList) │  ← AList 挂载本地盘/网盘
                      │  磁盘    │    │     /dav/     │
                      └──────────┘    └──────────────┘
                                         S3（MinIO/R2/B2…）
```

---

## 3. Blob 抽象层

### 3.1 对象键（key）

内容寻址，按用户隔离，避免跨用户去重造成"存在性探测"信息泄露：

```
u/{userId}/sha256/{sha256[0:2]}/{sha256}
```

- `sha256` 是文件原文（未加密）的 SHA-256 小写 hex；**键只由服务端生成**，客户端无法指定任意路径（杜绝路径穿越与覆盖他人对象）。
- 键不可变：内容变化 = 新键。同一用户重复上传相同文件 → 命中已有 blob，秒传。
- 不强制文件扩展名；格式记在 `book_file.format`，下载的 `Content-Type` 与文件名由服务端给出。

### 3.2 接口

```ts
interface BlobStore {
  put(key: string, stream: AsyncIterable<Uint8Array>, meta: { sha256: string; size: number }): Promise<void>;
  head(key: string): Promise<{ size: number; sha256?: string } | null>;
  open(key: string, range?: { start: number; end?: number }): Promise<ReadableStream>; // 返回体 + 实际范围
  delete(key: string): Promise<void>;
  list(prefix: string, cursor?: string): AsyncIterable<{ key: string; size: number }>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}
```

分片/预签名是各适配器的可选能力（`S3Store` 实现 `createMultipartUpload / presignPart / complete / abort`），不污染核心接口。上层只依赖 `BlobStore` 与"上传会话"表。

### 3.3 各后端要点

| | `local` | `webdav` | `s3` |
|---|---|---|---|
| 写入 | 临时文件 → fsync → 原子 `rename` 到正式键 | PUT 到 `key.tmp.<rand>` → `MOVE`（`Destination: 正式键`，`Overwrite: F`）→ 已存在则比对后删临时 | PUT 或分片上传（≥16MB 分片，最多 10000 片）；`If-None-Match: *` 或 HEAD 后决定 |
| 读取 | 直接文件流 + `Range: bytes=` | GET，支持时带 `Range`；不支持则整文件流式读、服务端按范围截断 | GET + `Range` |
| 存在性 | stat | `PROPFIND Depth:0` / `HEAD` | HEAD |
| 列出 | 目录遍历 | `PROPFIND Depth:1` + 分页（按响应大小/令牌，适配器处理） | ListObjectsV2 + continuation token |
| 删除 | unlink | DELETE | DELETE |
| 校验 | 写入后服务端算 sha256 | 读回算或信任写入流 + 大小（迁移时必校验） | `x-amz-checksum-sha256`（若支持）或服务端算 |
| 原子性 | rename 原子 | MOVE 语义原子（依服务器实现），先写临时键再改名 | 单 PUT 原子；分片 Complete 前不可见 |
| 凭据 | 文件系统权限 | URL + 用户名密码 / App Password（Basic over TLS） | endpoint、region、bucket、access key/secret、path-style |
| 断点续传 | 原生 | 依赖 `Range`；不支持时重下（文档明示） | 原生 + 分片上传可续传 |

**WebDAV 兼容性注意（必须做兼容验证矩阵，不要假设）**：

- 部分网盘对 `MOVE` 的 `Overwrite` 头支持不完整、或 `Destination` 需绝对 URL 且已编码 → 适配器需按实测调整并记录；
- `Range` 请求可能被忽略（返回 200 整文件）→ 服务端处理为"忽略 range 从 0 开始"并告知客户端，不能把 200 当 206 处理；
- 坚果云等第三方对非浏览器客户端可能有限制/频率限制（如 WebDAV 请求频率）→ 重试退避、串行上传；
- 自建/Nextcloud 等需使用 App Password 而非登录密码；
- 云盘同步客户端（OneDrive 等）**不是** WebDAV，不在支持范围。

**S3 兼容性注意**：MinIO 常用 path-style（`forcePathStyle`）；AWS/R2 用虚拟主机风格。分片最小 5MB（非末片），`CompleteMultipartUpload` 需要 ETag 列表。R2/B2 的 S3 API 覆盖度需在兼容矩阵中实测。

### 3.4 目标服务端：AList 的 WebDAV（已确认）

用户确认 **WebDAV 以 AList 为目标服务端**：不部署自己的 WebDAV，而是部署 AList，把本地盘、阿里云盘、OneDrive、123pan、WebDAV、S3 等挂到 AList 上，再由 iRead 的 `webdav` 适配器访问 AList 的 `/dav/`。这样"多网盘支持"由 AList 负责，iRead 只实现一个 WebDAV 客户端。

**接入信息（按 AList 文档 2026-12-28 核对；上线前以所用版本的实测为准）**：

| 项 | 值 |
|---|---|
| 地址 | `http(s)://<alist-host>:<port>/dav/`（路径前缀固定 `dav`，不能漏） |
| 认证 | Basic：**AList 用户名 + 密码**（与 AList 网页登录同一套账号） |
| 权限 | AList ≥ v3.42.0 在"用户 → 权限"里需开启 **WebDAV 读取**；写入/删除/重命名还要开启 **WebDAV 管理** 及对应基础权限（创建目录或上传、删除、重命名、移动、复制等） |
| 用途 | 上传/下载书籍与字体 blob；iRead 自建目录结构 `u/{userId}/sha256/...` |
| 推荐基线 | **只用本地存储驱动**（`local`）作为 AList 的挂载：可预测、支持全部 WebDAV 操作 |
| 兼容性未知项 | 网盘驱动经 WebDAV 的 `MOVE`、`Range`、限速、大文件上传、配额报错形态 —— 必须逐驱动实测并在矩阵中标注，不要假设 |

**与 AList 相关的设计后果**：

1. **不要假设 AList 后端支持原子 `MOVE`/条件写**。v0.1 的"临时键 + `MOVE Overwrite: F`"在 AList 上能否成立取决于底层驱动；适配器采用 **PUT 到临时键 →（若支持）`MOVE` 到正式键 → 失败则 `COPY`+`DELETE` → 再不行就"正式键直接 PUT + 完成后服务端算 sha256"的降级链**，每级能力探测一次并缓存。**正确性由 sha256 校验兜底**，不依赖存储层的原子性。
2. **WebDAV 上传会话在服务端保存分片，再合并上传**（`proxy` 模式）：网络对 AList/网盘不稳定时，先收齐到 sync-server 临时目录，校验 -> 再整体 PUT 到 AList，避免半截文件留在网盘侧。`local` 与 `s3` 可边收边写（分片/多段）。
3. **不要直接暴露 AList 给最终用户**：AList 有自己的管理后台和 WebDAV 凭据，iRead 用户不应该登录 AList。AList 只作为服务端后端，由管理员配置；AList 的 WebDAV 账号写进 `storage_backend.config_enc`。**`direct` 模式下这一点会被打破**：如果管理员选择 WebDAV 直连，客户端需要 AList 的 URL+凭据（见 §6.2）——所以 WebDAV 直连默认只建议用于**单一可信用户/内网**，多用户实例建议保持 `proxy`。
4. AList 也有"Cloudflare Workers 代理 / 302 重定向 / 本地代理"等下载策略（见 AList 文档 Common → Web proxy / WebDAV policy）；对 iRead 来说只要 AList 的 `/dav/` GET 能返回数据即可，302 到外部网盘直链会让 `Range` 与校验变得更不确定 → **在 AList 侧给 iRead 使用的账号/挂载点保持本地代理策略**，并在文档中写明。
5. AList 的 IP/限速/风控（尤其网盘驱动）会导致 `429/503`：适配器按状态码退避重试（`Retry-After` 优先），并在 Web 管理后台健康检查里显示。

**AList 挂载的"逐驱动"矩阵（至少实测前 3 个）**：

| AList 挂载驱动 | WebDAV 读 | WebDAV 写 | 说明 |
|---|---|---|---|
| 本地存储 | 预期 ✅ | 预期 ✅ | **发布基线，必须全绿** |
| S3 | 预期 ✅ | 预期 ✅ | 实测 |
| 阿里云盘（Open） | 视驱动 | 视驱动 | 以实测为准；失败则文档写明"该驱动不支持 WebDAV 写" |
| OneDrive | 视驱动 | 视驱动 | 同上 |

---

## 4. 数据模型（新增表）

```sql
-- 可配置的存储后端（MVP：全局一个 active；后期可每用户覆盖）
storage_backend (
  id            text primary key,      -- 'local' | 'webdav' | 's3' | 自定义名
  type          text not null check (type in ('local','webdav','s3')),
  config_enc    bytea not null,        -- 敏感字段 AES-256-GCM 加密（主密钥来自环境变量 IREAD_MASTER_KEY）
  access_mode   text not null default 'proxy' check (access_mode in ('proxy','direct')),
  access_options jsonb not null default '{}',  -- S3: { presignEnabled: false }；WebDAV: { credentialHandoff: true }
  active        boolean not null default false,
  created_at    timestamptz not null default now()
);

blob (
  user_id       uuid not null,
  sha256        text not null,
  size          bigint not null,
  backend_id    text not null references storage_backend(id),
  key           text not null,
  created_at    timestamptz not null default now(),
  primary key (user_id, sha256)
);

upload_session (
  id             uuid primary key,
  user_id        uuid not null,
  sha256         text not null,
  size           bigint not null,
  state          text not null,        -- 'init' | 'uploading' | 'verifying' | 'done' | 'aborted'
  received_bytes bigint not null default 0,
  backend_upload jsonb,                -- S3 multipart uploadId / 已收分片等
  expires_at     timestamptz not null,
  created_at     timestamptz not null default now()
);

-- 文件与书籍/字体的引用关系（详见 sync-design.md §2.1）
book_file ( id, user_id, book_id, blob_sha256, format, filename, size, variant, created_at, deleted_at );
font_file ( id, user_id, family, weight, style, blob_sha256, license_note, created_at, deleted_at );
```

- `book_file` / `font_file` 的**记录**随同步实体的 push 进入 `seq`，所以其它设备能立刻看到"未下载条目"；能否下载取决于 `blob` 是否存在及其后端可用性。
- **上传顺序**：先完成 blob（`upload_session.state = done`，写入 `blob`），再提交 `book`/`book_file` 实体；这样其他设备不会看到"有记录没文件"的悬空条目。若 blob 已存在（同用户同 sha256），跳过上传直接提交实体。
- 删除是两阶段：实体删除（墓碑，随同步传播）→ 30 天宽限期后由一个 GC 任务检查 `book_file`/`font_file` 是否还有有效引用，无引用才删 blob 与 `blob` 行（防止另一本书/字体仍引用同一 sha256）。

---

## 5. 传输协议

### 5.1 上传（默认 `proxy`；`direct` 时可选直传）

**默认 `proxy` 模式**：客户端 → sync-server → 后端，统一鉴权、统一配额、与后端类型无关。

```
1) POST /v1/blobs/check        { sha256, size }
   → 200 { exists: true }                      # 同用户已有该 blob（秒传）
   → 200 { exists: false, uploadId, maxChunkSize?, transfer: 'proxy' }   # 默认
   → 200 { exists: false, uploadId, maxChunkSize?, transfer: 'direct', direct: {...} }
                                                    # 仅当后端 access_mode=direct

2) [proxy]    PUT /v1/uploads/{uploadId}   body = 文件分片（Content-Range 或 ?offset=）
              → 200 { received, size }                   # 幂等：同 offset 重传覆盖
   [direct·S3 且 presignEnabled=true]
              GET /v1/uploads/{id}/parts → { parts: [{ url, headers, expiresAt }] }
              客户端直传各片到 S3，然后 POST /v1/uploads/{id}/parts/complete 报 etag 列表
   [direct·WebDAV]
              服务端返回 { baseUrl, credentialsRef, key }；客户端直接 PUT/MOVE 到 AList /dav/
              （凭据由授权接口一次性发下，客户端存安全存储，见 §6.2）

3) POST /v1/uploads/{uploadId}/complete   → 服务端校验 size + sha256 → 落最终键 → 写 blob 表
   → 200 { blob: { sha256, size } }
   → 409 { error: 'checksum_mismatch' }        # 删临时对象，要求重传
   （direct 模式下：S3 由服务端 CompleteMultipartUpload；WebDAV 由服务端 HEAD + 读取算 sha256）

4) POST /v1/books  （或走 /v1/sync/push）       # 提交 book + book_file 引用，进入 seq
```

- 限制：单文件默认上限 1GB（可配 `MAX_UPLOAD_BYTES`）；分片大小默认 8MB；同一用户并发上传 ≤ 3。读取/上传中不得包住整个文件在内存里 → 始终流式。
- 断点：客户端重开上传时携带 `uploadId` 调 `GET /v1/uploads/{id}` 得已收字节，从断点继续；过期（默认 24h）的 upload_session 由定时任务清理并 abort 后端分片。
- **`direct` 不是默认**：`storage_backend.access_mode` 默认 `proxy`。只有管理员在 Web 后台切到 `direct`，`check` 才会返回 `transfer: 'direct'`。客户端若设置"总是走代理"，则忽略 `direct` 继续用 `transfer: 'proxy'`。
- **S3 直传**：即使 `access_mode='direct'`，也要 `access_options.presignEnabled = true` 才返回预签名 URL；**默认 false**（返回 `transfer: 'proxy'`）。预签名有效期 ≤ 15 分钟，绑定 uploadId 与对象键；完成仍由服务端做 sha256 校验。
- **WebDAV 直传**：上传到 `u/{userId}/sha256/...` 的临时键再移动（若 AList 驱动支持 `MOVE`），否则直接 PUT 到最终键；服务端在 `complete` 时读回计算 sha256。AList 侧需已开 WebDAV 管理权限（§3.4）。

### 5.2 下载（按需，不自动）

```
1) 客户端点击"下载" → GET /v1/blobs/{sha256}/ticket
   → 服务端校验：用户已登录、book_file 存在且属于该用户、blob 存在
   → 200 { url, expiresAt, rangeSupported, size, sha256, transfer }
      transfer='proxy'：url = /v1/dl/{ticket}（短期 HMAC 令牌，≤ 10 分钟）
      transfer='direct' 且 S3 且 presignEnabled：url = 预签名 GET URL（≤ 15 分钟）
      transfer='direct' 且 WebDAV：返回 { url: AList /dav/ 路径, credentialsRef }（见 §6.2）

2) GET {url}
   [proxy] 服务端：验证 ticket → 打开对应后端 blob → 流式返回；支持 Range → 206，否则 200 整文件
   [direct·S3] 客户端直连 S3（预签名 URL）
   [direct·WebDAV] 客户端用发下的凭据直连 AList /dav/ GET，支持 Range 时续传
   
3) 客户端边下边写临时文件，完成后整体校验 sha256；通过才 rename 为正式本地文件并标记 local
```

- **`proxy` 模式下客户端永不获取后端地址与凭据**；`direct` 模式下 S3 拿短期预签名 URL（不暴露长期密钥），WebDAV 拿后端 URL + 凭据（要下发给客户端，见 §6.2）。
- 下载默认只接受"用户显式触发"；不预取；无 prefetch；`local_only → remote` 的语义见 sync-design §2.1。
- 可选服务端限速（`DOWNLOAD_RATE_LIMIT`，默认不限）；手机/墨屏端 Wi-Fi-only 是客户端策略。
- 范围支持：`local`/`s3` 必为 true；`webdav` 由后端能力探测结果给出（首次可做一次 Range 探测并缓存 1 天）。AList 网盘驱动的 Range 可能不支持 → 回退整文件。

### 5.3 失败与重试

| 情况 | 行为 |
|---|---|
| 网络中断（上传） | 保留 upload_session 24h，可续；超时清理并 abort 后端分片 |
| 网络中断（下载） | 客户端保留临时文件，支持 Range 续传；后端不支持 Range 时从 0 重下 |
| 校验失败 | 删除临时文件/临时对象，提示重试；**绝不**把坏文件标记为 local/done |
| 后端暂时不可用 | 上传/下载返回 503（`backend_unavailable`）；客户端显示"存储后端不可用，稍后重试"；本地阅读/同步其余数据不受影响 |
| 配额超限 | 上传前 `413/402` 类错误（如 `quota_exceeded`），不开始传输 |
| 秒传冲突 | 同 sha256 必有同内容（密码学假设），直接复用；无需比对 |
| 删除后又被引用 | 宽限期内只做墓碑，GC 前检查引用；客户端重下可重新上传 |

---

## 6. 凭据、配置与 Web 管理后台

### 6.1 凭据与配置管理（默认 `proxy`；`direct` 为受控例外）

- **`proxy` 模式下所有后端凭据只存在服务端**（默认行为）：
  - 环境变量（最简）或管理员在后台配置（存 `storage_backend.config_enc`，用 `IREAD_MASTER_KEY` 做 AES-256-GCM 加密，启动时要求主密钥存在，缺失则拒绝启动或拒绝保存配置）；
  - 日志、错误信息、接口响应中一律脱敏（`accessKey` 只显示末 4 位）；
  - **默认不下发**任何后端地址与凭据给客户端。
- **`direct` 模式是管理员显式开启的受控例外**（`access_mode='direct'`）：
  - **S3**：不下发长期密钥，只下发短期预签名 URL（绑定 blob 或 uploadId、有效期 ≤ 15 分钟）；且预签名本身还要 `access_options.presignEnabled = true`，**默认 false**。
  - **WebDAV（AList）**：WebDAV 只有 Basic 认证，没有预签名机制，所以直连必须把 AList 的 URL 与一组凭据交给客户端（`credentialHandoff`，默认 true，仅在 `direct` 下生效）。建议给 iRead 单独建 AList 账号/应用专用密码（见 §6.2），管理员随时可在 AList 侧改密使其立即失效。
  - 长密钥只保存在服务端 `config_enc`；下发给客户端的 WebDAV 凭据只进客户端系统安全存储（Windows DPAPI/Credential Manager、Android Keystore、Linux Secret Service；macOS 不在规划，v0.7），绝不明文落盘、不进日志/崩溃报告。
- **MVP 是全局后端**（管理员配一个，全实例生效）；"用户自带 WebDAV/S3（BYO storage）"作为 M2 可选：每用户覆盖一个后端，需要额外处理 SSRF（禁止内网地址、只允许 https、不跟随跳转、DNS rebinding 防护）与配额，因此默认不做。
- **配置前端校验**：保存前调用 `healthCheck()`（写一个随机测试对象到 `_healthcheck/<uuid>` 再读回再删除；WebDAV/S3 都要测试实际 PUT/GET/MOVE 或 DELETE，而不仅仅是列举目录）。
- 轮换凭据：更新配置 → 新凭据立即用于新请求；进行中的上传会话使用旧凭据失败时，客户端重试会走新配置；**若为 `direct` 模式，轮换后已下发的旧凭据要作废** → 客户端下次取 ticket 时自动以新凭据替换或退回 `proxy`。

### 6.2 WebDAV 直连的安全代价与缓解

WebDAV 直连意味着"凭据下发到客户端"，这是与 `proxy` 的根本差别，必须写明代价：

| 代价 | 说明 | 缓解 |
|---|---|---|
| 凭据暴露 | 客户端本地可被提取；被吊销的客户端只要还存着凭据就能继续读写 AList | 给 iRead 建**专用 AList 账号或应用密码**，最小权限（只给 iRead 使用的目录/挂载）；开启 `direct` 时在后台**显式勾选风险确认**；随时改密即失效；在多用户实例默认建议不开启 |
| 无法逐字节拦截 | 直连后 sync-server 无法限速/审计每一次读写 | 仍由服务端做授权、上传完成校验与配额结算；可审计"谁领了凭据/何时"；按需只对内网/可信设备开放 |
| 绕过禁用用户 | 若禁用用户后客户端仍持有凭据，可能继续访问 AList | 禁用用户时服务端立即拒绝发新 ticket/凭据并要求客户端清除；服务端仍要能兜底——`direct` 外发前的"有效性确认"（每次 ticket 都重验用户状态和 `direct` 开关），并建议在内网/单用户场景使用 |
| 地址变更/证书 | 客户端直连 AList 需要能访问其地址、信任其 TLS | 只允许 https；AList 使用受信任证书；`proxy` 作为自动回退 |

结论：**默认 `proxy`**；`direct` 适合**管理员自己就是唯一用户、内网、想省服务器流量**的场景。WebDAV 直连不建议在多用户公网实例启用；S3 预签名也一样默认关闭，按需打开。

### 6.3 Web 管理后台（带 Web 界面）

sync-server 内置一个**服务端渲染或轻量 SPA 的管理后台**，访问 `/admin`，与管理 API 同进程、同会话鉴权（管理员角色）；不放任匿名访问。功能清单（MVP）：

| 页面 | 内容 |
|---|---|
| 登录 | 管理员用户名（默认 `admin`）+随机密码（首次启动时打印到服务端日志）；首次登录强制改密（v0.7，m00571）；会话过期/CSRF/登录限速/审计 |
| 概览 | 用户数、书籍/字体 blob 用量、上传/下载趋势；三个后端的健康状态（打通/不通/慢）；最近错误 |
| 用户管理 | 列表/搜索；创建/禁用/重置密码；角色（admin/user）；**注册开关**（**默认开启** / 关闭 / 仅邀请）；**每用户容量配额（默认 10GB，可逐用户设置）**；会话与令牌查看（可吊销） |
| 存储后端 | 添加/编辑 `local`/`webdav`/`s3` 配置（表单字段随类型变化）；**`proxy` / `direct` 切换**（带风险提示）；**S3 预签名开关（默认关）**；WebDAV 直连时是否下发凭据；保存前 `healthCheck()` 结果展示；设为 active；**AList 接入向导**（粘贴 AList `/dav/` 地址 + 账号，测试"读/写/重命名/删除/范围"） |
| 迁移 | 后端切换向导（选择源/目标→预检→迁移进度→失败重试→切 active→宽限期下线旧后端）；二次确认防止忘记迁移 |
| 配额与限流 | **每用户容量配额默认 10GB**（管理员可设，v0.7，m00571）；实例总容量配额（管理员可设，建议初值 100GB）；上传/下载速率与并发上限；单文件上限（默认 1GB） |
| 审计 | 登录、配置变更、后端切换、凭据下发、用户禁用等事件；可导出 |
| 系统 | 站点名/Logo、公开 URL、SMTP（找回密码/邀请邮件）、版本与升级提示、备份状态 |

实现方式：作为 Go 单独包 `internal/admin`，静态资源用 `embed` 打进二进制（部署零额外依赖）；API 与 `/v1/*` 共用鉴权但走不同路由与角色校验；迁移/健康检查/GC 以**后台任务**执行，前端轮询任务状态。与客户端 App 无关——Web 端是用户阅读的 Web 客户端（PWA），`/admin` 是服务端管理后台，两者分开、不同登录。

---

## 7. 切换后端与数据迁移

因为 blob 键是内容寻址且由数据库记录 `backend_id`，切换/迁移是**搬运**而不是"重写同步"：

1. 管理员添加新后端配置（如 S3），保存前通过 `healthCheck()`；
2. 启动迁移任务（后台 job，可暂停/继续/重试，幂等）：
   - 对每个 `blob(user_id, sha256, backend_id=旧)`：新后端 `head(key)` 已存在且大小一致 → 直接记新位置（若可能再校验 sha256）；否则从旧后端流式读 → 写入新后端 → 校验 sha256 → 在事务内更新 `blob.backend_id`。
   - 期间不删除旧端；**读路径**：先查 `blob.backend_id`，若不在当前 active 后端则去对应后端读（所以迁移中全部可读）。
3. 迁移完成且失败数为 0 → 将新后端设为 `active`，可配置宽限期（如 7–30 天）保留旧端只读，之后再清理旧端对象。
4. 迁移期间新上传写入 active 新后端；中途失败不影响已完成部分，重跑从断点继续。
5. **元数据不迁移**（一直在 PostgreSQL）；客户端无需重新下载已在本机的书，只是从云端再下载时来源变了。

> **风险控制**：禁止"直接改 env 把后端从 local 换到 s3"而不迁移——那样出现文件 404。文档与后台提示必须写明："切换后端前先运行迁移。" 若确实要放弃旧后端，提供"导出/重置"路径并二次确认，避免静默丢文件。

---

## 8. 部署（Docker Compose 示例）

```yaml
# docker-compose.yml（示意；镜像名/版本以上线发布为准）
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB: iread
      POSTGRES_USER: iread
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U iread -d iread"]
      interval: 10s
      timeout: 5s
      retries: 5

  sync-server:
    image: ghcr.io/your-org/iread-sync:latest   # 示意
    depends_on:
      postgres: { condition: service_healthy }
    environment:
      DATABASE_URL: postgres://iread:${POSTGRES_PASSWORD}@postgres:5432/iread
      IREAD_PUBLIC_URL: https://read.example.com
      IREAD_MASTER_KEY: ${IREAD_MASTER_KEY:?32-byte hex}
      IREAD_ADMIN_USERNAME: ${IREAD_ADMIN_USERNAME:-admin}
      IREAD_ADMIN_PASSWORD: ${IREAD_ADMIN_PASSWORD:-}   # 可选；留空时首次启动生成随机密码并打印到服务端日志，首次登录强制改密（v0.7，m00571）
      IREAD_DEFAULT_USER_QUOTA: ${IREAD_DEFAULT_USER_QUOTA:-10GB}   # 每用户默认配额，管理员可在后台修改
      REGISTRATION_ENABLED: ${REGISTRATION_ENABLED:-true}
      STORAGE_BACKEND: ${STORAGE_BACKEND:-local}   # local | s3 | webdav
      STORAGE_LOCAL_ROOT: /data/blobs
      # S3 示例（STORAGE_BACKEND=s3 时填写）：
      # S3_ENDPOINT: http://minio:9000
      # S3_REGION: us-east-1
      # S3_BUCKET: iread
      # S3_ACCESS_KEY_ID: ...
      # S3_SECRET_ACCESS_KEY: ...
      # S3_FORCE_PATH_STYLE: "true"
      # WebDAV 示例：目标服务端是 AList 的 /dav/（STORAGE_BACKEND=webdav 时填写）：
      # WEBDAV_URL: http://alist:5244/dav/        # 容器内用服务名；宿主机则用可访问的 https 地址
      # WEBDAV_USERNAME: ${ALIST_WEBDAV_USERNAME}  # AList 用户名
      # WEBDAV_PASSWORD: ${ALIST_WEBDAV_PASSWORD}  # AList 密码（建议专用账号）
      # STORAGE_ACCESS_MODE: proxy              # 默认；改 direct 才允许客户端直连
      # WEBDAV_DIRECT_CREDENTIAL_HANDOFF: "true"
    volumes:
      - blobs:/data/blobs          # local 后端
    expose: ["8080"]

  # 可选：用 S3 时的自建对象存储示例（也可用外部 S3/R2/B2）
  minio:
    image: minio/minio:latest
    profiles: ["s3"]
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: ${MINIO_ROOT_USER:-minioadmin}
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:?set MINIO_ROOT_PASSWORD}
    volumes:
      - minio:/data
    expose: ["9000"]

  # 可选：用 WebDAV 时的 AList 示例（API/WebDAV 端口 5244；管理界面在同一个端口的 /@manage）
  alist:
    image: xhofe/alist:latest
    profiles: ["alist"]
    environment:
      ALIST_ADMIN_PASSWORD: ${ALIST_ADMIN_PASSWORD:?set ALIST_ADMIN_PASSWORD}
    volumes:
      - alist_data:/opt/alist/data
    ports:
      - "5244:5244"     # 仅内网可达；或走反向代理 https

  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
```

```
# Caddyfile
read.example.com {
    reverse_proxy sync-server:8080
}
```

- 生产必须 HTTPS（Caddy 自动签发证书）。Web 客户端、桌面、Android 都走同一域名。
- **AList 注意**：部署后先在 AList 管理界面（`/@manage`）挂载存储驱动（基线用"本地存储"指向一个卷），在 用户 → 权限 里给 iRead 专用账号开 **WebDAV 读取 + WebDAV 管理** 及创建/上传/删除/重命名权限（AList ≥ v3.42.0）。AList 本身**不需要暴露给公网最终用户**——`proxy` 模式下只有 sync-server 访问它；只有 `direct` 模式才需让客户端能到达它（建议内网或单独受限域名，不要直接暴露 AList 管理界面）。AList 默认账号请立即改密。
- **管理后台**：`https://read.example.com/admin`。首次启动：首个管理员用户名默认 `admin`，**随机密码只在首次启动时打印到服务端日志**（v0.7，m00571）；未设置 `IREAD_ADMIN_PASSWORD` 时由服务生成，设置了则用其值；登录后强制改密。与阅读端 Web 客户端（`/`）分开。
- **账号**：本地用户名+密码+角色（admin/user）；**自助注册默认开启**（管理员可在后台关闭）；**每用户容量配额默认 10GB**（管理员可改）；见 §6.1 与 sync-backend §4（v0.7，m00571）。
- **首次启动引导**：**不再要求 `IREAD_ADMIN_PASSWORD` 必填、不做引导页**（v0.7，m00571）。`admin` 的初始密码由服务**随机生成并打印到服务端日志一次**（如 `Initial admin password: ...`，日志脱敏：不得写入任何其他日志/遥测）；提示部署者立即登录改密，并提醒不要把容器日志原样贴到公开渠道。仍禁止默认弱密码（如 `admin/admin`）；提供 `iread admin reset-password` CLI 作为忘记密码的兜底。
- 备份：`pg_dump`（每日）+ blob 存储备份（local 卷快照/rsync、S3 版本与跨区复制、WebDAV/AList 宿主机数据目录或网盘侧备份）。**数据库与 blob 需成对恢复**（只恢复 DB 会指向不存在的文件）；AList 自身配置/数据（`alist_data` 卷）也需备份。
- 升级：镜像版本化；启动时执行数据库迁移（migrations 幂等）；升级前 `pg_dump`。
- 资源：2C4G 起步，单实例即可；多实例时 `local` 后端要求共享卷（否则各实例看不到彼此文件），`s3/webdav` 天然共享。

---

## 9. 安全与隐私

| 风险 | 措施 |
|---|---|
| 凭据泄露 | **默认 `proxy`**：后端凭据仅在服务端，配置加密存储，日志脱敏，不返回给客户端。`direct` 时：S3 只发短期预签名；WebDAV 需下发凭据（专用账号/应用密码、最小权限、可随时改密、系统安全存储），风险自担并在后台确认 |
| 越权访问文件 | 每个 blob 键含 userId；下载必须换 ticket（验登录 + 书籍归属 + blob 存在）；ticket ≤10 分钟、绑定用户与 sha256、一次性可选 |
| 路径穿越 | key 仅由服务端生成（userId + hex），不接受客户端路径 |
| SSRF（WebDAV URL / 自定义 endpoint） | MVP 仅管理员可配；校验 scheme=https（内网自建可显式允许 http，需开关）；解析后禁止回环/链路本地/私网段（除非管理员显式允许内网）；不跟随跨域跳转 |
| 传输窃听 | 客户端↔sync-server 强制 HTTPS；sync-server↔WebDAV 用 https；S3 endpoint 支持 https（MinIO 内网可 http，首跳仍在集群内） |
| 存储篡改 | sha256 内容寻址 + 下载校验；S3 可用 checksum；开启 bucket 版本/对象锁可选 |
| 恶意文件 | 允许列表扩展名 + MIME 嗅探；上传仅存储不执行；解析（EPUB）在客户端沙箱进行；服务端不做渲染，降低攻击面 |
| 直连绕过同步服务 | 仍由服务端做授权、上传完成校验、配额结算；每次 ticket 重新校验用户状态与 `direct` 开关；禁用用户/关 direct 后不再发新授权；文档与后台明确"直连后无法逐字节拦截，凭据在轮换前有效" |
| 配额滥用 | 每用户/总容量配额，上传前预留并在完成时结算；限速与并发上限 |
| 隐私 | 服务端能看到文件内容（未 E2EE）；明示；可导出可删除；blob 删除为物理删除（宽限期后） |

---

## 10. 测试矩阵

| 编号 | 场景 | 预期 |
|---|---|---|
| B1 | local 上传 → 校验 → 下载 | sha256 一致；服务端不整文件进内存；重启服务后仍可下载 |
| B2 | S3(MinIO) 上传 → 下载 | 同上；分片上传（>16MB）成功；分片失败重试成功 |
| B3 | WebDAV 上传 → 下载 | 同上；服务器不支持 Range 时服务端回退为整文件 200 且客户端能处理 |
| B4 | 客户端断网上传后续传 | 从 received_bytes 继续；不重复整传；过期清理生效 |
| B5 | 客户端断网下载后续传 | 支持 Range 的后端 206 续传；不支持则从 0 重下并提示 |
| B6 | 校验失败 | 不出现 `local` 文件；临时文件被清理；提示重试 |
| B7 | 秒传（同用户同文件） | check 返回 exists；直接创建 book_file；不重复占用配额 |
| B8 | 配额超限（默认每用户 10GB） | 上传前拒绝；不产生半成品 blob；管理员改配额后立即生效 |
| B9 | 删除书籍/字体后的 GC | 引用计数为 0 且过宽限期才删 blob；仍有引用时不删 |
| B10 | 后端切换迁移（local→s3 / webdav→s3） | 迁移中全部可读；失败可重试；完成后切 active 旧端可下线；已下载客户端不受影响 |
| B11 | 后端不可用 | 下载 503 + 明确错误码；书籍目录/笔记/进度同步正常；已下载书可读 |
| B12 | 未授权下载（别人的 sha256 / 无 ticket / ticket 过期） | 401/403；不泄露对象是否存在 |
| B13 | 注册开关关闭 / 管理员禁用后 | 注册 403；被禁用用户的旧 token 失效，下载被拒 |
| B14 | 管理后台健康检查 | 三种后端的真实 PUT/GET/DELETE 都被探测；失败配置不被保存 |
| B15 | `direct` 模式（S3 预签名 / WebDAV 直连）| 默认 `proxy`；S3 预签名需显式开启且默认关；WebDAV direct 拿到 AList 凭据且路径正确；`proxy ↔ direct` 切换后立即生效、无需迁移数据；轮换/改密后旧凭据失效；关 direct/禁用用户后不再发新凭据 |
| B16 | Web 管理后台 | 登录/改密/CSRF/限速；首次启动随机管理员密码打印到日志且仅打印一次；用户禁用后旧 token 失效；**注册默认开启**且关闭后生效；**配额默认 10GB 且可改**；表单保存前 healthCheck；迁移任务可暂停/继续/重试；审计可导出 |

---

## 11. 实施顺序（配合 sync-design §11 的 S4.5）

| 步骤 | 内容 | 产出 |
|---|---|---|
| B0 | 定义 `BlobStore` 接口 + `local` 实现 + 上传会话表 | 单机上传统下载跑通（local） |
| B1 | `/v1/blobs`、`/v1/uploads`、`/v1/dl/{ticket}` 协议 + 校验 + 流式 + 断点 | B1、B4、B5、B6、B7、B8 通过 |
| B2 | `s3` 适配器（SigV4、path-style、分片、预签名可选） | B2 通过 |
| B3 | `webdav` 适配器（目标 = AList `/dav/`；临时键 + MOVE 降级链、Range 探测、兼容矩阵） | B3 通过（AList + 本地存储基线全绿；网盘驱动逐一实测） |
| B4 | 管理后台（Go + embed 的 Web 界面）：配置、healthCheck、加密存储、迁移任务、GC、用户/注册开关、proxy/direct 与 S3 预签名开关 | B9、B10、B11、B14、B16 通过 |
| B5 | 文档：部署（compose）、备份恢复、后端兼容矩阵、切换指南 | 可交付自托管部署包 |

估算：B0–B1 约 1.5 周；B2 约 0.5–1 周；B3 约 1–1.5 周（含 AList 兼容矩阵）；B4 约 1–1.5 周（含 Web Admin 前端）；B4.5 `direct` 模式（S3 预签名 + WebDAV 直连 + 凭据下发与轮换）约 3–5 天；B5 约 3 天。可与 sync-design 的 S2–S4 并行（接口先冻结）。

---

## 12. 常见问题

**Q1：我现在用 AList（挂了阿里云盘/本地盘），怎么接？**
部署 AList → 挂载好存储 → 建一个 iRead 专用账号并开 WebDAV 读取/管理权限 → 在 iRead 管理后台"存储后端"里选 `webdav`，填 AList 的 `/dav/` 地址与该账号。`proxy` 模式下只有 sync-server 访问 AList，最终用户看不到 AList。若你是唯一用户且在内网，可开启 `direct` 让客户端直连 AList /dav/（见 Q2 与 §6.2）。

**Q2：S3 直传直下 / WebDAV 直连什么时候开？**
**默认都关闭（`access_mode='proxy'`）**。要直连时管理员在 Web 后台把该后端切到 `direct`；S3 还需再打开 `presignEnabled`（默认 false）才发预签名 URL。开启后 S3 客户端拿短期预签名 URL（不暴露长期密钥），WebDAV 客户端拿 AList 地址+凭据（建议专用账号、可改密）。两者都由服务端继续做授权、完成校验与配额结算。

**Q3：同一用户可以同时用内置磁盘和 S3 吗？**
MVP 不支持；一个实例一个 active 后端。迁移是"换后端"，不是"并存"。BYO storage（用户自带后端）列入 M2 评估。

**Q4：关闭注册后还能通过 WebDAV 直连上传吗？**
客户端**没有**后端直连凭据（默认 `proxy`），一切文件的访问都经 sync-server 授权，所以注册开关/禁用用户对文件访问同样有效。只有管理员显式开启 `direct` 后客户端才可能拿到凭据；即便开启，**发放凭据前仍每次校验用户状态与 direct 开关**，禁用用户/关闭 direct 后不再下发，客户端下次取授权时会被拒。轮换 AList 密码可使已下发凭据立即失效。

**Q5：迁移会不会丢书？**
迁移是无损的：旧端在验证成功并过宽限期前不删；`blob.backend_id` 逐步切换；任一步失败都停在可重试状态。切后端前必须跑迁移，直接改配置不迁移会导致文件找不到（文档与后台会明确警告）。

**Q6：WebDAV 和 S3 哪个更推荐？**
默认 `local`。已有 AList/网盘、数据想留在自己的网盘目录 → `webdav`（以 AList 为目标服务端，上线前列出实测驱动清单）。已有对象存储/想卸载服务器带宽 → `s3`（MinIO 自建也不错），必要时再开预签名直连。

**Q7：WebDAV 直连不是会泄露 AList 密码吗？**
会，这是直连的固有代价（WebDAV 没有预签名）。所以默认不开启；开启时用专用 AList 账号/应用密码 + 最小目录权限 + https，并接受"可随时改密"。多用户公网实例建议保持 `proxy`。
