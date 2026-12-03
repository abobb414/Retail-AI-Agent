# Product Import Scripts

## Import `realProducts.json`

```bash
WORKER_URL=https://your-worker.your-subdomain.workers.dev \
INGEST_TOKEN=<same value as the Worker secret INGEST_TOKEN> \
node scripts/import-real-products.mjs
```

The Worker rejects ingest requests without a matching `x-ingest-token` header
(and refuses all ingest when `INGEST_TOKEN` is not set on the Worker). Set it
once with `wrangler secret put INGEST_TOKEN --config worker/wrangler.jsonc`.

The script reads `frontend/server/data/realProducts.json`, merges structured
facets from `frontend/server/data/productFacets.json` by product ID, splits the
products into batches, and POSTs each batch to the Worker.

Optional environment variables:

- `PRODUCTS_FILE`: product JSON path. Default: `frontend/server/data/realProducts.json`
- `FACETS_FILE`: normalized facet JSON path. Default: `frontend/server/data/productFacets.json`
- `REQUIRE_FACETS`: fail when a product has no facet record. Default: `true`
- `BATCH_SIZE`: products per POST request. Default: `8`
- `CONCURRENCY`: parallel POST workers. Default: `1`
- `RETRY_ATTEMPTS`: attempts per failed batch. Default: `3`
- `RETRY_DELAY_MS`: base retry delay in milliseconds. Default: `1500`
- `START_INDEX`: source product index to resume from. Default: `0`
- `LIMIT`: import only this many products. Useful for smoke tests.

Smoke test with one product:

```bash
WORKER_URL=https://your-worker.your-subdomain.workers.dev \
INGEST_TOKEN=<same value as the Worker secret INGEST_TOKEN> \
LIMIT=1 \
node scripts/import-real-products.mjs
```

Catalog intent regression test:

```bash
node --experimental-strip-types scripts/test-catalog-intent.mjs
```

## Regression tests

All of these are offline (no API keys, no dev server needed):

```bash
# SSRF 守卫：内网 / 回环 / 云元数据 / IPv4 映射的 IPv6，含区间外侧的边界（防误伤正常站点）
node --experimental-strip-types scripts/test-net-guard.mjs

# 图片 URL 的型号词元抽取：防「型号冲突误判」把好图全丢掉
node --experimental-strip-types scripts/test-image-model-tokens.mjs

# 品牌标兜底的域名候选：防第三方站 favicon（smzdm / 京东 / 知乎）冒充品牌官方标
node --experimental-strip-types scripts/test-brand-logo.mjs

# 原生联网：server_tool_calls 解析、零来源判定、手册页换商品页
node --experimental-strip-types scripts/test-native-search.mjs

# 定品线路：组装、原生联网启用条件、熔断期质检跟随
node --experimental-strip-types scripts/test-llm-lines.mjs
```

> `test-brand-logo.mjs` 与 `test-llm-lines.mjs` 会注册一个 `data:` URL 的 resolve 钩子，
> 用来给源码里**无扩展名**的相对导入补 `.ts` 后缀 —— 裸 Node 的 ESM 解析器不认这种写法
> （`ERR_MODULE_NOT_FOUND`），而 Nuxt/Vite 认。所以它们不能像另一个测试那样直接照抄导入方式。

## Visual & end-to-end probes

These hit a running dev server (default `http://127.0.0.1:3100`):

```bash
# 冷门/长尾产品端到端：定品 + 选图 + 官网按钮 + 耗时
node scripts/test-cold-products.mjs 3100
node scripts/test-cold-products.mjs 3100 --only=手冲壶

# 视觉能力探测（OpenAI 兼容端点上的模型到底能不能看图）
node scripts/probe-vision.mjs <baseUrl> <apiKey> <model>
node scripts/probe-vision-sweep.mjs <baseUrl> <apiKey> <model1> <model2> ...
```

## System test

对**运行中**的实例做全链路场景验证：静态服务、SSE 协议合法性、追问流程、
定品流程与卡片字段、多轮上下文、空输入处理。

