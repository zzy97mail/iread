# iRead 项目约定

## 测试浏览器

- 日常回归以 Chromium/Chrome 为主，直接使用默认的 Chromium 测试配置。
- 除非用户明确要求，不再运行或排查 Firefox 测试；不要为 Firefox 兼容性单独投入时间。
- 不要默认同时跑 Chromium 和 Firefox；需要全量回归时先跑 Chromium，通过即可汇报。
