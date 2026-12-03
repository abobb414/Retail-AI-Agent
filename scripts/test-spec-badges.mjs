#!/usr/bin/env node
/**
 * 卡片渲染逻辑单测：徽章格式化 + 无图降级判定。
 *
 * 这两块都能在纯函数层测干净，不需要挂浏览器 —— 裂图的真实风险恰恰在这里：
 * 「什么时候该放弃加载图片」判断错了，用户就会先看到一闪而过的破图。
 *
 * 运行：node --test scripts/test-spec-badges.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { brandMonogram, normalizeBadges, resolveImageMode } from '../frontend/utils/specBadges.ts'

test('徽章最多 3 个，且按后端顺序保留', () => {
  const badges = normalizeBadges([
    { key: 'a', label: '抗寒', value: '抗寒 -15°C' },
    { key: 'b', label: '防护', value: '防风防水' },
    { key: 'c', label: '蓬松度', value: '800FP' },
    { key: 'd', label: '填充', value: '鹅绒' },
  ])

  assert.equal(badges.length, 3)
  assert.equal(badges[0].value, '抗寒 -15°C')
  assert.equal(badges[2].value, '800FP')
})

test('空值/重复值被清掉，不产生空白徽章', () => {
  const badges = normalizeBadges([
    { key: 'a', label: '防护', value: '防风' },
    { key: 'b', label: '防护', value: '防风' },
    { key: 'c', label: '防护', value: '   ' },
    { key: 'd', label: '尺寸', value: '180×90cm' },
    null,
    'garbage',
  ])

  assert.deepEqual(badges.map((badge) => badge.value), ['防风', '180×90cm'])
})

test('脏输入不炸：非数组一律当空', () => {
  assert.deepEqual(normalizeBadges(null), [])
  assert.deepEqual(normalizeBadges({ value: 'x' }), [])
})

test('品牌字标：拉丁首字母大写，中文取首字，空品牌给占位', () => {
  assert.equal(brandMonogram('adidas'), 'A')
  assert.equal(brandMonogram('全友'), '全')
  assert.equal(brandMonogram('  '), '★')
})

test('image_status=missing 时直接走规格卡，连图都不请求', () => {
  // 即使给了 src，也不能进 photo 模式 —— 已经知道是坏链了。
  assert.equal(
    resolveImageMode({ image: 'https://x/a.jpg', displaySrc: 'https://x/a.jpg', imageStatus: 'missing' }),
    'spec',
  )
})

test('加载失败降级为规格卡（零裂图）', () => {
  assert.equal(
    resolveImageMode({ image: 'https://x/a.jpg', displaySrc: 'https://x/a.jpg', failed: true }),
    'spec',
  )
})

test('没有图源走规格卡；品牌标走 logo 版式', () => {
  assert.equal(resolveImageMode({ image: '' }), 'spec')
  assert.equal(
    resolveImageMode({ image: 'https://x/logo.png', displaySrc: 'https://x/logo.png', imageKind: 'logo' }),
    'logo',
  )
})

test('正常商品图走 photo 版式', () => {
  assert.equal(
    resolveImageMode({ image: 'https://x/a.webp', displaySrc: 'https://x/a.webp', imageStatus: 'r2_verified' }),
    'photo',
  )
})
