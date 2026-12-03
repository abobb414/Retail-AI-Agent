#!/usr/bin/env node
/**
 * 把本轮新入库的商品同步回本地 4 份派生的 JSON，保持 D1 与本地快照一致。
 * 幂等：按 id 覆盖，不会重复追加。
 *
 * 用法：node scripts/sync-bottles-to-local-json.mjs
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA = join(ROOT, 'frontend/server/data')
const SRC = join(ROOT, 'scripts/output/bottle-ingested.json')

const { items } = JSON.parse(readFileSync(SRC, 'utf8'))
const now = new Date().toISOString()

const read = (f) => JSON.parse(readFileSync(join(DATA, f), 'utf8'))
const write = (f, o) => writeFileSync(join(DATA, f), JSON.stringify(o, null, 1))
const upsert = (list, item) => {
  const i = list.findIndex((x) => x.id === item.id)
  if (i >= 0) list[i] = { ...list[i], ...item }
  else list.push(item)
}

// ── 1. realProductsEnriched ──
{
  const j = read('realProductsEnriched.json')
  for (const it of items) {
    upsert(j.products, {
      id: it.id,
      name: it.name,
      brand: it.brand,
      category: '家居用品',
      price_range: it.price_display,
      budget_tier: it.price < 200 ? '低预算' : it.price < 600 ? '中预算' : '高预算',
      materials: it.specs?.material || '',
      craftsmanship: `${it.specs?.capacity_ml ?? ''}ml 真空保温`,
      signature_specs: [
        it.specs?._model ? `型号: ${it.specs._model}` : null,
        it.specs?.capacity_ml ? `容量: ${it.specs.capacity_ml}ml` : null,
        it.specs?.material ? `材质: ${it.specs.material}` : null,
      ].filter(Boolean),
      image: it.image,
      url: it.url,
      description: it.description,
      source_category: '保温杯',
    })
  }
  write('realProductsEnriched.json', j)
  console.log(`realProductsEnriched: ${j.products.length} 件`)
}

// ── 2. productSpecsEnriched ──
{
  const j = read('productSpecsEnriched.json')
  for (const it of items) {
    const { _price_fx, _model, ...specs } = it.specs || {}
    upsert(j.products, {
      id: it.id,
      department: it.department,
      temp_min_c: null,
      weather_protection: null,
      specs,
      specs_source: 'official_page',
      is_verified: 1,
      evidence: Object.fromEntries(Object.entries(specs).map(([k, v]) => [k, String(v)])),
    })
  }
  j.generated_at = now
  j.summary = j.summary || {}
  j.summary.total = j.products.length
  j.summary.verified = j.products.filter((p) => p.is_verified === 1).length
  write('productSpecsEnriched.json', j)
  console.log(`productSpecsEnriched: ${j.products.length} 件`)
}

// ── 3. productMediaAudit ──
{
  const j = read('productMediaAudit.json')
  for (const it of items) {
    upsert(j.items, {
      id: it.id,
      image: it.image,
      original_image: it.image,
      image_status: 'r2_verified',
      source: 'official_page',
      bytes: null,
    })
  }
  j.generated_at = now
  j.summary = j.summary || {}
  j.summary.total = j.items.length
  j.summary.r2_verified = j.items.filter((i) => i.image_status === 'r2_verified').length
  j.summary.source_verified = j.items.filter((i) => i.image_status === 'source_verified').length
  j.summary.missing = j.items.filter((i) => i.image_status === 'missing').length
  write('productMediaAudit.json', j)
  console.log(`productMediaAudit: ${j.items.length} 件，r2_verified ${j.summary.r2_verified}`)
}

// ── 4. productFacets ──
{
  const j = read('productFacets.json')
  for (const it of items) {
    upsert(j.products, {
      id: it.id,
      brand: it.brand,
      department: it.department,
      product_type: it.product_type,
      subcategory: it.subcategory,
      gender: 'unisex',
      size_options: [],
      attributes: { capacity_ml: it.specs?.capacity_ml, material: it.specs?.material },
      price_cny: it.price,
      price_display: it.price_display,
      source_category: '保温杯',
      source_subcategory: it.subcategory,
    })
  }
  j.generated_at = now
  const dept = {}
  const ptype = {}
  for (const p of j.products) {
    dept[p.department] = (dept[p.department] || 0) + 1
    ptype[p.product_type] = (ptype[p.product_type] || 0) + 1
  }
  j.summary = { ...(j.summary || {}), total: j.products.length, department_counts: dept, product_type_counts: ptype }
  write('productFacets.json', j)
  console.log(`productFacets: ${j.products.length} 件`)
}

console.log(`\n完成，新增/更新 ${items.length} 件`)
