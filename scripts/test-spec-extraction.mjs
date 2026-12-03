#!/usr/bin/env node
/**
 * 分品类参数抽取单测。
 *
 * 重点不是「能抽到」，而是「抽不到的绝不硬编」：
 * 越界值必须丢弃、包装尺寸必须排除、营销文案抽到的值不得标为已核实。
 *
 * 运行：node --test scripts/test-spec-extraction.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { extractFor } from './extract-product-specs.mjs'
import { buildSpecBadges, validateSpecValue } from '../worker/specSchemas.ts'

function product(overrides) {
  return {
    id: 'test-1',
    name: '测试商品',
    brand: '测试品牌',
    signature_specs: [],
    materials: '',
    craftsmanship: '',
    feature: '',
    benefit: '',
    pairing_note: '',
    keywords: [],
    ...overrides,
  }
}

test('户外服饰：零下温度 + 防风防水 + 面料出处', () => {
  const record = extractFor(
    product({
      name: '男士三合一冲锋衣',
      signature_specs: ['适用温度: -20~-5℃', '面料: 三层压胶'],
      craftsmanship: '防风防水结构',
    }),
    { department: 'apparel' },
  )

  assert.equal(record.temp_min_c, -20)
  assert.match(record.weather_protection, /windproof/)
  assert.match(record.weather_protection, /waterproof/)
  assert.equal(record.specs.fabric, '三层压胶')
  assert.equal(record.is_verified, 1)
  assert.ok(record.evidence.temp_min_c, '温度必须带原文证据')
})

test('中文数字温度：零下十五度', () => {
  const record = extractFor(
    product({ name: '极寒羽绒服', signature_specs: ['可抵御零下十五度严寒'] }),
    { department: 'apparel' },
  )

  assert.equal(record.temp_min_c, -15)
})

test('蓬松度越界必须丢弃，不做修正', () => {
  const record = extractFor(
    product({ name: '羽绒服', signature_specs: ['蓬松度: 1200FP'] }),
    { department: 'apparel' },
  )

  assert.equal(record.specs.fill_power_fp, undefined)
  assert.equal(record.dropped.length, 1)
  assert.equal(record.dropped[0].reason, 'out_of_range')
})

test('IKEA 分行尺寸：跨 segment 聚合成宽×深×高', () => {
  const record = extractFor(
    product({
      signature_specs: ['SKU: S69397499', '宽度: 60.0 厘米', '深度: 61.6 厘米', '高度: 88.0 厘米'],
    }),
    { department: 'furniture' },
  )

  assert.deepEqual(record.specs.dimensions_cm, { w: 60, d: 61.6, h: 88 })
})

test('包装尺寸不得当成商品尺寸', () => {
  const record = extractFor(
    product({ signature_specs: ['包装尺寸: 100×80×60cm'] }),
    { department: 'furniture' },
  )

  assert.equal(record.specs.dimensions_cm, undefined)
})

test('薄件高度放行（地毯 2cm），宽度过小仍拒绝', () => {
  assert.equal(validateSpecValue('furniture', 'dimensions_cm', { w: 200, d: 140, h: 2 }).ok, true)
  assert.equal(validateSpecValue('furniture', 'dimensions_cm', { w: 2, d: 140, h: 60 }).ok, false)
})

test('噪音越界丢弃', () => {
  const record = extractFor(
    product({ name: '空调', signature_specs: ['噪音: 120dB'] }),
    { department: 'appliance' },
  )

  assert.equal(record.specs.noise_db, undefined)
  assert.equal(record.dropped[0]?.reason, 'out_of_range')
})

test('数码存储取最大值（8GB 内存 + 256GB 存储）', () => {
  const record = extractFor(
    product({ name: '手机', signature_specs: ['内存: 8GB', '存储: 256GB'] }),
    { department: 'digital' },
  )

  assert.equal(record.specs.storage_gb, 256)
})

test('营销文案里的参数保留但不标核实', () => {
  const record = extractFor(
    product({ name: '休闲长袖', feature: '透气速干面料' }),
    { department: 'apparel' },
  )

  assert.match(record.weather_protection ?? '', /breathable/)
  assert.equal(record.is_verified, 0, '仅来自 feature 的参数不得标为已核实')
})

test('能效等级归一化并出中文徽章', () => {
  const record = extractFor(
    product({ name: '冰箱', signature_specs: ['能效等级: 一级能效'] }),
    { department: 'appliance' },
  )

  assert.equal(record.specs.energy_grade, '1')

  const badges = buildSpecBadges('appliance', { specs: record.specs, isVerified: true })
  assert.equal(badges[0]?.value, '一级能效')
})

test('空调匹数与变频', () => {
  const record = extractFor(
    product({ name: '壁挂空调', signature_specs: ['匹数: 1.5匹', '变频'] }),
    { department: 'appliance' },
  )

  assert.equal(record.specs.cooling_capacity_hp, 1.5)
  assert.equal(record.specs.inverter, true)
})

test('徽章最多 3 个且抗寒排第一', () => {
  const badges = buildSpecBadges('apparel', {
    tempMinC: -15,
    weatherProtection: 'windproof,waterproof',
    specs: { fill_power_fp: 800, fill_type: 'goose_down', fit: 'regular' },
    isVerified: true,
  })

  assert.equal(badges.length, 3)
  assert.equal(badges[0].value, '抗寒 -15°C')
  assert.equal(badges[1].value, '防风防水')
  assert.equal(badges[2].value, '800FP')
})

test('未核实商品不出徽章', () => {
  const badges = buildSpecBadges('digital', {
    specs: { screen_size_inch: 27, resolution_or_refresh: '4K 144Hz' },
    isVerified: false,
  })

  assert.equal(badges.length, 0)
})
