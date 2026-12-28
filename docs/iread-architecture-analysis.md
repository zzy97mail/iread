# iRead：类微信读书阅读软件的功能、技术与架构分析

> 版本 v0.7 · 2026-12-28
> 目标平台：Web、Windows、Android、Linux（含墨水屏），iOS 预留（M3 之后）
> 读者：产品负责人、技术负责人、创始团队

> **已确认的决策（2026-12-28，v0.5 合并）**
> 1. **纯工具、无商业化**：不做书城、会员、支付、社区、广告。
> 2. **从头构建**：不从 Readest 等现有产品 fork；可借鉴其思路，仅直接使用 MIT 许可的底层库（如 foliate-js）。
> 3. **iOS 不着急**：放在 M3 之后，不作为 MVP 承诺。
> 4. **墨水屏首要是开放 Android 墨屏**：首批真机 **文石 Leaf5、海信 A5**；Kindle/Kobo/reMarkable 不做原生。
> 5. **暂不加入 AI 功能**：不接 AI 问书、不做 AI 导读。
> 6. **账号 = 用户名 + 密码**；提供**管理员账户**管理用户，并可**开启/关闭注册**。首个管理员由部署初始化创建：用户名默认 `admin`，随机密码只在首次启动时打印到服务端日志，首次登录强制改密（v0.7，m00571）。
> 7. **只提供自托管**：没有官方托管服务；交付 Docker Compose 部署包（sync-server + PostgreSQL + 可选存储后端）。
> 8. **书籍文件、字体文件都同步**，但默认**只展示已上传的目录**，**下载由用户自行点击触发**，不自动下载正文。
> 9. **同步后端可换**：结构化数据走 sync-server，文件 blob 存储可选**内置磁盘 / WebDAV / S3 兼容**。**WebDAV 的目标服务端 = AList**（AList 挂载本地盘/网盘，iRead 只实现一个 WebDAV 客户端）；需要其它网盘由 AList 接入。详见 [同步后端与多存储适配](sync-backends.md)。
> 10. **统计口径默认值接受**：有效阅读日/累计书籍 ≥ 60 秒，空闲超时按设备 120/180/300 秒（可调）。
> 11. **同步**与**阅读统计**为本项目重点，详见专题文档：[同步系统详细设计](sync-design.md)、[同步后端与多存储适配](sync-backends.md)、[阅读统计详细设计](statistics-design.md)。
> 12. **允许客户端直连**（v0.4，m00292）：默认仍是 `proxy` 经 sync-server 代理；管理员可在 Web 后台把后端切成 `direct`。**S3 预签名直传/直下默认关闭**（`presignEnabled=false`），WebDAV 直连则需下发 AList 凭据（代价与缓解见 [同步后端 §1.3 / §6.2](sync-backends.md)）。
> 13. **Linux 首发包是 `.deb`**（Debian/Ubuntu；覆盖海信/文石以外的桌面 Linux 用户）；AppImage/rpm 后置。
> 14. **管理后台自带 Web 界面**（sync-server 的 `/admin`，不是 CLI-only），用户/注册开关/存储后端/`proxy|direct`/迁移/健康检查都在浏览器里操作。
> 15. **许可证已确认（v0.5）：`AGPL-3.0-only`**：仓库根目录的 [LICENSE](../LICENSE) 为 AGPL-3.0 原文；源码文件用 `SPDX-License-Identifier: AGPL-3.0-only`；贡献走 DCO（`Signed-off-by`），不收 CLA。各许可证的详细区别见 [许可证选择指南](license-guide.md)。foliate-js（MIT）、PDF.js（Apache-2.0）与之兼容。
> 16. **首发格式口径（v0.7，m00571）**：`EPUB / PDF / TXT / MOBI / AZW3 / FB2 / CBZ` 全部纳入首发（P0）。见 §2.1。
> 17. **平台基线（v0.7，m00571）**：**macOS 不在规划**；Web 只考虑**最新版 Chromium 系浏览器（Chrome/Edge 等）与 Firefox**（Safari 不再作为支持目标，WebKit 只随 iOS/Tauri 出现）。
> 18. **WebDAV / S3 提前到 M1（v0.7，m00571）**：M1 即交付三种存储后端（内置磁盘 / WebDAV（AList）/ S3 兼容）及切换迁移，不再留到 M2。
> 19. **字体（v0.7，m00571）**：**不内置任何字体**；用户可上传字体，并可在"设置"里选为**界面字体**（同时可用于正文排版）；排版默认用系统字体。
> 20. **界面语言（v0.7，m00571）**：M1 只出中文，但所有文案从第一天走 i18n key（`zh-CN` 为默认 locale），以后加语言零重构。
> 21. **注册与配额（v0.7，m00571）**：自助注册**默认开启**（管理员可关闭）；每用户容量配额由管理员设置，**默认 10GB**。
>
> 本文中涉及书城、付费、AI、iOS 的内容保留作"未来可选方向"，不在一期范围内。

---

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 先做什么？ | **本地优先的跨端阅读器 + 账号同步 + 详细阅读统计**。纯工具、无商业化；不做书城、社区、AI（已确认） |
| 一套代码如何覆盖全端？ | **React + TypeScript 写业务与界面**；Web 直接是 PWA；Windows / Android / Linux / 后续 iOS 用 **Tauri 2** 打包原生壳；本地数据用 **SQLite** |
| 用什么阅读内核？ | **foliate-js（MIT）** 做 EPUB/MOBI/KF8/FB2/CBZ 渲染，**PDF.js** 做 PDF；在它外层包自己的 `Locator / Annotation / Settings` 抽象层，隔离上游不稳定性；TXT 自研解析或导入时转 EPUB |
| 后端怎么起？ | **模块化单体**（Go，见 §4.2）：鉴权、同步合并、设备与管理员后台；**PostgreSQL** 为权威状态；文件走可插拔 blob 后端（内置磁盘 / WebDAV（AList）/ S3 兼容）；**默认代理、可开直连（S3 预签名默认关）**；内置 `/admin` Web 管理后台。**只自托管**：一个 `docker compose` 起全部 |
| 墨水屏怎么支持？ | **不是另一个 App**：同一代码库的 E-Ink 模式 + Profile（去动效、纯黑白、局部刷新控制）；首批真机 **文石 Leaf5、海信 A5**（均为开放 Android），另加厂商刷新 SDK 适配层（如 BOOX 的 EpdController） |
| 同步怎么设计？ | 客户端本地优先（SQLite + outbox）→ sync-server 按用户维护单调 `seq` → 各端增量 pull；**按实体类型定合并规则**，笔记正文只追加修订；Locator 跨设备定位。**文件按需下载、存储后端可换**（内置/WebDAV/S3）。详见 [同步系统详细设计](sync-design.md) 与 [同步后端](sync-backends.md) |
| 统计做到什么程度？ | 阅读时长、阅读天数、累计阅读书籍、读完/在读书籍、笔记数量、阅读字数、阅读速度、阅读时长排行、阅读日历等全部由**不可变会话事件 + 实体重算**；口径与采集方式详见 [阅读统计详细设计](statistics-design.md) |
| 风险最大的三件事 | ① 跨端同步冲突与数据丢失 ② 墨水屏 WebView/性能碎片化 ③ 阅读统计采集口径不准导致数字"虚高" |

---

## 1. 产品定位与边界

### 1.1 参考对象：微信读书

微信读书（Weread）当前的能力面可以拆为六层：

