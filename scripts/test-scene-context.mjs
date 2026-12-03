/**
 * 实时背景（Local-First 的唯一联网口）的纯规则部分。
 *
 * 这里不需要 API key：判定「要不要联网」和「怎么解析返回」都是纯函数，
 * 真正发请求的部分由 resolveAmbientContext 负责，失败就返回 null。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { detectAmbientNeed, parseAmbientResponse } from '../frontend/server/utils/sceneContext.ts'

test('地点 + 时间意图才触发联网', () => {
  assert.deepEqual(detectAmbientNeed('下周去五台山穿什么'), { location: '五台山', timeHint: '下周' })
  assert.deepEqual(detectAmbientNeed('明天去崇礼滑雪穿什么'), { location: '崇礼', timeHint: '明天' })
})

test('用户自己说了温度就不联网', () => {
  // 目的地的温度用户已经给了，再查一次纯属浪费一次请求
  assert.equal(detectAmbientNeed('爬五台山 零下10度 防风外套'), null)
})

test('地点 + 天气意图（无时间、无温度）才联网', () => {
  assert.equal(detectAmbientNeed('去五台山穿什么')?.location, '五台山')
  assert.equal(detectAmbientNeed('在长白山冷不冷')?.location, '长白山')
})

test('没有地点就不联网', () => {
  assert.equal(detectAmbientNeed('推荐一款沙发'), null)
  assert.equal(detectAmbientNeed('冬天通勤穿的羽绒服，预算 1500'), null)
})

test('泛地点不值得查天气', () => {
  assert.equal(detectAmbientNeed('明天去商场买衣服'), null)
  assert.equal(detectAmbientNeed('下周在公司穿的衬衫'), null)
})

test('只有地点、既无时间也无天气意图 → 不联网', () => {
  assert.equal(detectAmbientNeed('五台山'), null)
})

test('解析模型返回的 JSON', () => {
  const ctx = parseAmbientResponse(
    '{"temp_min_c": -10, "wind_level": "4-5 级", "summary": "五台山下周夜间 -10℃，风力 4-5 级"}',
    { location: '五台山', timeHint: '下周' },
  )
  assert.equal(ctx?.tempMinC, -10)
  assert.equal(ctx?.windLevel, '4-5 级')
  assert.match(ctx?.summary ?? '', /五台山/)
})

test('模型包了代码块也能解析', () => {
  const ctx = parseAmbientResponse(
    '好的：\n```json\n{"temp_min_c": 3, "wind_level": null, "summary": "微冷"}\n```',
    { location: '杭州', timeHint: '明天' },
  )
  assert.equal(ctx?.tempMinC, 3)
})

test('拿不到确定温度就返回 null，绝不估算', () => {
  assert.equal(parseAmbientResponse('{"temp_min_c": null, "wind_level": null}', { location: 'x', timeHint: null }), null)
  assert.equal(parseAmbientResponse('抱歉我查不到', { location: 'x', timeHint: null }), null)
  assert.equal(parseAmbientResponse('{"temp_min_c": -999}', { location: 'x', timeHint: null }), null)
})

test('只有风力没有温度也算有效背景', () => {
  const ctx = parseAmbientResponse(
    '{"temp_min_c": null, "wind_level": "6-7 级", "summary": "风大"}',
    { location: '五台山', timeHint: '下周' },
  )
  assert.equal(ctx?.tempMinC, null)
  assert.equal(ctx?.windLevel, '6-7 级')
})
