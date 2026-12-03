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

test('服饰：MUJI 蓬松度达750 / 750高蓬松度 + 不易沾水 + 羽绒填充 + 表面料成分', () => {
  const r1 = extractFor(
    product({
      name: '女式 不易沾水 羽绒夹克',
      materials: '表面料:聚酯纤维100%,填充物:主体:鸭绒绒子 含量 90%',
      craftsmanship: '使用蓬松度达750的羽绒制成，表面施加不易沾水工艺，小雨也可轻松应对。',
    }),
    { department: 'apparel' },
  )
  assert.equal(r1.specs.fill_power_fp, 750)
  assert.equal(r1.specs.fill_type, 'duck_down')
  assert.equal(r1.specs.fabric, '聚酯纤维100%')
  assert.match(r1.weather_protection ?? '', /water_repellent/)
  assert.match(r1.specs.season ?? '', /winter/)
  assert.equal(r1.is_verified, 1)

  const r2 = extractFor(
    product({
      name: '女式 轻量羽绒便携式 背心',
      materials: '汉麻100%',
      craftsmanship: '使用750高蓬松度的羽绒。',
    }),
    { department: 'apparel' },
  )
  assert.equal(r2.specs.fill_power_fp, 750)
  assert.equal(r2.specs.fill_type, 'down')
  assert.equal(r2.specs.fabric, '汉麻100%')
  assert.equal(r2.is_verified, 1)
})

test('服饰：科技面料 + 季节多标签 + 排除护肤品成分误抽', () => {
  const r1 = extractFor(
    product({
      name: 'AIRism棉混纺T恤/短袖',
      craftsmanship: '接触瞬间凉感，轻薄透气，四季皆宜。',
    }),
    { department: 'apparel' },
  )
  assert.equal(r1.specs.fabric, 'AIRism')
  assert.match(r1.specs.season ?? '', /spring/)
  assert.match(r1.specs.season ?? '', /summer/)
  assert.match(r1.specs.season ?? '', /autumn/)
  assert.match(r1.specs.season ?? '', /winter/)
  assert.equal(r1.is_verified, 1)

  const skincare = extractFor(
    product({
      name: '米糠发酵精华水',
      materials: '成分：水、酵母菌/米糠发酵产物、丁二醇、甘油',
    }),
    { department: 'apparel' },
  )
  assert.equal(skincare.specs.fabric, undefined, '护肤品成分不得误抽为服饰面料')
})

test('家具：mm 换算 cm + 二维平面尺寸 + 床宽床长 + 主材质 + 组装', () => {
  const mmDims = extractFor(
    product({
      name: '圆脚餐桌',
      signature_specs: ['尺寸: 1500×800×750mm'],
      materials: '白橡木实木',
      craftsmanship: '免安装，开箱即用',
    }),
    { department: 'furniture' },
  )
  assert.deepEqual(mmDims.specs.dimensions_cm, { w: 150, d: 80, h: 75 })
  assert.equal(mmDims.specs.primary_material, '白橡木')
  assert.equal(mmDims.specs.assembly_required, false)

  const bed = extractFor(
    product({
      name: 'HEMNES 汉尼斯',
      signature_specs: ['床宽: 160 厘米', '床长: 200 厘米'],
      materials: 'solid wood',
      craftsmanship: 'Features simple, tool-free assembly with Japanese joinery',
    }),
    { department: 'furniture' },
  )
  assert.deepEqual(bed.specs.dimensions_cm, { w: 160, d: 200 })
  assert.equal(bed.specs.primary_material, '实木')
  assert.equal(bed.specs.capacity_or_size, '160×200cm床')
  assert.equal(bed.specs.assembly_required, true)

  const frame = extractFor(
    product({
      name: 'BILD 拜尔德',
      signature_specs: ['宽度: 30 厘米', '高度: 40 厘米'],
    }),
    { department: 'furniture' },
  )
  assert.deepEqual(frame.specs.dimensions_cm, { w: 30, d: 40 })
})

test('家电：BTU 换算匹数 + Cu.Ft. 换算升 + 跳过 SKU 编号防误抽', () => {
  const ac = extractFor(
    product({
      name: '10,000 BTU Window Air Conditioner with remote',
      signature_specs: ['商品编号: bora-kfr-50l-eba1'],
    }),
    { department: 'appliance' },
  )
  assert.equal(ac.specs.cooling_capacity_hp, 1.1)
  assert.equal(ac.specs.capacity_l_or_kg, undefined, '商品编号中的 -50l 不得误抽为容量')

  const fridge = extractFor(
    product({
      name: 'GE Profile 23.1 Cu. Ft. Side-by-Side Refrigerator',
      signature_specs: ['商品编号: PDW9200LBB'],
    }),
    { department: 'appliance' },
  )
  assert.equal(fridge.specs.capacity_l_or_kg, 654)
})

test('家居：316L 不锈钢不误抽为容量 + 升转毫升 + 洗护否定词拦截', () => {
  const bottle = extractFor(
    product({
      name: '316L不锈钢保温杯 1.2L',
      craftsmanship: '不可机洗，请勿放入洗碗机，可手洗。',
    }),
    { department: 'home_goods' },
  )
  assert.equal(bottle.specs.material, '316L不锈钢')
  assert.equal(bottle.specs.capacity_ml, 1200)
  assert.equal(bottle.specs.washable_or_care, 'hand_wash', '不可机洗/请勿放入洗碗机必须拦截')
})

test('数码：TB 存储换算 + 跨段分辨率刷新率 + 续航区间 + ANC 防误匹配 Appliance', () => {
  const ssd = extractFor(
    product({
      name: 'Samsung 870 EVO 1TB SATA 2.5英寸 SSD 固态硬盘',
      materials: 'personal-care/home-appliances',
    }),
    { department: 'digital' },
  )
  assert.equal(ssd.specs.storage_gb, 1024)
  assert.equal(ssd.specs.screen_size_inch, undefined, '2.5英寸 SSD 不得误抽为屏幕尺寸')
  assert.equal(ssd.specs.anc, undefined, 'home-appliances 中的 anc 子串不得误抽为降噪')

  const monitor = extractFor(
    product({
      name: 'Samsung Odyssey QHD 电竞显示器',
      craftsmanship: '支持 240Hz 高刷新率',
    }),
    { department: 'digital' },
  )
  assert.equal(monitor.specs.resolution_or_refresh, 'QHD 240Hz')

  const speaker = extractFor(
    product({
      name: '便携式无线音箱',
      craftsmanship: '续航时间2-10小时，Active Noise Cancellation',
    }),
    { department: 'digital' },
  )
  assert.equal(speaker.specs.battery_hours, 10)
  assert.equal(speaker.specs.anc, true)
})