| 层 | 能力 | 说明 |
|---|---|---|
| 阅读器 | 排版/字体/主题、划线（多色）、想法、书签、目录、全文搜索、查词、自动翻页、本地导入 | 核心体验，见 [App Store 页面](https://apps.apple.com/cn/app/%E5%BE%AE%E4%BF%A1%E8%AF%BB%E4%B9%A6/id952059546) |
| 内容供给 | 书城、榜单、书单、公众号文章、微信收藏互通 | 靠版权与微信生态 |
| 听书 | 全文朗读、有声书、AI 听书（2025-08 上线鸿蒙版，可调语速/音色/定时） | 见 [报道](http://ex.chinadaily.com.cn/exchange/partners/82/rss/channel/cn/columns/snl9a7/stories/WS689eec43a3104ba1353fd018.html) |
| AI | AI 问书（2024-05，RAG 式答疑并给出处）、AI 导读、AI 大纲（标出重点章节可跳转） | 见 [新华网](http://news.cn/20240802/b9f50967b4354bf4b4fd898ebda26e55/c.html)、[腾讯云](https://cloud.tencent.com/developer/article/2433150) |
| 社交 | 想法、点评、书评、书友圈、读书排行榜、组队/挑战 | UGC + 运营 |
| 商业化 | 体验卡/无限卡、付费会员卡、书币、单本购买 | 会员 + 单本付费 |

2026-05 微信读书还上线了面向 AI Agent 的 [Skill](https://weread.qq.com/r/weread-skills)（搜书、查笔记、看书评、分析阅读数据）——说明"阅读数据可被用户自己的 AI 调用"是一个值得关注的方向。

### 1.2 墨水屏版的关键启示

[微信读书墨水屏官网](https://ink.qq.com/) 有两条线：

- **自研封闭硬件**：安卓 11 定制的封闭系统、6 英寸 Carta1300（300dpi）、2GB+32GB、冷暖前光，无夜间模式；
- **通用墨水屏 App**（`com.tencent.weread.eink`）：界面极简，只有搜索、书架和榜单，适配文石、汉王、墨案、海信、索尼等安卓墨屏设备，并支持查看微信收藏/浮窗里的公众号文章（[Google Play](https://play.google.com/store/apps/details?id=com.tencent.weread.eink)）。

**启示**：墨水屏不是把普通版 App 直接装上去，而是一个刻意"做减法"的独立体验：书架 + 阅读器 + 同步就能打。头部的选择也说明"Android 墨屏设备"是第三方应用最现实的落点。

### 1.3 建议的定位

- **一句话**：一款本地优先、多端无缝同步、为长文深度阅读与墨水屏而生的阅读软件。
- **MVP 边界**：
  - 本地书库（导入 EPUB/MOBI/AZW3/TXT/PDF，以及引擎已支持的 FB2、CBZ），书架管理（标签、合集、排序）；**格式矩阵与首发口径见 §2.1**；
  - 阅读器：排版、主题、字体、翻页/滚动、目录、书签、高亮、笔记、全文搜索、查词；
  - 自托管账号（用户名 + 密码、管理员后台、注册开关）与多端同步（进度、书签、划线、笔记、书架；**书籍与字体文件目录同步、按需下载**）；
  - 阅读统计（时长、天数、连续打卡、书籍数、笔记数、字数、速度、排行、日历）；
  - 个人导出（**笔记 Markdown / JSON**；统计 CSV / JSON）。
- **明确不做（MVP）**：书城、UGC 社区、会员付费、AI 问书、听书、社交排行、官方托管（听书/词典可作为后续可选项，书城/社区/AI/托管不做）。
- **产品原则**：本地数据永远是"第一副本"；没有网络也必须能读、能记；账号只负责同步与恢复；**云端目录可见，文件下载由用户点击触发**。

---

## 2. 功能清单（按优先级）

### P0 —— MVP 必须有

| 模块 | 功能 | 备注/验收 |
|---|---|---|
| 账号 | **用户名 + 密码**注册/登录（**自助注册默认开启**）；**管理员 Web 后台 `/admin`**（用户列表、禁用/删除、重置密码、**注册开关**、**每用户容量配额默认 10GB**）；游客模式先本地使用再绑定账号 | 首个管理员由部署 bootstrap 创建：用户名默认 `admin`，**随机密码只在首次启动打印到服务端日志**，首次登录强制改密（v0.7，m00571）；注册关闭后接口 403，管理员仍可手动建用户（见同步文档 §4、[同步后端 §6.3](sync-backends.md)） |
| 书库 | 导入本地文件（文件选择、拖拽、文件夹批量）；自动解析元数据/封面；去重（按文件 hash）；书架、标签/合集、排序（最近阅读/添加时间/书名）；删除书籍 | 大文件（>100MB PDF）与大批量导入要有进度与失败重试 |
| 阅读器 | 目录跳转、进度显示（章节 + 百分比）、翻页（点击/滑动/按键）、滚动模式、字号/字体/行距/边距/首行缩进、主题（纸白/米黄/深色/夜间/护眼）、翻页动画开关、横竖屏自适应；**界面字体**可选系统字体或用户上传的字体（v0.7，m00571） | **字号/字体/窗口变化后保持阅读位置**（基于 Locator，不基于页码）；**不内置字体**，排版默认系统字体，用户上传字体可同时设为界面字体与正文字体 |
| 标注 | 高亮（可配色/带备注）、划线、书签、按书查看标注列表、跳回原文 | 标注锚点要跨字号/设备稳定 |
| 搜索 | 书内全文搜索（章节级、流式返回结果、结果分组、跳转高亮） | foliate-js 的搜索模块很慢，需自己做索引或增量搜索 |
| 笔记/想法 | 选中文本写想法、查看该书的全部想法 | 想法是否公开，MVP 默认私密 |
| 同步 | 进度、书签、高亮、笔记、书架（增删）、阅读设置的"可同步子集"；**书籍与字体文件：云端目录同步、按需点击下载** | 离线可写入、联网自动同步；冲突可见；文件不自动下载；存储后端可选内置/WebDAV/S3（见 [同步后端](sync-backends.md)） |
| 词典/翻译 | 选中查词（内置离线词典或在线接口）、原文高亮 | **不在 M1**；P1 再接（见 §11 B8） |
| 统计 | **详细版**：阅读时长、阅读天数、连续天数、累计阅读书籍、读完书籍、在读书籍、笔记数量、阅读字数、阅读速度、阅读时长排行（书籍/阅读日/月度/时段/星期）、阅读日历；由会话事件 + 实体本地重算 | 口径见 [统计文档](statistics-design.md)；事件随同步多端一致 |
| 数据 | 导出笔记为 Markdown/JSON；统计导出 CSV/JSON；图书文件与标注的备份/恢复 | 用户数据可带走是信任基础 |

### P1 —— 第二阶段（在确认的范围内）

- **同步增强**：快照/墓碑清理、冲突可见与找回、设备管理、同步状态面板。（**三种存储后端（内置/WebDAV/S3）已提前到 M1**，v0.7，m00571；见同步文档 §2.1 与 [同步后端](sync-backends.md)。）
- **阅读统计完整版**：全部指标、日历、排行、时段分布、年度报告、导出；口径见统计文档。
- **墨水屏深度适配**：E-Ink Profile、厂商刷新策略、"极简模式"、统计页墨屏版式。
- **Linux 桌面版**（CEF 兜底方案）与 PWA 离线。
- **听书/TTS**（可选，先接系统 TTS；不计入阅读统计的"阅读时长"，单独计）。
- **词典/翻译**、批注导出（Markdown/JSON/Obsidian 等）。
- **笔记分享卡片**（本地生成图片，无社交）。

### P2 —— 以后可选（当前**不做**）

- ~~书城 / 会员 / 单本购买 / 支付~~（纯工具无商业化，已排除）
- ~~社区 / 想法广场 / 好友排行 / 关注 / UGC~~（纯工具，已排除；排行仅本地对自己数据）
- ~~AI 问书 / AI 导读 / AI 大纲 / AI 听书~~（暂不加入 AI，已确认；未来如要做再单独立项）
- **公众号/订阅源**（非必须，纯工具可按需后续评估）
- **iOS / iPadOS 版**（不着急，排到 M3 之后）
- 企业/教育/团队功能（不在规划内）

### 2.1 阅读文件格式支持矩阵（v0.7 定稿，首发口径已确认）

> **定稿（v0.7，m00571）**：**EPUB / PDF / TXT / MOBI / AZW3 / FB2 / CBZ 全部纳入首发（P0）**。产品范围（§1.3）、内核能力（§4.2）、上传白名单（[同步设计 §2.1](sync-design.md)）三处已按本表统一。服务端白名单只决定"允许存什么"，不决定"客户端能读什么"；以本表为准。`.azw` 与 CBR 不做。

| 格式 | 扩展名 | 读取路径 | 版式 | 建议首发定位 | 已知限制（现状设计） |
|---|---|---|---|---|---|
| **EPUB** | `.epub` | foliate-js `epub.js`（zip.js 随机访问） | 可重排；固定版式走 `fixed-layout.js` | **P0 核心** | 不执行书内脚本（CSP 必须屏蔽）；SMIL 有声书不支持；竖排/ruby 目前"未验证"，需测试书库；Adobe ADEPT 等 DRM 打不开 |
| **PDF** | `.pdf` | PDF.js（直接接入，不用 foliate-js 的实验适配器） | 固定版式 | **P0** | 只做阅读 + "页码 + 归一化坐标"标注；扫描版无文本层则不可选字/搜索、计字为 `—`（时长仍计入）；扫描件 OCR 属 P2 |
| **TXT** | `.txt` | 自研：编码识别 → 分章 → 生成最简 EPUB 后入库 | 可重排 | **P0** | 识别 UTF-8/GBK/UTF-16；按"第X章/卷/序/楔子"等正则切章；超大 TXT 分段加载；无富文本/内嵌图片 |
| **MOBI** | `.mobi` | foliate-js `mobi.js` | 可重排 | **P0** | 仅**无 DRM** 文件；整本解压后按 `<mbp:pagebreak>` 切节；带 DRM 的打不开 |
| **KF8 / AZW3** | `.azw3`、组合型 `.mobi` | foliate-js `mobi.js` | 可重排 | **P0** | 仅无 DRM；HUFF/CDIC 解压较慢，旧墨屏需实测；`.azw` 不在清单内（不承诺） |
| **FB2** | `.fb2` | foliate-js `fb2.js` | 可重排 | **P0（已纳入首发）** | 引擎已支持；需各配 3–5 本测试书 |
| **CBZ** | `.cbz` | foliate-js `comic-book.js`（zip.js） | 固定版式（图片） | **P0（已纳入首发）** | 只支持 zip 封装的 CBZ；CBR（RAR）不支持；无文本搜索、无字可计 |
| 字体（非书） | `.otf` `.ttf` `.woff2` | 排版用，随字体清单按需下载 | — | 白名单里的配套项，不是阅读格式 | 用户上传需带许可备注；**不内置字体**；用户上传的字体可设为**界面字体或正文字体**（v0.7，m00571） |

**当前不支持（不要宣传为支持）**：任何 DRM 加密书（Kindle DRM、Adobe ADEPT、Readium LCP 等）；CBR/RAR、DjVu、DOC/DOCX、RTF、Markdown、HTML、CHM、UMD、LIT 等；有声书/多媒体（SMIL、音视频）；书内脚本（主动屏蔽）。"本地导入无 DRM"是底线。

**定稿内容**：EPUB、PDF、TXT、MOBI、AZW3 为 P0 主路径；FB2、CBZ 随 foliate-js 免费获得，纳入首发并各配 3–5 本测试书；`.azw` 与 CBR 不做。§1.3、§4.2、[同步设计 §2.1](sync-design.md) 的白名单已统一为 `epub/pdf/txt/mobi/azw3/fb2/cbz` + 字体 `otf/ttf/woff2`。

### 与微信读书的差异化（产品层面，纯工具视角）

1. **"纯阅读器"不打扰**：无广告、无推荐流、无社区；把注意力还给书。
2. **本地文件优先 + 真·离线**：导入即用；文件同步到你的云端后所有设备可见目录，但**不自动下载**，点一下才到本机。
3. **E-Ink 原生体验**：布局、字号、刷新、统计图表都为开放安卓墨屏专门设计（首批文石 Leaf5、海信 A5）。
4. **开放数据与自托管**：标注/统计可导出 JSON/CSV；**只提供自托管**（Docker Compose），数据完全在自己的服务器与自己的 WebDAV/S3 上。
5. **统计深而可信**：每个数字口径明确、可解释，不从空闲时间虚增时长。

---

## 3. 平台矩阵与硬约束

| 平台 | 载体 | 主要约束 | 结论 |
|---|---|---|---|
| Web | PWA（**最新版 Chromium 系 + 最新版 Firefox**） | 浏览器沙箱、文件访问、离线存储配额、OPFS 差异（Chromium 与 Firefox 两套实现） | 必须支持；是"零安装"入口与集成测试场；**不支持 Safari / 旧版浏览器**（v0.7，m00571） |
| Windows | Tauri 2（WebView2） | 系统需装 WebView2 Runtime（Win10/11 一般自带）；长路径、文件关联、安装包签名 | 第一优先桌面端 |
| Android | Tauri 2（系统 WebView / Android WebView） | 系统 WebView 版本碎片化；国产 ROM 缺 Google 服务；文件选择 SAF；后台被杀 | 第二优先，同时是墨屏设备的落点 |
| Linux | Tauri 2 + WebKitGTK 4.1，或像 Readest 那样改用 CEF + X11 | 发行版 WebKitGTK 版本参差、渲染差异；**首发包 `.deb`**（Debian/Ubuntu），AppImage/rpm 后置 | 第三优先；要做好 CEF 兜底的后备方案 |
| 墨水屏（Android） | 同一 Android App，启用 E-Ink Profile | 灰度屏、刷新慢、CPU/内存小、旧 WebView、无 Google 服务、厂商系统差异大。**首批真机：文石 Leaf5（7" Carta1300 300ppi、Android 13 开放系统、4GB+64GB、有 BOOX 刷新 SDK）与海信 A5（5.84" 单色、Android 9、4GB+32GB、较旧但保有量大）** | 需单独的设备适配与测试清单；海信 A5 的 Android 9 / 旧 WebView 是兼容性基线，Tauri 的最低 WebView 要求需在它上面实测 |
| 墨水屏（Linux：Kindle/Kobo/reMarkable） | Web 版（浏览器可用时）或不做 | 系统封闭、越狱才可装第三方（Kobo 可装 KOReader） | 不做原生，仅"可用 Web 版" |
| iOS/iPadOS | Tauri 2 iOS（WKWebView）或原生 Swift 阅读器 | WKWebView 的 CSS 多列排版/内存/性能需实测；App Store 审核；阅读类 App 外部购买链接须申请 Reader App 的 External Link Account 权限且限制地区与条款 | 预留：核心逻辑与 UI 先按"可跨端"写，iOS 放到 M3 再验证 |
| macOS | 不提供 | — | **不在规划**（v0.7，m00571） |

### 3.1 墨水屏的专门约束（必须写进技术设计）

- **显示**：16 级灰度，无彩色（除非 Kaleido 彩墨）；颜色只做区分不做信息载体。
- **刷新**：全刷闪屏、局部刷新留残影；无流畅动画。任何动画在 E-Ink 模式必须降级为"瞬切"。
- **性能**：多数设备 2–4GB 内存、低端 CPU；WebView 常驻内存大，要控制 DOM 规模与图片解码。
- **系统**：文石 BOOX 开放安卓，有 [刷新模式 API/SDK](https://github.com/onyx-intl/OnyxAndroidDemo)（EpdController/RefreshMode）；掌阅多数封闭但部分型号可装 APK；汉王/墨案/海信多为开放 Android（[BOOX 帮助](https://support.boox.com/a7fc/35d5)）。
- **设计建议**：纯黑白主题 + 细线分隔 + 充足留白；**不内置字体**，默认用系统字体（v0.7，m00571），用户上传的字体可选作界面字体或正文字体；正文字号默认偏大（约 18–22sp 等效）；行高 1.6–1.8；点击热区 ≥ 48dp；关闭阴影/渐变/骨架屏动画；只在局部区域触发刷新（菜单、进度条），整页翻页才全刷；按需全刷以清残影（如每 N 页或翻章时）。

### 3.2 首批墨屏设备（已确认）

| 设备 | 关键参数 | 对本项目的含义 |
|---|---|---|
| **文石 BOOX Leaf5** | 7 英寸 Carta1300 黑白墨屏，300ppi（1680×1264），高通八核 + 4GB 内存 + 64GB 存储（支持 TF 扩展），基于 Android 13 的开放系统（BOOX OS 4.x），有实体翻页键、冷暖前光；文石提供刷新模式 SDK（EpdController） | 主力验证机；开放系统可侧载；可接厂商刷新策略；7" 大屏适合双栏/大字号验证 |
| **海信 A5** | 5.84 英寸单色墨屏，Android 9，4GB+32GB，手机形态；无 Google Play，需侧载 APK | **最低兼容基线**：Android 9 + 旧系统 WebView、屏幕小、性能弱；必须验证 Tauri/WebView 能装能跑、大字号下的分页、逐章渲染内存；刷新策略走系统默认（无 BOOX SDK） |

> 参数来自公开资料与测评（见参考来源）；采购/适配前以真机实测为准。两款均为 Android，**同一 APK 发布**，用 E-Ink Profile 自动识别（BOOX 设备型号 / 屏幕特性）而非另出墨屏专版。

---

## 4. 技术选型

### 4.1 候选路线对比

| 方案 | 一套代码覆盖 | 阅读引擎 | 优点 | 风险/代价 |
|---|---|---|---|---|
| **A. React + TS + Tauri 2**（推荐） | Web / Win / Android / Linux / iOS | foliate-js（JS，可直接用） | 与 Web 端 100% 共享；Rust 壳小、启动快；开源参考多；团队栈统一 | 各平台 WebView 差异；Tauri 移动端插件生态不如桌面成熟；iOS 性能待实测 |
| B. Flutter | 全平台（Web 为 Wasm/JS） | 需桥接 foliate-js（Anx Reader 已这么做） | 自绘 UI 一致；桌面/移动成熟 | Web 端加载重、SEO 差、首屏慢；与 foliate-js 的 DOM 集成要走 platform view/JS 桥；团队需 Dart |
| C. Compose Multiplatform | Android/iOS/Desktop/Web(Wasm) | 需桥接 JS 引擎 | Kotlin 团队友好；iOS 1.8.0 起 Stable | Web 端仍为 Beta；桌面与 Web 一致性和生态弱于 React 路线 |
| D. Electron + Web | Win/Linux/Web | foliate-js | 最省事，无 WebView 差异 | 包体/内存大，墨水屏不友好，移动端无解 |
| E. 直接 fork Readest | 全平台 | foliate-js | 起点最高、功能最多 | **[AGPL-3.0](https://github.com/readest/readest)**：分发与网络服务需开源修改，闭源商业化不可行；且需跟着上游节奏走 |

> 参考：Readest = Next.js 16 + Tauri 2 + foliate-js，AGPL-3.0，约 2.79 万 star；Linux 版当前用 CEF + X11（[repo](https://github.com/readest/readest)）。Anx Reader = Flutter + foliate-js，MIT，约 9,550 star（[repo](https://github.com/Anxcye/anx-reader)）。foliate-js 为 MIT（[repo](https://github.com/johnfactotum/foliate-js)）。

**推荐方案 A**，理由：Web 是必做入口，React 与 foliate-js 天然同栈；Tauri 2 的桌面端已验证成熟，移动端也已正式支持（[v2 发布](https://v2.tauri.app/blog/tauri-20/)）；同时保留"Linux 用 CEF 兜底"的开关。若团队是 Flutter/Kotlin 背景且不看重 Web 端，再考虑 B/C。

### 4.2 推荐技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 前端框架 | **React 19 + TypeScript + Vite** | 生态最大，招人容易 |
| 状态/数据 | **TanStack Query + Zustand**（或 Jotai） | Server state 与 UI state 分离 |
| 样式 | Tailwind CSS + CSS 变量主题；或 CSS Modules | 主题靠 CSS 变量切换，E-Ink 一个 class 覆盖 |
| 阅读内核 | **foliate-js**（MIT，以 submodule/pin commit 方式引入，自己维护 fork）+ **epubcfi.js** | 上游 README 明言 API 不稳定，必须隔离；其 CFI 解析模块目前"未用于渲染"，所以定位要靠自己兜底。内核支持的格式：EPUB / MOBI / KF8(AZW3) / FB2 / CBZ，PDF 为实验性适配器（我们用 PDF.js 直接接，见 §2.1） |
| PDF | **PDF.js**（Apache-2.0） | 流式加载、Range 请求；不要用 MuPDF（AGPL，闭源商用需购买授权） |
| TXT | 自研解析/分章，或导入时转成最小 EPUB | foliate-js 不原生支持 TXT |
| 桌面/移动壳 | **Tauri 2（Rust）** | 文件系统、安全存储、通知、生物识别、更新、本地 HTTP/自定义协议 |
| 本地存储 | **SQLite**（桌面/移动：rusqlite 或 tauri-plugin-sql；Web：wa-sqlite/OPFS） | 单一事实来源；标注/进度都是行记录 |
| 本地文件 | 内容寻址（sha256）+ 应用数据目录；书籍文件不重复拷贝；**远端目录条目 = 未下载元数据（不占正文空间）** | EPUB 用 zip.js 随机访问，支持 Range；下载需显式点击 |
| 同步 | **自建同步服务**：实体增量 + Hybrid Logical Clock + 每类数据明确合并规则；版本修订只追加 | 不要用云厂商现成"文件同步"（Dropbox/坚果云 风格）做标注同步 |
| 富文本笔记 | 纯文本/轻量 Markdown；仅多人协同编辑时才用 **Yjs** | MVP 不做协同编辑，避免 CRDT 复杂度 |
| 后端 | **模块化单体：Go**（Gin/chi + sqlc/pgx；Node + Fastify/NestJS 作为团队全 TS 时的备选） | 先单进程；鉴权/同步/管理后台/文件网关在一个服务里；与 AList（Go）同栈便于参考 WebDAV 细节；单二进制 + 静态资源 embed 部署最省事 |
| 数据库 | **PostgreSQL**（不引入 pgvector——暂不做 AI） | 权威状态：账号、实体、blob 元数据、上传会话 |
| 文件存储 | **可插拔 blob 后端**：`local` 内置磁盘（默认）/ `webdav`（**目标服务端 = AList `/dav/`**）/ `s3`（MinIO、S3、R2、B2 等）；内容寻址键 `u/{userId}/sha256/...` | 默认 `proxy` 经 sync-server 流式代理 + Range，凭据不下发；管理员可切 `direct` 让客户端直连：S3 用短期预签名（**默认关闭**），WebDAV 下发 AList 凭据（有代价，见 §6.2）；详见 [同步后端](sync-backends.md) |
| 缓存/队列 | 默认不需要；量大后再加 Redis（限流/缓存）或轻量任务表当队列 | 上传会话/迁移任务用数据库表即可，先不上 Kafka/NATS |
| 全文检索 | 书内：客户端自建索引（倒排，如 MiniSearch）为主；服务端可选 Meilisearch/OpenSearch | 书内搜索离线必须可用 |
| 可观测性 | OpenTelemetry + Sentry + 结构化日志；崩溃上报按设备 | |
| 管理后台 | **sync-server 内置 `/admin` Web 界面**（React 或服务端渲染，静态资源 `embed` 进二进制） | 登录、用户/注册开关、存储后端（含 AList 向导/healthCheck/`proxy|direct`/S3 预签名开关）、迁移任务、配额、审计；与用户 Web 客户端分开（见 [同步后端 §6.3](sync-backends.md)） |
| 测试 | Vitest（单元）、Playwright（Web）、Tauri WebDriver/驱动 e2e、真机矩阵 | 墨屏必须真机 |

### 4.3 关键第三方能力选型

- **TTS**：系统 TTS（Android `TextToSpeech`、iOS `AVSpeechSynthesizer`、Web Speech API）做兜底；云端语音合成（火山、腾讯、讯飞、Azure）做质量；foliate-js 的 TTS 模块可输出 SSML 风格的文本切分。音频按章缓存，播放进度与文本用"字符偏移 → Locator"映射。
- **AI 问书（暂不做，仅留档）**：LLM 用国内已备案模型（或自建/私有化部署）；切片按章节+段落并保留 Locator；向量入 pgvector；回答强制带引用，引用可跳到原文；对生成内容做安全审核与标识。若最终不做，数据库**不需要 pgvector**。
- **词典**：内置 StarDict 格式离线词典（foliate-js 有 `dict.js` 可参考），在线词典作为补充。
- **DRM（若做书城，已排除）**：**Readium LCP** 对电子书发布方是可行选项，但**并非免费**：需 EDRLab 会员与认证，按数字出版年营收收年费（当前公开报价 A 级 Server €1,200/年、移动 App €300/年，超 100 万份/年另按份计费，[定价页](https://www.edrlab.org/readium-lcp/pricing/)，以官方最新为准）。Readium Kotlin/Swift/TS 工具包为 BSD-3-Clause；服务端组件 `lcp-server`（lcpserver/lcpencrypt/lcpchecker）。**本地导入书籍不做 DRM**。
- **支付（已排除）**：微信支付/支付宝（国内）；iOS 内购与 External Link 政策要单独评估——纯工具无商业化，不涉及。

---

## 5. 总体架构

### 5.1 全局图

```
┌────────────── 客户端（一套 TypeScript 代码）─────────────────────────────┐
│  Web PWA        Windows (Tauri)     Android (Tauri, 含 E-Ink)   Linux(Tauri/CEF) │
│  ┌───────────────────── @iread/app（页面/路由/业务状态）───────────────┐  │
│  │  ┌────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐ │  │
│  │  │ sync-client│ │ library      │ │ reader       │ │ stats        │ │  │
│  │  └─────┬──────┘ └──────┬───────┘ └──────┬───────┘ └──────────────┘ │  │
│  │        │               │                │                          │  │
│  │  ┌─────▼───────────────▼────────────────▼──────────────────────┐   │  │
│  │  │ @iread/core: Locator / Annotation / Settings / BookModel  │   │  │
│  │  │  ┌───────────── reader-engine adapter ────────────────┐    │   │  │
│  │  │  │ foliate-js (EPUB/MOBI/FB2/CBZ)  PDF.js   TXT parser│    │   │  │
│  │  │  └────────────────────────────────────────────────────┘    │   │  │
│  │  └────────────────────────────────────────────────────────────┘   │  │
│  │  platform adapters: FS / SQLite / SecureStore / E-Ink SDK      │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└──────────────────────────┬──────────────────────────────────────────────┘
                           │ HTTPS JSON (REST) ｜ 文件：proxy（默认）/ direct（可选）授权下载 + Range（按需）
┌──────────────────────────▼──────────────────────────────────────────────┐
│ 自托管 sync-server（模块化单体，可单进程）                                │
│ ┌──────────────────────────────────────────────────────────────────────┐ │
│ │ auth/account(用户名密码+管理员+注册开关) │ sync(合并, seq) │ library  │ │
│ │ blobs/uploads(BlobStore 适配层) │ stats(服务端可选重算) │ /admin Web │ │
│ └──────────────────────────────────────────────────────────────────────┘ │
│ 数据：PostgreSQL（权威状态） │ Blob 后端：local / WebDAV (= AList /dav/) / S3 兼容 │
│ 直连：access_mode=proxy(默认) | direct；S3 预签名默认关，WebDAV 直连需下发凭据 │
│ 说明：无 AI、无书城、无社交、无支付；无官方托管；无需 Redis/ClickHouse/MQ   │
└──────────────────────────────────────────────────────────────────────────┘
```

### 5.2 客户端内部结构

- **为什么不先把 foliate-js 直接塞进页面**：它的渲染用 CSS 多列（性能和 CSS 支持有限制）、API 会变、CFI 目前只做解析。所以自建一层：
  - `ReaderEngine` 接口：`open(book)`、`goTo(locator)`、`next()/prev()`、`getCurrentLocator()`、`search(query)`、`createHighlight(locator)`、`setStyle(settings)`、`onRelocate(cb)`；
  - `FoliateAdapter` 为当前实现；将来换/补引擎只改适配器；
  - `Locator`：跨引擎、跨端的规范位置表示（见 6.1）。
- **两套主题体系共用**：UI 外壳与书内排版都读取 CSS 变量；`data-theme="eink"` 时关闭所有过渡与阴影。
- **平台适配层**：Tauri 命令（Rust）只暴露最小面：文件读写/选择、应用数据路径、SQLite 访问、安全存储（token）、系统 TTS、通知、E-Ink 刷新控制、**字体文件注册（把用户上传的 .ttf/.otf/.woff2 注册为可用的 CSS/系统字体，含界面字体）**、应用更新。Web 端用 IndexedDB/OPFS + fetch 实现同一接口（Web 端用 `@font-face` + FontFace API 加载用户字体；需校验并拒绝不可解析文件）。
- **i18n**：从第一天走 key（`zh-CN` 为唯一 locale）；建议 `i18next` + `react-i18next`（或 FormatJS/`react-intl`），日期/数字用 `Intl.*`，字符串不硬编码；`uiFontFamily` 与 `fontFamily` 都是设备级偏好（`uiFontFamily` 可在 `设置 → 外观` 选择系统字体名或用户上传字体）。
- **同步客户端**：本地 outbox 表 + 重试；启动/联网/前台恢复时拉取增量；以 cursor 增量同步。

### 5.3 后端服务划分（起步阶段）

| 模块 | 职责 | 存储 |
|---|---|---|
| account/auth | **用户名+密码**登录、会话、设备令牌、**admin bootstrap、注册开关、用户禁用/删除/重置密码** | PG |
| library | 用户书架、书籍元数据、标签/合集；book_file/font_file 目录 | PG |
| blobs/uploads | **BlobStore 适配层**（local/webdav/s3）、内容寻址去重、上传会话、下载授权、Range 回源、配额、GC、后端迁移 | 存储后端 + PG |
| sync | 推送/拉取、按实体类型合并、seq、墓碑/快照、冲突记录 | PG |
| notes | 高亮/想法（私有），以同步实体形式（`annotation` + `note_revision`） | PG |
| stats | 会话事件存储、按需汇总、连续天数；可仅由客户端重算，服务端只存事件 | PG |
| admin | **用户管理、注册开关、存储后端配置与健康检查、`proxy|direct` 切换、S3 预签名开关、配额、迁移任务、审计** | 内置 `/admin` Web 界面（静态资源 `embed`，见 [同步后端 §6.3](sync-backends.md)） |

**不存在的模块（已确认不做）**：书城/目录/定价/订单/会员（catalog/entitlement）、公开社区/关注、AI（ai-orchestrator）、付费 TTS 合成、内容审核流水线。

**原则**：先单库单部署；一个服务内含上述模块，通过接口/事务交互；文件统一走 BlobStore；无 Redis/ClickHouse/MQ 也能起步。

---

## 6. 核心数据设计与协议

> 本节是概览。同步协议、合并规则、冲突处理、墓碑与快照、客户端循环的完整设计见 [同步系统详细设计](sync-design.md)；统计事件/表结构与汇总规则见 [阅读统计详细设计](statistics-design.md)。

### 6.1 Locator（跨设备定位，整个系统最关键的设计）

不同的设备字号、字体、屏幕尺寸会产生不同的"页码"，所以**永远不能存页码**。一个 Locator 需要多锚点并行：

```
Locator {
  bookId, bookHash
  spineIndex: number         // 章节（spine item）
  epubCfi?: string           // EPUB 规范位置，若引擎能生成
  domPath: number[]          // 章节内 DOM 路径（用于渲染）
  charOffset?: number        // 章节文本内的字符偏移（规范化后）
  textQuote: { exact, prefix, suffix }  // 文本引文锚点（容错兜底）
  fraction?: number          // 全书百分比（0..1）——只用于显示与排序
  layout?: string            // 可选的版式快照（仅在需要时）
}
```

- 读取位置时：优先 `epubCfi`/`domPath` 定位；若因文件重新导入或解析器升级导致失败，退化为 `textQuote` 搜索定位；再退化到 `fraction`。
- 用户导入的同一本书在另一台设备上可能有不同版本文件：用 `bookHash`（EPUB 内容 hash）识别；**同一本书不同版本不做自动对齐**（只提示"可能是同一本书"）。
- 书签是 `Locator`；高亮是 `{start: Locator, end: Locator, selectedText}`；想法挂在高亮上，另带 `note` 文本。

### 6.2 核心表（草案）

```
user(id, username UNIQUE(lower(username)), password_hash /* Argon2id */, role 'admin'|'user',
     disabled_at, contact_email?, created_at)
instance_setting(key, value jsonb)                     -- registrationEnabled 等
device(id, user_id, name, platform, app_version, last_seen_at, last_seq)
book(id, user_id, title, author, isbn?, language, cover_key, status, created_at, deleted_at)
book_file(id, user_id, book_id, blob_sha256, format, filename, size, variant, created_at, deleted_at)
font_file(id, user_id, family, weight, style, blob_sha256, license_note, created_at, deleted_at)
blob(user_id, sha256, size, backend_id, key, created_at)   -- 见 sync-backends §4
user_book(user_id, book_id, status, pinned, added_at, last_read_at, tags[], deleted_at)
reading_progress(user_id, book_id, device_id, locator jsonb, percent, hlc, deleted_at)
annotation(id uuidv7, user_id, book_id, type 'highlight'|'underline'|'bookmark',
           locator_start jsonb, locator_end jsonb, selected_text, color, hlc, deleted_at)
note_revision(id, annotation_id, user_id, content, hlc, deleted_at)  -- 只追加修订
reading_session(id, user_id, book_id, device_id, started_at, ended_at, active_ms, scanned_chars, ...)
reading_setting(user_id, device_id?, key, value jsonb, hlc)  -- 设备级默认，可选 user 级
outbox(id, device_id, op_type, payload, hlc, created_at, try_count)  -- 客户端待同步队列
processed_op(user_id, op_id, created_at)             -- 服务端幂等去重
user_sync_seq(user_id PK, last_seq)                  -- 每用户单调 seq
```

> 同步实体表（annotation / note_revision / reading_progress / user_book / reading_session / reading_setting 等）的完整列、合并规则、墓碑/快照、HLC 格式与协议细节以 [同步系统详细设计](sync-design.md) §5–§7 为准；上表是概览，与专题文档冲突时以专题文档为准。**已移除**：`entitlement`（书城）、`visibility public`/`followers`（社区）、`thought` 公开表（想法改为 annotation 上的私有 `note_revision`）、`asset.source='store'`（无书城）。

### 6.3 同步协议

- 拉取：`GET /v1/sync/pull?cursor=<seq>` → `{ changes: [...], nextCursor, hasMore }`。
- 推送：`POST /v1/sync/push` `{ ops: [{opId, type, payload, hlc}] }` → 每条的 `status: applied | duplicate | conflict | rejected`。
- 幂等：`opId`（客户端生成 UUID）去重；重复推送返回 `duplicate`。
- 冲突按类型定规则（**不要一个 LWW 走天下**）：

| 数据类型 | 合并规则（与 [同步设计 §5.2](sync-design.md) 一致） |
|---|---|
| 阅读进度 | `hlc` 最大者为"当前进度"；`furthest` 取 `percent` 最大只增不减。**阅读中不打断**：别的设备更新后只在顶部给"另一设备读到 X%，点击跳转"提示 |
| 书签/高亮 | 不同 id 取并集；高亮锚点/选中文字创建后不可变，`color` 等字段 LWW；整条删除是墓碑，与更晚的修订按 hlc 比较 |
| 想法（笔记） | 只追加 `note_revision`，多端修订都保留，当前显示 hlc 最大未删除者，可查看/恢复历史；删除是特殊修订，可被更晚的恢复覆盖 |
| 书架成员/书籍状态 | 成员关系按 added/removed hlc 比较并留墓碑（≥180 天）；"读完/在读"字段级 LWW 且追加 `status_event` 事件 |
| 标签 | 集合型字段按元素做 OR-Set 式合并（加/删各带 hlc） |
| 阅读设置 | 默认 `scope=device` 不同步；仅用户明确勾选的 `user` 级设置 LWW |
| 统计会话 | 事件不可变只追加；按 `id` 去重；重叠时段不特殊处理（见统计文档 §3.5） |
| 顺序保证 | HLC（物理时间 + 逻辑计数 + 节点 id）排序；服务器 `seq` 为增量游标 |

- **时区**：所有时间戳 UTC 存储；"阅读日"按会话开始时的设备本地时区偏移固化为 `dayKey`。
- **墓碑保留**：至少 180 天（游标失效返回 `RESYNC_REQUIRED` 走快照）。
- **撤销/重做**：客户端本地操作栈；不影响同步协议。
- 完整协议（op 格式、去重表、snapshot、离线队列、错误码、测试矩阵）见 [同步系统详细设计](sync-design.md) §5–§7。

### 6.4 API 草案（REST）

```
POST /v1/auth/login                 # 用户名 + 密码
POST /v1/auth/register              # 注册开关关闭时 403
POST /v1/auth/refresh               # 轮换 refresh token
POST /v1/auth/logout
GET  /v1/instance/config            # 公开配置：注册是否开启、版本

# 同步主路径（详见 sync-design）
GET  /v1/sync/pull?cursor=          # 增量拉取
POST /v1/sync/push                  # 增量推送（幂等）
GET  /v1/sync/snapshot              # 新设备全量恢复

# 文件：目录随同步实体走，文件按需下载（详见 sync-backends）
POST /v1/blobs/check                # {sha256,size} → exists / uploadId（秒传或开始上传）
PUT  /v1/uploads/{uploadId}         # 分片上传（默认 proxy）
POST /v1/uploads/{uploadId}/complete
GET  /v1/uploads/{uploadId}         # 已收字节（断点续传）
GET  /v1/blobs/{sha256}/ticket      # 下载授权 → { transfer: proxy|direct, url, expiresAt }
GET  /v1/dl/{ticket}                # proxy：流式下载（支持 Range）
# direct 时：S3 返回短期预签名 URL（presignEnabled 默认 false）；WebDAV 返回 AList /dav/ 地址 + 一次性下发的凭据引用
# 可选：GET /v1/uploads/{id}/parts（S3 分片预签名）、POST /v1/uploads/{id}/parts/complete
# 历史别名（可选）：POST /v1/assets/upload-url → 302 到上述上传流程

GET  /v1/library                    # 书架（含未下载条目与封面）
DELETE /v1/library/{bookId}
GET  /v1/books/{id}                 # 元数据 + 目录（书内全文搜索在客户端）
GET  /v1/me/stats?from=&to=         # 可选：服务端汇总；默认客户端重算
GET  /v1/devices
DELETE /v1/devices/{id}

# 管理后台（仅 admin；内置 /admin Web 界面 + 等价 REST）
GET  /v1/admin/users                # 列表/搜索
POST /v1/admin/users                # 手动建用户
PATCH /v1/admin/users/{id}          # 禁用/启用/重置密码/改角色
PATCH /v1/admin/instance            # registrationEnabled 等
GET/PUT /v1/admin/storage           # 存储后端配置（凭据脱敏）；含 accessMode、accessOptions.presignEnabled（默认 false）
POST /v1/admin/storage/healthcheck  # 实测写入/读取/删除
POST /v1/admin/storage/migrate      # 启动/查看迁移任务
GET  /v1/admin/audit                # 审计（登录、配置变更、凭据下发等）
```

- 统一响应结构 `{ code, message, data, traceId }`；分页用 cursor；错误码表化。
- **不提供** `/v1/auth/otp/*`（手机号登录已否决）、`/ask`（AI）、`/tts/tasks`、书城目录接口。
- 实时性：不做 WebSocket；触发式拉取（启动/联网/前台恢复/手动）足够。

---

## 7. 关键难点与对策

### 7.1 阅读引擎

- **性能**：foliate-js 的 paginator 用 CSS 多列，大章节重排慢。对策：按章渲染（一次只挂载当前与相邻章节）；缓存"视口 + 字号 + 字体 + 行距"对应的分页结果；图片懒加载；长章节拆分。
- **兼容性**：EPUB 里的奇怪 CSS、字体混淆、竖排/注音（ruby）、固定版式（固定版式走固定布局渲染器）、SMIL 有声书（暂不支持）。先做保证：README 里明说"竖排、ruby 未验证"，要在测试集里补中文竖排图书。
- **安全**：EPUB 可含脚本。foliate-js 明确要求用 CSP 屏蔽一切非 `'self'` 的脚本；自研导入管线也要做：不执行书中脚本、剥离外链资源、限制内部帧大小、校验 zip 路径穿越（zip slip）、大炸弹防护。
- **TXT/大文件**：TXT 先识别编码（UTF-8/GBK/UTF-16），按行切章（正则识别"第X章/卷/序/楔子"等），生成最简 EPUB 后入库；超大 TXT 分段加载。
- **PDF**：PDF.js 仅做阅读与简单标注定位（页码 + 归一化坐标），与 EPUB 的 Locator 区分类型；扫描版 PDF 的摘录高亮属于 P2（需文本层/OCR）。
- **导入管道**：解析 → 校验 → 封面提取 → 元数据（可手动修正）→ 内容寻址入库 → 本地建索引 → 若用户已登录且启用文件同步，则异步上传并生成云端目录记录（其他设备看到未下载条目）。任何一步失败都保留原文件并给出可读错误。

### 7.2 墨水屏适配的实现路径

1. **E-Ink Profile（纯前端能力）**：检测（用户手动开关 + 设备型号识别）+ 主题/动效/字体/触控热区的 CSS 变量覆盖；关闭平滑滚动与阴影；图片降采样；分页模式为默认。
2. **厂商刷新控制（Android 桥）**：按厂商做 adapter（BOOX 的 EpdController/RefreshMode 等）；策略：翻页走局部/快速刷新，整章切换或进入新章节时全刷；提供"残影清理频率"设置。无 SDK 的设备一律走系统默认。
3. **设备分级**：S 级原生安装并接厂商刷新策略 —— **文石 Leaf5**（BOOX SDK）；A 级原生可用、走系统默认刷新 —— **海信 A5** 及其他 Android 墨屏；B 级（Kindle/Kobo/reMarkable）不承诺原生，仅 Web。首次适配必须在这两台真机上跑通安装、打开、翻页、同步、下载、统计页。
4. **"极简模式"**（可选）：只保留书架 + 阅读器 + 本页菜单，进一步减少内存与重排。参考微信读书墨水屏 App 的克制。

### 7.3 同步与多端一致性

- 先做"单用户多设备"，不做协同编辑。
- 每类数据独立合并规则（见 6.3）；服务端是裁决方，客户端保留本地未同步队列。
- 时钟不可信：用 HLC + 服务端 seq，不以设备本地时间排序。
- 测试要覆盖：离线改标注→另一台在线改同一条→合并；删除后另一台修改；同一本书两端导入不同文件；设备时间错乱。

### 7.4 AI 问书（**暂不做**，仅留档为未来可选设计）

- 流程：用户选中文本或提问 → 检索（章节切片 + 当前上下文 + 用户笔记）→ LLM 流式作答 → 引用标注 `[bookId, locator]` → 点击跳原文。
- 切片：按章节 + 段落，块大小 300–800 字，overlap 少量；保留 Locator；嵌入入 pgvector。
- 成本：按书预计算一次嵌入（有上限），问答走按需检索；缓存常见问题。
- 安全与合规：输入输出审核；AI 生成内容标识；对未成年人限制；明示"AI 可能有误、以原文为准"；用户数据默认不用于训练。
- 不要用 AI 直接给出的"章节名/页码"做跳转依据，只用服务端生成的 Locator 引用。

### 7.5 听书（可选 P1，暂不做 AI 听书，仅系统 TTS 可选）

- 章节文本切句 → 与 Locator 建立"句子 → 字符偏移"映射；播放时按句高亮。
- 合成：优先云端（定时、音色），失败回退系统 TTS；音频按章缓存（对象存储 + 本地 LRU）；后台播放需要平台媒体会话（Android MediaSession / Web Media Session API）。
- 暂停/继续/跳转：以"句子序号"作为音频进度锚点；跨设备同步仍以阅读 Locator 为准（"我在读到这里，打开听书从这里开始"）。

### 7.6 书城与付费（已确认不做，仅留档供未来评估）

- 内容授权是核心壁垒：出版社授权或电子书分销平台（需法务与商务）；没有内容就别先做书城。
- DRM 三选一：① Readium LCP（需付费会员/认证，生态最标准）；② 自研 AES 加密 + 设备绑定密钥（成本低，安全性一般，防君子不防破解）；③ 不加密仅水印（弱保护）。不建议自研 DRM 宣称"安全"。
- 交付：DRM 的授权文件（license）与内容分离；下载走预签名 + 分块；离线租期/归还、导出限制。
- 支付与平台费：Android 走微信/支付宝（若上架华为/小米商店按其规定）；iOS 的 Reader App 可申请 External Link Account 权限（外部购买链接），但会有"不得同时提供 App 内购买"等约束，具体按 Apple 当时政策；国内微信小程序渠道另有规则。
- 审核与资质：见第 9 节。

### 7.7 客户端安全

- 令牌放系统钥匙串/安全存储；不落 localStorage。
- 传输 TLS + 证书校验；下载资产用短时效签名 URL。
- 导入文件不可信：沙箱解析、校验大小/条目数、防 zip slip/zip bomb。
- WebView 安全：CSP、禁用远程代码、只允许应用内资源。
- 日志脱敏（不打印正文内容与令牌）。
- 反调试/防二次打包只能提高门槛，别当安全边界。

---

## 8. 性能与质量目标（建议先立指标再开发）

| 指标 | 目标（建议值） | 说明 |
|---|---|---|
| 冷启动到书架可交互 | 桌面 ≤ 1.5s；Android 中端机 ≤ 2.5s | 测量真实设备 |
| 打开一本书到可读 | ≤ 1s（已缓存） | 首次解析可放宽 |
| 翻页响应 | 翻页键到内容更新 ≤ 100ms（桌面）/ ≤ 250ms（中端 Android 墨屏） | 墨屏还有刷新时间不可省 |
| 大章节重排（改字号） | ≤ 300ms/章 | 用缓存避免每次全量重排 |
| 内存峰值 | 普通书 ≤ 200MB 桌面 / ≤ 300MB Android | 图片多、PDF 另计 |
| 同步端到端延迟 | 在线时 ≤ 5s（P95） | outbox 重试间隔策略 |
| 崩溃率/无 ANR 率 | 崩溃 < 0.2% 会话；ANR < 0.1% | |
| 安装包体积 | Tauri 桌面 ≤ 15MB；Android AAB ≤ 20MB（不含词典） | 词典按需下载 |
| 可访问性 | 屏幕阅读器可读、字号放大不破版 | 与电子书无障碍规范（EPUB Accessibility）对齐 |

---

## 9. 合规、隐私与安全（中国大陆）

> **已确认纯工具、无商业化、无 AI**：与本项目实际相关的主要是"始终需要"一栏（个人信息保护、ICP/APP 备案、等保、未成年人保护、隐私政策）。出版/电信/文化/算法/AI 相关许可只在未来若做书城、社区或 AI 时再评估。
>
> 以下为事项清单，非法律意见；上线前需法务与合规顾问逐项确认。

**若从"本地阅读器"起步（推荐）**，合规面小很多：主要是个人信息保护、APP/网站备案、隐私政策与未成年人保护。**一旦做书城、社区、AI，合规成本陡增**。

| 类别 | 事项 | 何时需要 |
|---|---|---|
| 主体与网络 | ICP 备案、APP 备案（[工信部 105 号文](https://www.gov.cn/zhengce/zhengceku/202308/content_6897341.htm)）、公安联网备案 | 有网站/APP 对外提供 |
| 出版 | 网络出版服务许可证（在线出版/传播图书）、出版物经营许可证（零售/批发） | 书城与付费内容 |
| 电信业务 | 增值电信业务经营许可（视收费模式评估） | 会员/付费 |
| 文化 | 网络文化经营许可证（若涉网络表演、音乐、动漫等） | 按业务形态 |
| 安全 | 网络安全等级保护定级备案与测评（通常至少二级） | 有用户数据的系统 |
| 个人信息 | 隐私政策、告知同意、最小化收集、账号注销、数据出境评估（若有出境） | 始终 |
| UGC | 内容审核、举报、辟谣、账号管理、青少年模式 | 社区/公开想法 |
| 算法与 AI | 算法推荐备案与安全评估；生成式 AI 服务备案（含调用第三方模型的情形）；AI 生成内容标识（2025-09-01 起施行） | 有推荐流 / AI 功能 |
| 未成年人 | 《未成年人网络保护条例》（2024-01-01 施行）、未成年人模式指南 | 始终，尤以社区/付费为重 |

**隐私设计建议**：**只自托管**——部署者就是数据控制者；用户导入的书籍与字体在用户点击上传后进入云端（目录同步到各端、文件按需下载）；不上传用户没选的文件、不自动扫描本地目录；提供"彻底删除账号与数据"与数据导出；服务端不记录笔记正文与文件内容到日志；不做 AI，不向第三方发送内容。若部署者面向公众提供服务，其仍需履行备案/隐私政策等义务，README 中明示。

---

## 10. 研发路线图与团队

| 阶段 | 时长（指示性） | 交付物 | 验收 |
|---|---|---|---|
| **P0 技术验证** | 4–6 周 | foliate-js 集成到 Web + Tauri 桌面壳；导入 EPUB/TXT 并翻页；Locator 读写；在**文石 Leaf5 与海信 A5**上跑通 Android 壳 | 4 个平台（含两台墨屏真机）能打开同一本书并保持位置 |
| **M1 可用 MVP** | 3–4 个月 | Windows + Web + Android；**自托管 sync-server（用户名+密码、管理员、注册开关、同步+按需文件下载）+ `/admin` Web 管理后台**；**三种存储后端 `local` / `webdav`（AList）/ `s3` + 上传队列 + 后端切换迁移**（v0.7 提前）；**`direct` 客户端直连（S3 预签名默认关；WebDAV 下发 AList 凭据）**；书库、阅读器全套、本地统计、导出 | 内测 20–50 人：可替代微信读书读本地书；Docker Compose 一键部署通过；存储后端测试矩阵（B1–B16）通过 |
| **M2 同步增强与打磨** | 2–3 个月 | 冲突可见与找回、设备管理、统计完整版；PWA 离线；**Linux `.deb`**；E-Ink 厂商刷新适配；E2EE/遥测/签名等 §11 中 A/B 组未定项的落地（若采纳建议） | 多端同步测试矩阵通过；统计口径测试全绿 |
| **M3 打磨与可选扩展** | 3 个月+ | Linux AppImage/rpm 与精修；E-Ink 适配扩展；可选听书/词典；**iOS 验证版**（M3 之后，不着急） | iOS 可用 |
| **暂不做** | — | 书城、会员、社区、AI（见 P2） | — |

> 同步与统计的详细里程碑见 [同步文档 §11](sync-design.md) 与 [统计文档 §9](statistics-design.md)；它们可与 M1/M2 并行推进。

**团队最小配置（6–7 人）**：前端/跨端 2（其中 1 人负责阅读引擎）、Rust/桌面移动 1、后端 1–2、设计 1、QA/产品 1（兼）。如果只做验证，2–3 人即可跑 P0。

---

## 11. 风险与待决策问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| foliate-js 不稳定、CSS 多列渲染慢 | 核心体验受损 | 适配器隔离 + pin commit + 自建测试书库 + 性能预算；必要时换/补引擎 |
| WebView 碎片化（Android 旧 WebView、Linux WebKitGTK） | 兼容 bug | 设备分级；Linux 准备 CEF 兜底；最低 WebView 版本策略 |
| iOS 性能与审核 | 上线推迟 | 早做 WKWebView 性能 spike；不把 iOS 当作 MVP 承诺 |
| 同步冲突处理错误 | 用户丢笔记（最不可接受） | tombstone、幂等、冲突可见、端到端测试、服务端审计日志 |
| 墨水屏厂商碎片化 | 刷新体验参差 | 一级设备清单 + 分级降级，不做"全设备完美"承诺 |
| 内容版权/资质 | 无法做书城 | 不适用（已确认纯工具、不做书城） |
| AI 成本与幻觉 | 成本失控/误导用户 | 不适用（已确认暂不做 AI） |
| 隐私/合规 | 下架风险 | 本地优先、数据最小化、尽早备案与法务评审 |

**已确认的决策（2026-12-28）**：

| 问题 | 决定 | 影响 |
|---|---|---|
| 商业模式 | **纯工具、无商业化** | 不做书城、会员、支付、社交、广告；第 7.6 节与 P2 内容不在一期范围；**只提供自托管**，无官方托管 |
| 从零自建 | **是**（不 fork Readest） | 直接用 foliate-js（MIT）等底层库，自建阅读器外壳与同步后端；自身许可已定为 **AGPL-3.0-only**（见 [许可证指南](license-guide.md)）；参考 Readest/Anx 的架构思路 |
| iOS | **不着急，M3 之后** | MVP 不承诺 iOS；先把 Web/Windows/Android/Linux 与开放安卓墨屏做好 |
| 墨水屏 | **首要是开放 Android 墨屏** | 第一优先适配文石/汉王/墨案/海信/掌阅开放款；Kindle/Kobo/reMarkable 不做原生 |
| AI | **暂不加入** | 不做 AI 问书/导读/大纲；第 7.4 节保留为未来可选设计；统计文档的"阅读速度/字数"不涉及 AI |
| **账号体系** | **用户名 + 密码**；**管理员账户**管理用户、可开关注册（**默认开启**） | 不做手机号/邮箱登录；首管理员 bootstrap 创建，**用户名默认 `admin`、随机密码只打印到首次启动日志、首次登录强制改密**（v0.7，m00571）；注册开关是服务端权威状态（同步 §4）；每用户容量配额**默认 10GB**，管理员可设 |
| **部署形态** | **只提供自托管** | 无官方托管；Docker 镜像 + `docker compose`（sync-server + PostgreSQL + 可选存储后端）；部署者即数据控制者 |
| **文件同步** | **书籍、字体文件都要同步，但按需下载** | 目录/封面/元数据同步到各端，默认只有目录（未下载条目）；文件本体不自动拉取，用户点击才下载（同步 §2.1） |
| **同步方式** | **结构化数据 = 自建 sync-server；文件 blob 后端可选 内置磁盘 / WebDAV / S3 兼容** | 不是三套同步器；只有一套同步协议，存储层可插拔、可迁移（[同步后端](sync-backends.md)） |
| **统计门槛** | **接受默认值** | 有效日/累计书籍 ≥ 60 秒；空闲超时桌面 120s / 手机 180s / 墨屏 300s，可调 |
| **首批墨屏** | **文石 Leaf5、海信 A5** | 同 APK + E-Ink Profile；Leaf5 接 BOOX 刷新 SDK（S 级），海信 A5 为最低兼容基线（A 级，Android 9） |
| **WebDAV 目标服务端** | **AList**（v0.4 拍板） | iRead 只实现 WebDAV 客户端；本地盘/阿里云盘/OneDrive 等经 AList 挂载；上线前做逐驱动兼容矩阵，本地存储为基线 |
| **文件传输方式** | **默认 `proxy`；允许客户端直连**（v0.4） | 后台切 `direct`；**S3 预签名默认关闭**；WebDAV 直连要下发 AList 凭据 → 专用账号、可随时改密、多用户公网实例建议仍用 `proxy` |
| **Linux 打包** | **首发 `.deb`**（v0.4） | 覆盖 Debian/Ubuntu 系；AppImage/rpm 后置 |
| **管理后台** | **自带 Web 界面 `/admin`**（v0.4） | sync-server 内置，静态资源 embed；用户/注册开关/存储后端/迁移/审计 |
| **许可证** | **`AGPL-3.0-only`**（v0.5 确认） | 仓库根目录 [LICENSE](../LICENSE) 已放 AGPL-3.0 原文；防闭源白嫖、符合自托管定位；不 fork Readest 故不涉及上游义务；详见 [许可证选择指南](license-guide.md) |
| **首发格式** | **EPUB / PDF / TXT / MOBI / AZW3 / FB2 / CBZ**（v0.7，m00571） | 见 §2.1；`.azw`、CBR 不做 |
| **平台基线** | **macOS 不在规划**；Web 只考虑**最新版 Chromium 系 + 最新版 Firefox**（v0.7，m00571） | Safari 不承诺；WebKit 只随 iOS/Tauri 出现；海信 A5（Android 9）仍是最低兼容基线，WebView 最低版本待实测 |
| **存储后端时机** | **WebDAV（AList）/ S3 放 M1**（v0.7，m00571） | 与 `local` 一起在 M1 交付，含切换迁移与 `direct` 直连；不再留到 M2 |
| **字体** | **不内置字体**；用户可上传字体并设为**界面字体**（v0.7，m00571） | 默认用系统字体；上传字体可同时用于正文排版；这样也不突破安装包体积目标 |
| **界面语言** | **M1 只出中文，文案走 i18n key**（v0.7，m00571） | `zh-CN` 为默认 locale，以后加英文零重构 |
| **注册 / 管理员 / 配额** | **注册默认开启**；首管理员用户名默认 `admin`、随机密码只在首次启动打印到服务端日志、首次登录强制改密；**每用户配额默认 10GB**，管理员可改（v0.7，m00571） | 见 §11.1 B1–B4；不再要求 `IREAD_ADMIN_PASSWORD` 必填 |

### 11.1 已确认的决策（v0.7，m00571）

| 编号 | 决定 |
|---|---|
| A1 | **FB2、CBZ 纳入首发**；连同 EPUB/PDF/TXT/MOBI/AZW3 共 7 种格式为 P0；`.azw`、CBR 不承诺 |
| A2 | **macOS 不在规划**；Web 只支持**最新版 Chromium 系浏览器与 Firefox**；Safari 不承诺（WebKit 只随 iOS/Tauri 出现）；海信 A5（Android 9 / 旧 WebView）仍为最低兼容基线 |
| A4 | **WebDAV / S3 放到 M1**（与 `local` 同期交付，含切换迁移与 `direct` 直连） |
| A5 | **不内置字体**；新增：**用户可上传字体并设为界面字体**（也可用于正文；默认系统字体） |
| A9 | **只做中文**，但所有文案从第一天走 **i18n key** |
| B | **注册默认开启**；首个管理员**默认用户名 `admin`**、**随机密码在首次启动时打印到日志**（首次登录强制改密）；**容量配额由管理员设置，默认 10GB** |

### 11.2 仍未拍板的事项（承 v0.6 盘点）

> 用户 m00571 只回答了上面 A1/A2/A4/A5/A9 与 B 组，其余仍按「建议」执行，拍板后再写进决策表。

#### A. 开工 / 架构相关（P0 技术验证结束前必须定）

| # | 状态 | 现状 | 建议 |
|---|---|---|---|
| A1 | ✅ 已定 | FB2、CBZ 纳入首发（见 §2.1、§11.1） | — |
| A2 | ✅ 已定（部分待测） | macOS 不在规划；Web 只保最新版 Chromium 系 + Firefox；**最低 WebView 版本、Linux 发行版范围仍待 P0 实测后写入 README** | P0 以"海信 A5（Android 9）能装、能开、能翻页"为硬门槛；最低 WebView 版本由实测定并写入 README |
| A3 | 待定（建议） | 桌面/移动 SQLite 已定；Web 用 wa-sqlite/OPFS；Safari 已不在范围，只剩 **Chromium / Firefox 两套** | P0 实测 Chromium 与 Firefox；OPFS 不可用时降级 IndexedDB 或声明 Web 离线受限 |
| A4 | ✅ 已定 | WebDAV/S3 放 M1（见 §11.1） | — |
| A5 | ✅ 已定 | 不内置字体；用户上传字体可设为界面字体（见 §11.1） | — |
| A6 | 待定 | E2EE | 写了"M2 之后评估"但没结论；隐私政策需要它定调 | 建议 v1 不做（TLS + 最小化 + 可导出/可删），隐私政策明确"部署者可见笔记正文"；要做就尽早（字段级加密、恢复密钥、放弃服务端搜索） |
| A7 | 待定 | 遥测 / 崩溃上报 | 技术栈写了 OpenTelemetry + Sentry，但没定是否真发、发到哪、默认开还是关 | 建议默认关闭、显式 opt-in；永不上传正文/令牌/书名；自托管实例默认不依赖第三方 SaaS |
| A8 | 待定 | 发布 / 签名 / 更新 | 未写：Windows 签名证书、Android 签名 keystore、更新渠道、是否自动更新 | M1 前定：先 GitHub Releases 手动安装；Windows 不签名会有 SmartScreen 提示，需接受；明确谁保管签名密钥；自动更新走 Tauri updater + 自托管更新源 |
| A9 | ✅ 已定 | 只做中文，文案走 i18n key（见 §11.1） | — |

#### B. M1 前要定的产品 / 安全默认值

| # | 状态 | 现状 | 建议 |
|---|---|---|---|
| B1 | ✅ 已定 | **注册默认开启**，管理员可在后台关闭（见 §11.1） | — |
| B2 | ✅ 已定 | **首个管理员用户名默认 `admin`，随机密码在首次启动时打印到服务端日志**；首次登录强制改密（见 §11.1）；不再要求 `IREAD_ADMIN_PASSWORD` 必填、不做引导页 | 日志只打印一次，且提示部署者登录后改密；不要把 `docker compose logs` 输出原样贴到公开渠道 |
| B3 | 待定 | 密码 / 令牌策略数值 | 只定了 Argon2id、access+refresh（轮换可撤销），没有数值 | 建议：密码 ≥10 位；access 15 分钟、refresh 30 天轮换；登录失败 5 次/15 分钟退避；设备上限可配；Argon2id 用库默认参数 |
| B4 | ✅ 已定 | **每用户容量配额默认 10GB**，由管理员在后台设置（见 §11.1）；实例总容量配额仍未定，可按部署者设置 | 初值：每用户 10GB（已定）；实例总上限建议 100GB 可配，与 1GB 单文件上限配套 |
| B5 | 待定（建议） | 笔记导出已统一为 **Markdown / JSON**，统计导出 CSV / JSON（§1.3、P0 表一致）；"图书文件与标注的备份/恢复"包格式未定 | 建议：笔记导出 Markdown + JSON；备份为"JSON 全量导出 + 原书文件"；HTML 不做（浏览器另存即可） |
| B6 | 待定 | 笔记正文格式 | 只写"纯文本/轻量 Markdown" | 建议 M1 纯文本 + 换行，不渲染 Markdown、不做富文本编辑器 |
| B7 | 待定 | 统计可选指标 | 年度报告、每日目标、设备分布、速度分位、读完率都标"可选/P1" | 建议 M1 做核心 8 指标 + 排行 + 日历；其余 M2 按余力 |
| B8 | 待定 | 词典/翻译、TTS：词典已从 P0 表移到 P1，TTS 是"可选 P1，先系统 TTS"；在线词典/翻译服务商未定 | 建议 M1 都不做；词典 P1 = StarDict 离线词典 + 选中查词；在线词典要选服务商（隐私/费用/可用性）单独立项；TTS 先系统 TTS，云 TTS 不做 |
| B9 | 待定 | 备份 / 恢复操作 | 写了"每日 `pg_dump` + blob 成对备份、恢复演练必须项"，没定是否由软件自动做 | 建议 compose 不自带定时备份；提供备份脚本 + 文档；RPO 24 小时（部署者自选） |
| B10 | 待定（建议定稿） | `direct` 的开启流程 | 写"是否在初始化向导里默认推荐 `proxy`（是），`direct` 需勾选风险确认（是）"，但仍列在待确认 | 建议定稿：默认 `proxy`，向导推荐 `proxy`；切 `direct` 必须勾选风险确认 |

#### C. 待技术验证（P0 spike 的结果决定方案）

- **C1** 海信 A5（Android 9 / 旧 WebView）上 Tauri 2 能否安装运行并达到翻页指标；不达标时的退路（提高最低版本？换壳？）。
- **C2** foliate-js 自维护 fork / pin commit 的更新节奏；中文竖排、ruby、固定版式、复杂 CSS 的测试书库。
- **C3** Linux WebKitGTK 4.1 兼容性；CEF 兜底的触发条件（哪个发行版 / 哪类问题）。
- **C4** AList 逐驱动矩阵：M1 即交付 `webdav` 后端（v0.7 提前），基线仍是 "AList + 本地存储"；阿里云盘/OneDrive 按实测标注支持程度（[同步后端 §3.4](sync-backends.md)）。
- **C5** PDF.js 在旧 Android WebView / 墨屏上的内存与 100MB+ PDF 加载；是否需要 legacy 构建。

#### D. 合规收尾（发布前）

README 项目许可声明、`THIRD_PARTY_NOTICES` 自动生成、`/admin` 与关于页的"对应源码"链接、商标声明（清单见 [许可证指南 §3.8](license-guide.md)）。**不内置字体**（v0.7，m00571），因此无需内置字体的 OFL 声明；用户上传字体时 UI 提示授权自查。

> D 之外，v0.7 已一并修正 4 处文档口径不一致：FB2/CBZ 在白名单与产品清单里的出入、词典/翻译列在 P0 却标"可选 P1"、导出格式两处不同（统一为笔记 Markdown/JSON + 统计 CSV/JSON）、P0 与 P1 对存储后端范围重复描述（后端已归 M1）。

---

## 12. 参考来源（核对日期 2026-12-28）

- foliate-js：<https://github.com/johnfactotum/foliate-js>（README：MIT；EPUB/MOBI/KF8/FB2/CBZ；PDF 实验性；API 不稳定；CSP 要求）
- Readest：<https://github.com/readest/readest>（Next.js 16 + Tauri 2 + foliate-js；AGPL-3.0；Linux 用 CEF + X11）
- Anx Reader：<https://github.com/Anxcye/anx-reader>（Flutter + foliate-js；MIT）
- Tauri 2：<https://v2.tauri.app/blog/tauri-20/>；Linux 前置依赖：<https://v2.tauri.app/start/prerequisites/>
- Compose Multiplatform iOS Stable：<https://blog.jetbrains.com/kotlin/2025/05/compose-multiplatform-1-8-0-released-compose-multiplatform-for-ios-is-stable-and-production-ready/>
- Flutter 桌面/Web：<https://docs.flutter.dev/platform-integration/desktop>、<https://docs.flutter.dev/platform-integration/web>
- Readium LCP 定价：<https://www.edrlab.org/readium-lcp/pricing/>；服务端：<https://github.com/edrlab/lcp-server>
- PDF.js 许可：<https://github.com/mozilla/pdf.js/blob/master/LICENSE>；MuPDF 许可：<https://github.com/ArtifexSoftware/mupdf/blob/master/COPYING>
- 微信读书墨水屏：<https://ink.qq.com/>；通用墨水屏 App：<https://play.google.com/store/apps/details?id=com.tencent.weread.eink>
- 微信读书 App Store：<https://apps.apple.com/cn/app/%E5%BE%AE%E4%BF%A1%E8%AF%BB%E4%B9%A6/id952059546>
- 微信读书 AI 问书：<http://news.cn/20240802/b9f50967b4354bf4b4fd898ebda26e55/c.html>；<https://cloud.tencent.com/developer/article/2433150>
- 文石 SDK：<https://github.com/onyx-intl/OnyxAndroidDemo>；BOOX 安装 APK：<https://support.boox.com/a7fc/35d5>
- APP 备案：<https://www.gov.cn/zhengce/zhengceku/202308/content_6897341.htm>
- 未成年人网络保护条例：<https://www.gov.cn/zhengce/content/202310/content_6911288.htm>
- 人工智能生成合成内容标识办法（2025-09-01 施行）：<https://www.gov.cn/zhengce/zhengceku/202503/content_7014286.htm>
- Apple Reader App / External Link：<https://developer.apple.com/support/reader-apps>
- 首批墨屏参数（公开资料/测评，2026-12-28 检索）：文石 Leaf5 7" Carta1300 300ppi Android 13 4+64GB —— <https://post.smzdm.com/p/a444m5qk>、<https://ithome.com/0/844/083.htm>；海信 A5 5.84" Android 9 4GB+32GB —— 公开参数，以真机为准（检索未找到稳定的官方页面，采购时核对）。
