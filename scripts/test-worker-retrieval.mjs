#!/usr/bin/env node
/**
 * Worker 检索层单测（用内存假 D1 / 假 Vectorize，不联网、不依赖 wrangler）。
 *
 * 覆盖的是这次改造真正会出事的地方：
 *   · 词法命中不再短路语义召回（G8 的核心 Bug）
 *   · price <= 0 的商品在任何路径都出不来（红线一）
 *   · 场景约束：有值不达标 → 淘汰；没值 → 保留但标未核实（G10）
 *   · 行 → 卡片的字段映射与徽章（G9）
 *   · 伪造货号在 by-ids 里被拒（G7）
 *
 * 运行：node --test scripts/test-worker-retrieval.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { retrieveProductsForMessage, applySceneConstraints, rowToProductContext } from '../worker/index.ts'
import { parseSceneConstraints } from '../worker/sceneConstraints.ts'

function row(overrides = {}) {
  return {
    id: 'sku-1',
    vector_id: 'vec-1',
    name: '测试商品',
    brand: '测试品牌',
    price: 199,
    price_display: 'CNY 199',
    url: 'https://example.com/p/1',
    description: '一句话描述',
    image: 'https://example.com/1.webp',
    ideal_for: '[]',
    avoid_for: '[]',
    department: 'furniture',
    product_type: 'chair',
    subcategory: '椅子',
    gender: null,
    size_options: '[]',
    attributes: '{}',
    image_status: 'r2_verified',
    temp_min_c: null,
    weather_protection: null,
    specs_json: null,
    specs_source: null,
    is_verified: 0,
    ...overrides,
  }
}

/**
 * 假 D1：按 SQL 里的特征分派到不同结果集。
 * 它故意**不过滤 price**，这样「内存闸门」也能被测到（防御纵深）。
 */
function createEnv({
  structured = [],
  lexical = [],
  table = [],
  vectorMatches = [{ id: 'vec-sofa', score: 0.82 }],
} = {}) {
  const calls = []

  const makeStatement = (results) => {
    const statement = {
      args: [],
      bind(...args) {
        statement.args = args
        return statement
      },
      async all() {
        if (results === 'BY_IDS') {
          const ids = new Set(statement.args)
          return { results: table.filter((item) => ids.has(item.id) || ids.has(item.vector_id)) }
        }
        return { results }
      },
      async first() {
        return results[0] ?? null
      },
      async run() {
        return { success: true }
      },
    }
    return statement
  }

  return {
    calls,
    DB: {
      prepare(sql) {
        calls.push(sql)
        if (sql.includes('department = ?')) return makeStatement(structured)
        if (sql.includes('LIKE')) return makeStatement(lexical)
        if (sql.includes('IN (')) return makeStatement('BY_IDS')
        return makeStatement([])
      },
      async batch() {
        return []
      },
    },
    VECTOR_INDEX: {
      async query() {
        return { matches: vectorMatches }
      },
      async upsert() {
        return { count: 0 }
      },
    },
    AI: {
      async run() {
        return { data: [new Array(1024).fill(0.01)] }
      },
    },
  }
}

test('词法命中不再短路语义召回（G8）', async () => {
  const env = createEnv({
    structured: [],
    lexical: [row({ id: 'chair-1', vector_id: 'vec-chair', name: '办公椅' })],
    table: [row({ id: 'chair-1', vector_id: 'vec-chair', name: '办公椅' }), row({ id: 'sofa-1', vector_id: 'vec-sofa', name: '三人沙发', product_type: 'sofa' })],
  })

  const products = await retrieveProductsForMessage(env, '想找个舒服的家具')
  const ids = products.map((product) => product.id)

  assert.ok(ids.includes('chair-1'), '词法结果必须保留')
  assert.ok(ids.includes('sofa-1'), '语义召回不能被词法命中截胡')

  // 三路检索必须是并行发出的：语义查询的 SQL 一定出现过
  assert.ok(env.calls.some((sql) => sql.includes('IN (')), '必须真的执行过向量结果回表')
})

