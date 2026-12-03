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
function createEnv({ structured = [], lexical = [], table = [] } = {}) {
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
        return { matches: [{ id: 'vec-sofa', score: 0.82 }] }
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
