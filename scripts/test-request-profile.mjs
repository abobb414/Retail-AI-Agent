/**
 * 请求画像 × 场景约束 的交叉回归。
 *
 * 起因是一个线上才暴露的 bug：`爬五台山 零下10度 防风外套` 返回 0 个候选。
 * 约束解析没问题（-10℃、防风都对），坏在 profile 把「零下10度」的 10
 * 当成了尺码 —— 后续按 size 过滤，库里没有「10 码外套」，候选全灭。
 * 表现就是「冬天问外套，永远说没货」，而单查「外套」一切正常。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { detectRequestProfile } from '../worker/catalogTaxonomy.ts'
import { parseSceneConstraints, checkSceneConstraints } from '../worker/sceneConstraints.ts'

test('温度数字不被解析成尺码', () => {
  for (const message of [
    '零下10度 外套',
    '零下10度 防风外套',
    '爬五台山 零下10度 防风外套',
    '耐零下20℃的外套',
    '零下 15 度穿什么',
  ]) {
    assert.equal(detectRequestProfile(message).size, null, `应无尺码：${message}`)
  }
})

test('真实尺码仍能解析', () => {
  assert.equal(detectRequestProfile('M码的T恤').size, 'M')
  assert.equal(detectRequestProfile('尺码 165 的裤子').size, '165')
  assert.equal(detectRequestProfile('买双 XL 的卫衣').size, 'XL')
})

test('预算不被温度/尺码干扰', () => {
  assert.equal(detectRequestProfile('1000元以内的鞋').budget, 1000)
  assert.equal(detectRequestProfile('零下10度 外套').budget, null)
})

test('冬季场景：约束解析正确且不误判违反', () => {
  const constraints = parseSceneConstraints('爬五台山 零下10度 防风外套')
  assert.equal(constraints.maxTempC, -10)
  assert.deepEqual(constraints.requiredWeather, ['windproof'])

  // 参数缺失必须是 unknown（保留降权），不是 violated（淘汰）。
  // 库里 temp_min_c 覆盖率为 0，一旦判成 violated，所有冬季查询都会空手而归。
  const check = checkSceneConstraints(
    { name: '防风外套', description: '', department: 'apparel', temp_min_c: null, weather_protection: null, specs: {} },
    constraints,
  )
  assert.equal(check.verdict, 'unknown')
})

test('明确不达标的商品才淘汰', () => {
  const constraints = parseSceneConstraints('零下10度 外套')
  const violated = checkSceneConstraints(
    { name: '薄夹克', description: '', department: 'apparel', temp_min_c: 5, weather_protection: null, specs: {} },
    constraints,
  )
  assert.equal(violated.verdict, 'violated')

  const verified = checkSceneConstraints(
    { name: '极地羽绒', description: '', department: 'apparel', temp_min_c: -30, weather_protection: null, specs: {} },
    constraints,
  )
  assert.equal(verified.verdict, 'verified')
})