test('0 元 / 未标价商品在任何路径都出不来（红线一）', async () => {
  const env = createEnv({
    structured: [],
    lexical: [row({ id: 'free-1', name: '零元商品', price: 0 }), row({ id: 'ok-1', name: '正常商品', price: 99 })],
    table: [row({ id: 'free-1', name: '零元商品', price: 0 }), row({ id: 'ok-1', name: '正常商品', price: 99 })],
  })

  const products = await retrieveProductsForMessage(env, '想找个家具')
  const ids = products.map((product) => product.id)

  assert.ok(!ids.includes('free-1'), '价格 <= 0 必须被拦掉')
  assert.ok(ids.includes('ok-1'))
})

test('场景约束：违反者淘汰，缺参数者保留并标未核实', () => {
  const constraints = parseSceneConstraints('十二月去五台山，零下10度，要防风外套')
  assert.equal(constraints.maxTempC, -10)
  assert.deepEqual(constraints.requiredWeather, ['windproof'])

  const make = (id, temp, weather) =>
    rowToProductContext(
      row({
        id,
        department: 'apparel',
        product_type: 'outerwear',
        temp_min_c: temp,
        weather_protection: weather,
        price: 899,
      }),
      0,
    )

  const kept = applySceneConstraints(
    [make('good', -20, 'windproof'), make('too-warm', 0, 'windproof'), make('unknown', null, null)],
    constraints,
  )

  const ids = kept.map((product) => product.id)
  assert.deepEqual(ids.sort(), ['good', 'unknown'], '温度不达标的必须被淘汰')
  assert.equal(kept.find((item) => item.id === 'good').constraint_status, 'verified')
  assert.equal(kept.find((item) => item.id === 'unknown').constraint_status, 'unknown')
})

test('行 → 卡片：三态图片状态与参数徽章', () => {
  const product = rowToProductContext(
    row({
      image_status: 'r2_verified',
      temp_min_c: -15,
      weather_protection: 'windproof,waterproof',
      specs_json: '{"fill_power_fp":800,"fill_type":"goose_down"}',
      is_verified: 1,
      department: 'apparel',
      product_type: 'outerwear',
    }),
    0,
  )

  assert.equal(product.image_status, 'r2_verified')
  assert.equal(product.is_verified, true)
  assert.equal(product.spec_badges.length, 3)
  assert.equal(product.spec_badges[0].value, '抗寒 -15°C')
})

test('老数据无 image_status：无图判 missing，有图判 unknown', () => {
  const missing = rowToProductContext(row({ image_status: null, image: '' }), 0)
  const unknown = rowToProductContext(row({ image_status: null, image: 'https://x/y.jpg' }), 0)

  assert.equal(missing.image_status, 'missing')
  assert.equal(unknown.image_status, 'unknown')
})

test('by-ids：伪造货号被拒绝，真实货号回填完整字段', async () => {
  const env = createEnv({
    table: [row({ id: 'real-1', name: '真实商品', price: 299, specs_json: '{"screen_size_inch":27}', is_verified: 1, department: 'digital' })],
  })

  const response = await worker.fetch(
    new Request('https://worker.test/api/products/by-ids', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['real-1', 'made-up-999'] }),
    }),
    env,
  )

  assert.equal(response.status, 200)
  const payload = await response.json()

  assert.equal(payload.products.length, 1)
  assert.equal(payload.products[0].sku_id, 'real-1')
  assert.equal(payload.products[0].price, 299)
  assert.deepEqual(payload.rejected_ids, ['made-up-999'], '编造的货号必须出现在 rejected_ids 里')
})

test('candidates：返回 valid_ids 且不含 0 元商品', async () => {
  const env = createEnv({
    structured: [row({ id: 'p-1', name: '三人沙发', price: 1299, product_type: 'sofa' })],
    lexical: [],
    table: [row({ id: 'p-1', name: '三人沙发', price: 1299, product_type: 'sofa' })],
  })

  const response = await worker.fetch(
    new Request('https://worker.test/api/candidates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '推荐一款沙发' }),
    }),
    env,
  )

  const payload = await response.json()
  assert.equal(response.status, 200)
  assert.ok(Array.isArray(payload.valid_ids))
  assert.ok(payload.candidates.every((candidate) => candidate.price > 0))
  assert.ok(payload.valid_ids.includes('p-1'))
})