```bash
# 完整套件（含真实大模型定品，约 1~2 分钟）
node scripts/system-test.mjs http://127.0.0.1:3100

# 快速冒烟（不调大模型：S1 静态 / S2 协议 / S6 空输入）
node scripts/system-test.mjs http://127.0.0.1:3100 --smoke

# 兜底模式：对故障注入实例断言 engine=catalog
# ⚠️ 现在只有一条大模型线路（DeepSeek 官方），把它指到不可达地址即可：
#   DEEPSEEK_BASE_URL=http://127.0.0.1:9/v1 HOST=127.0.0.1 PORT=3101 nuxt dev
node scripts/system-test.mjs http://127.0.0.1:3101 --fallback
```

退出码 0 = 全部通过；失败项会逐条列出。S4/S7 之外的场景不依赖具体模型，
换模型、换供应商后可直接复跑。

> 顺带一提：可用性现在是两层「大模型（DeepSeek 官方）→ Worker 商品库（换数据源）」。
> 两层都不可用才返回 503，错误文案里会把两条路各自的原因都列出来。

---

# 商品库数据流水线（图片 R2 化 + 分品类参数）

五个脚本按顺序跑，前一个的产物是后一个的输入。全部支持 `--dry-run`，默认不碰线上。

```bash
# 0) 迁移语法闸门（node:sqlite，零依赖）——改过 worker/migrations 就跑一次
node scripts/validate-migrations.mjs

# 1) 图片体检 / 官页补图 / WebP 压缩 / 上传 R2  →  productMediaAudit.json
node scripts/audit-and-migrate-images.mjs --audit-only --limit=50   # 先看真实可用率
node scripts/audit-and-migrate-images.mjs --concurrency=8           # 全量（无 R2 凭证则只体检）

# 2) 分品类参数正则抽取 + 值域拦截          →  productSpecsEnriched.json
node scripts/extract-product-specs.mjs --dry-run
node scripts/extract-product-specs.mjs
node scripts/extract-product-specs.mjs --with-llm --llm-limit=40    # 可选：官页补抽（需 DEEPSEEK_API_KEY）

# 3) 两份产物合并成 SQL（一条 UPDATE/商品）  →  scripts/output/sync-media-and-specs-*.sql
node scripts/sync-media-and-specs-to-d1.mjs --dry-run
node scripts/sync-media-and-specs-to-d1.mjs --execute               # 需要 wrangler 登录态
```

关键约束：

- **只写已有行**：同步脚本只发 `UPDATE ... WHERE id = ?`，不会插入新商品；也**永远不会写 price**（生成前有自检，发现 price 赋值直接中止）。
- **越界即丢弃**：参数的唯一写入口是 `worker/specSchemas.ts` 的 `validateSpecValue`，越界/枚举外一律 `null`，不做「修正」。
- **无 R2 凭证不报错**：体检通过但未上传的图记 `r2_pending`，`image` 保持原地址；同步脚本遇到 `r2_pending` 什么都不写。
- **`--resume`**：检查点落在 `scripts/.cache/media-audit.state.json`（原子写），中断后从断点续跑。

## 测试

```bash
node --test scripts/test-spec-extraction.mjs   # 参数抽取 13 例
node --test scripts/test-spec-badges.mjs       # 徽章/降级 8 例
node --test scripts/test-worker-retrieval.mjs  # 检索层 7 例（假 D1 / 假 Vectorize）
node --test scripts/test-chat-contract.mjs     # 对话契约 15 例（零信任/验钞机/三态）
node --test scripts/test-request-profile.mjs   # 画像 × 约束 5 例（温度≠尺码、三态判定）
node --test scripts/test-scene-context.mjs     # 实时背景 10 例（何时联网、解析容错）

node scripts/eval-golden.mjs --dry-run         # 校验 30 题题库结构
node scripts/eval-golden.mjs --url=http://127.0.0.1:3000   # 跑真实评测（L1）
node scripts/eval-golden.mjs --judge --url=...             # 追加 L2 二元裁判
```

## Local-First 边界（改动前先读）

商品事实只能来自本地库（D1 + Vectorize + R2）。联网只有两个合法用途：

1. **补实时背景** —— `frontend/server/utils/sceneContext.ts`。只在「地点 + 时间/天气意图」同时成立时才发请求，只取气温/风力，回来交给本地库筛。
2. **本地无货时的一句站外方向** —— 纯文案，不产出卡片。

**不要**再让模型联网定品、联网找图、或把外部商品当成本店商品展示。商品库不可用时如实告知，不降级到「自由定品」。