test('有硬条件约束时，verified 即使原始 RRF 分更低也必须排在 unknown 前面', async () => {
  // unknown-hot 同时命中三路检索且有 r2_verified + is_verified，原始 RRF 分远高于 verified-cold
  const unknownHot = row({
    id: 'unknown-hot',
    vector_id: 'vec-unknown-hot',
    name: '防风外套 经典款',
    brand: 'BrandA',
    department: 'apparel',
    product_type: 'outerwear',
    price: 799,
    temp_min_c: null,
    weather_protection: null,
    image_status: 'r2_verified',
    is_verified: 1,
  })
  const verifiedLow = row({
    id: 'verified-low',
    vector_id: 'vec-verified-low',
    name: '极寒羽绒服 基础版',
    brand: 'BrandB',
    department: 'apparel',
    product_type: 'outerwear',
    price: 999,
    temp_min_c: -20,
    weather_protection: 'windproof',
    image_status: 'missing',
    is_verified: 0,
  })
  const verifiedHigh = row({
    id: 'verified-high',
    vector_id: 'vec-verified-high',
    name: '五台山防风抗寒外套 专业版',
    brand: 'BrandC',
    department: 'apparel',
    product_type: 'outerwear',
    price: 1299,
    temp_min_c: -25,
    weather_protection: 'windproof,waterproof',
    image_status: 'r2_verified',
    is_verified: 1,
  })

  const env = createEnv({
    structured: [unknownHot, verifiedHigh],
    lexical: [unknownHot, verifiedLow],
    table: [unknownHot, verifiedLow, verifiedHigh],
    vectorMatches: [
      { id: 'vec-unknown-hot', score: 0.95 },
      { id: 'vec-verified-high', score: 0.72 },
    ],
  })

  const products = await retrieveProductsForMessage(env, '十二月去五台山，零下10度，要防风外套')
  const ids = products.map((product) => product.id)

  assert.deepEqual(ids, ['verified-high', 'verified-low', 'unknown-hot'])
  assert.equal(products[0].constraint_status, 'verified')
  assert.equal(products[1].constraint_status, 'verified')
  assert.equal(products[2].constraint_status, 'unknown')
  // 确认测试真正验证了分层排序：verified-low 的原始 rank_score 确实低于 unknown-hot
  assert.ok(
    products[1].rank_score < products[2].rank_score,
    `expected verified-low rank_score (${products[1].rank_score}) < unknown-hot (${products[2].rank_score})`,
  )
})

test('candidates：excluded_sku_ids 过滤已展示 SKU 且不影响其他候选与非数组容错', async () => {
  const sofa1 = row({ id: 'sofa-1', vector_id: 'vec-sofa-1', name: '三人布艺沙发', brand: 'BrandA', price: 1299, product_type: 'sofa' })
  const sofa2 = row({ id: 'sofa-2', vector_id: 'vec-sofa-2', name: '真皮直排沙发', brand: 'BrandB', price: 2499, product_type: 'sofa' })
  const sofa3 = row({ id: 'sofa-3', vector_id: 'vec-sofa-3', name: '小户型双人沙发', brand: 'BrandC', price: 999, product_type: 'sofa' })

  const env = createEnv({
    structured: [sofa1, sofa2, sofa3],
    lexical: [sofa1, sofa2],
    table: [sofa1, sofa2, sofa3],
    vectorMatches: [
      { id: 'vec-sofa-1', score: 0.9 },
      { id: 'vec-sofa-2', score: 0.85 },
    ],
  })

  // 1. 传入数组排除 sofa-1
  const filteredRes = await worker.fetch(
    new Request('https://worker.test/api/candidates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '推荐一款沙发', excluded_sku_ids: ['sofa-1', '  sofa-1  '] }),
    }),
    env,
  )
  assert.equal(filteredRes.status, 200)
  const filteredPayload = await filteredRes.json()
  assert.ok(!filteredPayload.valid_ids.includes('sofa-1'), '已展示的 sofa-1 必须被排除')
  assert.ok(filteredPayload.valid_ids.includes('sofa-2'), '未排除的 sofa-2 应正常返回')
  assert.ok(filteredPayload.valid_ids.includes('sofa-3'), '未排除的 sofa-3 应正常返回')

  // 2. 非数组参数应安全忽略
  const fallbackRes = await worker.fetch(
    new Request('https://worker.test/api/candidates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '推荐一款沙发', excluded_sku_ids: 'sofa-1' }),
    }),
    env,
  )
  assert.equal(fallbackRes.status, 200)
  const fallbackPayload = await fallbackRes.json()
  assert.ok(fallbackPayload.valid_ids.includes('sofa-1'), '非数组 excluded_sku_ids 应安全忽略')
})
