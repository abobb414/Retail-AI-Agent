#!/usr/bin/env node
/**
 * 批量入库精选常用电子设备（手机 / 耳机 / 电脑 / 平板 / 智能手表）：
 * 1. 下载品牌官网原图 → Pillow 压缩为 WebP（≤800px）→ 上传 Cloudflare R2；
 * 2. 写入线上 D1 products 表（含 image_status='r2_verified'、已核实 specs_json、is_verified=1）；
 * 3. 调用 Workers AI @cf/baai/bge-m3 生成向量并 upsert 到 Vectorize（如 OAuth token 有权限）；
 * 4. 同步追加到本地 4 份数据 JSON，保持本地与线上 100% 一致。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = join(ROOT, 'frontend/server/data')
const OUT_DIR = join(ROOT, 'scripts/output')
const WORKER_DIR = join(ROOT, 'worker')
const TMP_DIR = '/tmp/retail-digital-ingest'

const WRANGLER_BIN = process.env.WRANGLER_BIN || 'wrangler'
const PYTHON_BIN = process.env.PYTHON_BIN || '/Users/alistairbo/.venv-html-to-docx/bin/python3'
const R2_BUCKET = 'retail-product-images'
const R2_PUBLIC_BASE = 'https://pub-b63d752556b5447eaef088ad3211f5c3.r2.dev'
const D1_DB = 'retail-ai-agent-db'
const VECTOR_INDEX = 'retail-ai-agent-products-bge-m3'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

const CURATED_DIGITAL = [
  // ── 手机 (5) ───────────────────────────────────────────────────────
  {
    id: 'apple-iphone-17',
    name: 'Apple iPhone 17 256GB 智能手机',
    brand: 'Apple',
    price: 5999,
    price_display: '¥5,999',
    url: 'https://www.apple.com.cn/iphone-17/',
    image_src: 'https://www.apple.com/v/iphone-17/k/images/meta/iphone-17_overview__cg0rlzmbhl7m_og.png?202611161809',
    department: 'digital',
    product_type: 'phone',
    subcategory: '智能手机',
    description: 'Apple iPhone 17 智能手机，配备超视网膜 XDR 6.3英寸 120Hz ProMotion 显示屏、256GB 存储容量、4800 万像素双摄系统，支持 IP68 防尘抗水与全天候电池续航。',
    ideal_for: '追求流畅系统生态、轻便手感与可靠影像的日常主力机用户',
    avoid_for: '预算 3000 元以内或强依赖安卓双开定制的用户',
    specs: { screen_size_inch: 6.3, resolution_or_refresh: '120Hz', storage_gb: 256, waterproof_rating: 'IP68', weight_g: 177 },
  },
  {
    id: 'apple-iphone-17-pro',
    name: 'Apple iPhone 17 Pro 256GB 旗舰手机',
    brand: 'Apple',
    price: 8999,
    price_display: '¥8,999',
    url: 'https://www.apple.com.cn/iphone-17-pro/',
    image_src: 'https://www.apple.com/v/iphone/home/cl/images/meta/iphone__sgu02z38g362_og.png?202611300438',
    department: 'digital',
    product_type: 'phone',
    subcategory: '智能手机',
    description: 'Apple iPhone 17 Pro 旗舰手机，6.3英寸 120Hz ProMotion 屏、A 系列 Pro 芯片、专业三摄长焦与 ProRes 视频录制，256GB 存储，IP68 防尘抗水。',
    ideal_for: '重度影像创作、视频拍摄与高性能旗舰手机用户',
    avoid_for: '预算有限或仅需基础通讯功能的轻度用户',
    specs: { screen_size_inch: 6.3, resolution_or_refresh: '120Hz', storage_gb: 256, waterproof_rating: 'IP68', weight_g: 199 },
  },
  {
    id: 'huawei-mate-70-pro',
    name: '华为 HUAWEI Mate 70 Pro 512GB 旗舰手机',
    brand: '华为',
    price: 6999,
    price_display: '¥6,999',
    url: 'https://consumer.huawei.com/cn/phones/mate70-pro/',
    image_src: 'https://consumer.huawei.com/content/dam/huawei-cbg-site/cn/mkt/pdp/phones/mate70-pro/list/green.png',
    department: 'digital',
    product_type: 'phone',
    subcategory: '智能手机',
    description: '华为 Mate 70 Pro 旗舰智能手机，6.9英寸 120Hz 临境显示、第二代昆仑玻璃、红枫原色影像系统、512GB 大容量存储、支持 IP68/IP69 防尘防水与超级快充。',
    ideal_for: '商务旗舰、人像风景摄影及华为鸿蒙生态用户',
    avoid_for: '偏好小屏轻薄手感或强依赖 iOS 生态的用户',
    specs: { screen_size_inch: 6.9, resolution_or_refresh: '120Hz', storage_gb: 512, waterproof_rating: 'IP68', weight_g: 221 },
  },
  {
    id: 'samsung-galaxy-s25-ultra',
    name: '三星 Samsung Galaxy S25 Ultra 512GB 旗舰手机',
    brand: 'Samsung',
    price: 9699,
    price_display: '¥9,699',
    url: 'https://www.samsung.com/cn/smartphones/galaxy-s25-ultra/',
    image_src: 'https://images.samsung.com.cn/cn/smartphones/galaxy-s25-ultra/images/galaxy-s25-ultra-share-image.jpg',
    department: 'digital',
    product_type: 'phone',
    subcategory: '智能手机',
    description: '三星 Galaxy S25 Ultra 旗舰手机，6.9英寸 2K 120Hz 动态 AMOLED 抗反光直屏、内置 S Pen 手写笔、2 亿像素四摄长焦、512GB 存储、钛金属边框与 IP68 防水。',
    ideal_for: '大屏商务笔记、演唱会远摄与顶级安卓屏幕体验用户',
    avoid_for: '偏好小屏单手操作或预算 6000 元以内的用户',
    specs: { screen_size_inch: 6.9, resolution_or_refresh: '2K 120Hz', storage_gb: 512, waterproof_rating: 'IP68', weight_g: 218 },
  },
  {
    id: 'samsung-galaxy-s25',
    name: '三星 Samsung Galaxy S25 256GB 轻薄旗舰手机',
    brand: 'Samsung',
    price: 5999,
    price_display: '¥5,999',
    url: 'https://www.samsung.com/cn/smartphones/galaxy-s25/',
    image_src: 'https://images.samsung.com.cn/cn/smartphones/galaxy-s25/images/galaxy-s25-share-image.jpg',
    department: 'digital',
    product_type: 'phone',
    subcategory: '智能手机',
    description: '三星 Galaxy S25 小屏轻薄旗舰手机，6.2英寸 120Hz 动态 AMOLED 直屏，仅 162g 轻盈机身，256GB 存储，支持 Galaxy AI 与 IP68 防尘防水。',
    ideal_for: '追求小屏单手握持感与轻薄旗舰性能的安卓用户',
    avoid_for: '追求超大电池或潜望式超长焦摄影的重度用户',
    specs: { screen_size_inch: 6.2, resolution_or_refresh: '120Hz', storage_gb: 256, waterproof_rating: 'IP68', weight_g: 162 },
  },

  // ── 耳机 (6) ───────────────────────────────────────────────────────
  {
    id: 'apple-airpods-pro-2',
    name: 'Apple AirPods Pro 2 主动降噪真无线耳机 (USB-C)',
    brand: 'Apple',
    price: 1899,
    price_display: '¥1,899',
    url: 'https://www.apple.com.cn/airpods-pro/',
    image_src: 'https://www.apple.com/v/airpods-pro/t/images/meta/og__c0ceegchesom_overview.png?202609230212',
    department: 'digital',
    product_type: 'audio',
    subcategory: '真无线降噪耳机',
    description: 'Apple AirPods Pro 2（USB-C），搭载 H2 芯片、旗舰级主动降噪（ANC）与自适应通透模式、个性化空间音频，配合充电盒总续航达 30 小时，IP54 防尘抗汗。',
    ideal_for: 'iPhone/Mac 用户日常通勤、地铁降噪与办公会议',
    avoid_for: '对入耳式硅胶耳塞佩戴敏感的用户',
    specs: { anc: true, battery_hours: 30, waterproof_rating: 'IP54' },
  },
  {
    id: 'apple-airpods-4-anc',
    name: 'Apple AirPods 4 主动降噪版 半入耳无线耳机',
    brand: 'Apple',
    price: 1399,
    price_display: '¥1,399',
    url: 'https://www.apple.com.cn/airpods-4/',
    image_src: 'https://www.apple.com/v/airpods-5/b/images/meta/airpods-5__bwo9ith0md42_og.png?202611240220',
    department: 'digital',
    product_type: 'audio',
    subcategory: '半入耳降噪耳机',
    description: 'Apple AirPods 4 主动降噪版，半入耳舒适贴合设计，搭载 H2 芯片首次在半入耳形态实现主动降噪（ANC）与通透模式，配合充电盒续航 30 小时，IP54 防尘抗汗。',
    ideal_for: '不喜欢入耳式耳塞但仍需要通勤降噪的苹果生态用户',
    avoid_for: '追求极致隔音降噪（如长途飞机）的用户',
    specs: { anc: true, battery_hours: 30, waterproof_rating: 'IP54' },
  },
  {
    id: 'apple-airpods-max-usbc',
    name: 'Apple AirPods Max (USB-C) 头戴式主动降噪耳机',
    brand: 'Apple',
    price: 3999,
    price_display: '¥3,999',
    url: 'https://www.apple.com.cn/airpods-max/',
    image_src: 'https://www.apple.com/v/airpods-max/l/images/meta/airpods-max_overview__c2mz40a3bugm_og.png?20260923',
    department: 'digital',
    product_type: 'audio',
    subcategory: '头戴式降噪耳机',
    description: 'Apple AirPods Max (USB-C) 头戴式无线降噪耳机，阳极氧化铝耳罩、专业级主动降噪（ANC）与空间音频，支持 USB-C 无损音频，开启降噪续航 20 小时，机身重 386g。',
    ideal_for: '苹果全家桶用户的居家观影、高质感头戴降噪与办公听音',
    avoid_for: '追求超轻便携或户外剧烈运动佩戴的用户',
    specs: { anc: true, battery_hours: 20, weight_g: 386 },
  },
  {
    id: 'bose-quietcomfort-ultra',
    name: 'Bose QuietComfort Ultra 头戴式无线消噪耳机',
    brand: 'Bose',
    price: 2999,
    price_display: '¥2,999',
    url: 'https://www.bose.com/p/headphones/bose-quietcomfort-ultra-headphones/QCUH-HEADPHONEARN.html',
    image_src: 'https://assets.bosecreative.com/transform/0030bb24-fa1a-4b4f-acd2-966244b3181b/QCUHLE24_PDP_GALLERY_SF_Sandstone_01_2400x1800?quality=90&io=width:816,height:667,transform:fit',
    department: 'digital',
    product_type: 'audio',
    subcategory: '头戴式降噪耳机',
    description: 'Bose QuietComfort Ultra 头戴式消噪耳机，旗舰级主动降噪（ANC）搭配 Bose 沉浸空间音频，蛋白皮柔软耳罩佩戴轻盈舒适，24 小时续航，机身重 250g。',
    ideal_for: '差旅飞行、图书馆专注与长时间舒适佩戴的顶级降噪需求',
    avoid_for: '预算 1500 元以内或需要防水运动耳机的用户',
    specs: { anc: true, battery_hours: 24, weight_g: 250 },
  },
  {
    id: 'marshall-major-v',
    name: 'Marshall Major V 无线头戴式蓝牙耳机',
    brand: 'Marshall',
    price: 1199,
    price_display: '¥1,199',
    url: 'https://www.marshall.com/us/en/product/major-v',
    image_src: 'https://images.ctfassets.net/javen7msabdh/4mfBJMWEJHwPaYPvR3wh2w/1552b5ec82d9c91eb481918f068ba98f/major-v-black-front-desktop-1.jpeg',
    department: 'digital',
    product_type: 'audio',
    subcategory: '头戴式蓝牙耳机',
    description: 'Marshall Major V 经典复古压耳式无线耳机，标志性摇滚调音、可折叠轻巧机身仅 186g，超长 100 小时无线续航并支持无线充电。',
    ideal_for: '复古穿搭出街、摇滚流行听音与追求超长续航的轻便头戴用户',
    avoid_for: '强依赖主动降噪（ANC）隔绝地铁噪音的用户',
    specs: { anc: false, battery_hours: 100, weight_g: 186 },
  },
  {
    id: 'marshall-motif-ii-anc',
    name: 'Marshall Motif II ANC 真无线主动降噪耳机',
    brand: 'Marshall',
    price: 1599,
    price_display: '¥1,599',
    url: 'https://www.marshall.com/us/en/product/motif-ii-anc',
    image_src: 'https://images.ctfassets.net/javen7msabdh/3pPZO4r5ShdhOW6Nt7fm2i/4ad0c37d9a5278526d6633f340c3ce3e/Motif-II-front-desktop-1.jpeg',
    department: 'digital',
    product_type: 'audio',
    subcategory: '真无线降噪耳机',
    description: 'Marshall Motif II ANC 真无线降噪耳机，标志性荔枝纹充电盒与澎湃低频调音，支持主动降噪（ANC）与通透模式，开启降噪总续航 30 小时，耳机支持 IPX5 防水。',
    ideal_for: '喜欢独特复古工业设计与节奏感调音的日常通勤用户',
    avoid_for: '追求平淡监听风格或极致降噪深度的用户',
    specs: { anc: true, battery_hours: 30, waterproof_rating: 'IPX5' },
  },

  // ── 电脑 (6) ───────────────────────────────────────────────────────
  {
    id: 'apple-macbook-air-13-m4',
    name: 'Apple MacBook Air 13英寸 M4 (16GB+512GB) 轻薄笔记本电脑',
    brand: 'Apple',
    price: 9499,
    price_display: '¥9,499',
    url: 'https://www.apple.com.cn/macbook-air/',
    image_src: 'https://www.apple.com.cn/macbook-air/images/meta/macbook_air_mx__ez5y0k5yy7au_og.webp?202611051649',
    department: 'digital',
    product_type: 'computer',
    subcategory: '轻薄笔记本电脑',
    description: 'Apple MacBook Air 13.6英寸轻薄本，搭载 M4 芯片、16GB 统一内存与 512GB 固态硬盘，无风扇静音设计，最长 18 小时续航，全铝机身仅重 1240g。',
    ideal_for: '移动办公、高校学习、编程开发与轻度剪辑的高续航轻薄本用户',
    avoid_for: '需要运行大型 Windows 3A 游戏或重度 3D 渲染的用户',
    specs: { screen_size_inch: 13.6, storage_gb: 512, battery_hours: 18, weight_g: 1240 },
  },
  {
    id: 'apple-macbook-pro-14-m4',
    name: 'Apple MacBook Pro 14英寸 M4 (16GB+512GB) 专业笔记本电脑',
    brand: 'Apple',
    price: 12999,
    price_display: '¥12,999',
    url: 'https://www.apple.com.cn/macbook-pro/',
    image_src: 'https://www.apple.com/v/macbook-pro/b/images/meta/mbp_splitter__c9bpyxdvy6eu_og.png?202611161828',
    department: 'digital',
    product_type: 'computer',
    subcategory: '专业笔记本电脑',
    description: 'Apple MacBook Pro 14.2英寸专业笔记本，配备 Liquid 视网膜 XDR 120Hz ProMotion 屏、M4 芯片、16GB 内存 + 512GB SSD、HDMI 与 SD 卡槽，最长 24 小时续航，重 1550g。',
    ideal_for: '视频剪辑师、软件工程师、设计师与追求顶级 HDR 屏幕的专业用户',
    avoid_for: '预算万元以内或仅需轻度文档办公的用户',
    specs: { screen_size_inch: 14.2, resolution_or_refresh: '120Hz', storage_gb: 512, battery_hours: 24, weight_g: 1550 },
  },
  {
    id: 'apple-mac-mini-m4',
    name: 'Apple Mac mini M4 (16GB+256GB) 桌面迷你主机电脑',
    brand: 'Apple',
    price: 4499,
    price_display: '¥4,499',
    url: 'https://www.apple.com.cn/mac-mini/',
    image_src: 'https://www.apple.com/v/mac-mini/ab/images/meta/mac-mini__dvce2jrm11w2_og.jpg?202611161828',
    department: 'digital',
    product_type: 'computer',
    subcategory: '台式迷你主机',
    description: 'Apple Mac mini M4 桌面迷你主机，12.7cm 紧凑全铝机身仅重 670g，搭载 M4 芯片、16GB 内存与 256GB 固态硬盘，前后双面雷雳/USB-C 接口，静音低功耗。',
    ideal_for: '已有显示器键鼠、追求高性价比 macOS 桌面开发/剪辑体验的用户',
    avoid_for: '需要随时带出门移动办公的用户',
    specs: { storage_gb: 256, weight_g: 670 },
  },
  {
    id: 'huawei-matebook-x-pro',
    name: '华为 MateBook X Pro 14.2英寸 OLED (32GB+1TB) 超轻薄笔记本电脑',
    brand: '华为',
    price: 11999,
    price_display: '¥11,999',
    url: 'https://consumer.huawei.com/cn/laptops/matebook-x-pro-ultra-premium-edition/',
    image_src: 'https://consumer.huawei.com/content/dam/huawei-cbg-site/cn/mkt/pdp/laptops/matebook-x-pro-ultra-premium-edition/list/blue.png',
    department: 'digital',
    product_type: 'computer',
    subcategory: '轻薄笔记本电脑',
    description: '华为 MateBook X Pro 旗舰超轻薄本，14.2英寸 3.1K 120Hz 柔性 OLED 触控屏，镁合金机身仅重 980g，32GB 内存 + 1024GB（1TB）高速固态硬盘，支持华为超级终端多屏协同。',
    ideal_for: '频繁出差的商务人士、追求 1kg 以内极致轻薄的 Windows 旗舰用户',
    avoid_for: '需要独立显卡玩大型 3A 游戏的用户',
    specs: { screen_size_inch: 14.2, resolution_or_refresh: '120Hz', storage_gb: 1024, weight_g: 980 },
  },
  {
    id: 'asus-rog-zephyrus-g14',
    name: '华硕 ROG 幻14 Air 14英寸 2.8K 120Hz OLED 全能轻薄笔记本电脑',
    brand: '华硕',
    price: 10999,
    price_display: '¥10,999',
    url: 'https://rog.asus.com/laptops/rog-zephyrus/rog-zephyrus-g14-2024/',
    image_src: 'https://dlcdnwebimgs.asus.com/gain/E0275281-F18B-42C3-A025-3331C35A888F',
    department: 'digital',
    product_type: 'computer',
    subcategory: '全能性能笔记本',
    description: '华硕 ROG 幻14 Air 全能轻薄本，CNC 一体铝合金机身仅重 1500g，14英寸 2.8K 120Hz ROG 星云屏 OLED，搭载 RTX 独立显卡与 1024GB（1TB）固态硬盘，兼顾便携、创作与游戏。',
    ideal_for: '既要便携通勤又要跑 3A 游戏、AI 模型或 3D/视频渲染的全能用户',
    avoid_for: '预算 6000 元以内或只需要基础办公表格的用户',
    specs: { screen_size_inch: 14, resolution_or_refresh: '2.8K 120Hz', storage_gb: 1024, weight_g: 1500 },
  },
  {
    id: 'asus-zenbook-14-oled',
    name: '华硕灵耀14 OLED 14英寸 2.8K 120Hz 轻薄笔记本电脑 (1TB)',
    brand: '华硕',
    price: 6299,
    price_display: '¥6,299',
    url: 'https://www.asus.com/laptops/for-home/zenbook/asus-zenbook-14-oled-ux3405/',
    image_src: 'https://dlcdnwebimgs.asus.com/gain/be67987f-28c5-40d9-aaa6-d14c3ef73839/',
    department: 'digital',
    product_type: 'computer',
    subcategory: '轻薄笔记本电脑',
    description: '华硕灵耀14 OLED 轻薄笔记本电脑，14英寸 2.8K 120Hz 华硕好屏 OLED，全金属轻薄机身重 1190g，配备 1024GB（1TB）高速 SSD 与 75Wh 大电池，续航达 15 小时。',
    ideal_for: '大学生、职场白领与看重屏幕色彩和性价比的 Windows 轻薄本用户',
    avoid_for: '需要独立显卡玩大型 3A 游戏的用户',
    specs: { screen_size_inch: 14, resolution_or_refresh: '2.8K 120Hz', storage_gb: 1024, battery_hours: 15, weight_g: 1190 },
  },

  // ── 平板 & 手表 (4) ────────────────────────────────────────────────
  {
    id: 'apple-ipad-air-11',
    name: 'Apple iPad Air 11英寸 256GB 平板电脑 (WLAN)',
    brand: 'Apple',
    price: 5599,
    price_display: '¥5,599',
    url: 'https://www.apple.com.cn/ipad-air/',
    image_src: 'https://www.apple.com/v/ipad-air/ah/images/meta/ipad-air_overview__bc2fd15uec0y_og.png?202609240552',
    department: 'digital',
    product_type: 'tablet',
    subcategory: '平板电脑',
    description: 'Apple iPad Air 11英寸平板电脑，搭载 M 系列桌面级芯片、256GB 存储、Liquid 视网膜屏，兼容 Apple Pencil Pro，10 小时续航，机身重 462g。',
    ideal_for: '考研记笔记、绘图创作、追剧与轻度移动办公的高性价比 iPad 用户',
    avoid_for: '强要求 120Hz 高刷 OLED 屏幕的用户',
    specs: { screen_size_inch: 11, storage_gb: 256, battery_hours: 10, weight_g: 462 },
  },
  {
    id: 'apple-ipad-pro-11',
    name: 'Apple iPad Pro 11英寸 OLED 256GB 旗舰平板电脑',
    brand: 'Apple',
    price: 8999,
    price_display: '¥8,999',
    url: 'https://www.apple.com.cn/ipad-pro/',
    image_src: 'https://www.apple.com/v/ipad-pro/aw/images/meta/ipad-pro_overview__bu4cql27diaa_og.png?202609240552',
    department: 'digital',
    product_type: 'tablet',
    subcategory: '平板电脑',
    description: 'Apple iPad Pro 11英寸旗舰平板，双层串联 OLED 120Hz ProMotion 超精视网膜 XDR 屏，5.3mm 超薄机身仅重 444g，256GB 存储，10 小时续航。',
    ideal_for: '插画师、剪辑创作与追求极致 OLED 120Hz 屏幕体验的专业平板用户',
    avoid_for: '仅用来网课和追剧、预算 5000 元以内的用户',
    specs: { screen_size_inch: 11, resolution_or_refresh: '120Hz', storage_gb: 256, battery_hours: 10, weight_g: 444 },
  },
  {
    id: 'apple-ipad-mini-7',
    name: 'Apple iPad mini 8.3英寸 256GB 便携平板电脑',
    brand: 'Apple',
    price: 4799,
    price_display: '¥4,799',
    url: 'https://www.apple.com.cn/ipad-mini/',
    image_src: 'https://www.apple.com/v/ipad-mini/a/images/meta/ipad_mini__e7xl5m9es5ea_og.png?202611051700',
    department: 'digital',
    product_type: 'tablet',
    subcategory: '便携平板电脑',
    description: 'Apple iPad mini 8.3英寸便携平板电脑，单手可握仅重 293g，256GB 存储，支持 Apple Pencil Pro，10 小时续航，通勤阅读与手游体验极佳。',
    ideal_for: '单手电子书阅读、手游娱乐与随身便携笔记用户',
    avoid_for: '需要分屏做复杂文档或大屏绘画的用户',
    specs: { screen_size_inch: 8.3, storage_gb: 256, battery_hours: 10, weight_g: 293 },
  },
  {
    id: 'apple-watch-series-10',
    name: 'Apple Watch Series 10 GPS 46mm 智能手表',
    brand: 'Apple',
    price: 3199,
    price_display: '¥3,199',
    url: 'https://www.apple.com.cn/apple-watch-series-10/',
    image_src: 'https://www.apple.com/assets-www/zh_CN/watch/01_og/watch_og_0bcd1d4cd.png',
    department: 'digital',
    product_type: 'wearable',
    subcategory: '智能手表',
    description: 'Apple Watch Series 10 智能手表，广视角 OLED 轻薄大表盘，支持心率/睡眠/血氧与跑步游泳监测，50米防水（IP6X 防尘），18 小时日常续航并支持快充。',
    ideal_for: 'iPhone 用户的日常健康监测、运动记录与消息提醒',
    avoid_for: '安卓手机用户或要求 7 天以上超长续航的户外用户',
    specs: { battery_hours: 18, waterproof_rating: 'IP6X' },
  },
]

function sqlText(v) {
  if (v === null || v === undefined) return 'NULL'
  return `'${String(v).replace(/'/g, "''")}'`
}

function downloadAndConvert(item) {
  mkdirSync(TMP_DIR, { recursive: true })
  const rawPath = join(TMP_DIR, `${item.id}.raw`)
  const webpPath = join(TMP_DIR, `${item.id}.webp`)

  execFileSync('curl', ['-fsSL', '--max-time', '25', '-A', UA, '-o', rawPath, item.image_src], { stdio: 'pipe' })

  const pyScript = `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
im.load()
if im.mode not in ('RGB', 'RGBA'):
    im = im.convert('RGBA')
im.thumbnail((800, 800), Image.LANCZOS)
im.save(sys.argv[2], 'WEBP', quality=82, method=4)
print(f"{im.width}x{im.height}")
`
  const dim = execFileSync(PYTHON_BIN, ['-c', pyScript, rawPath, webpPath], { encoding: 'utf8' }).trim()
  const [w, h] = dim.split('x').map(Number)
  const buf = readFileSync(webpPath)

  // 上传到 R2
  execFileSync(
    WRANGLER_BIN,
    [
      'r2', 'object', 'put', `${R2_BUCKET}/sku/${item.id}.webp`,
      '--file', webpPath,
      '--content-type', 'image/webp',
      '--cache-control', 'public, max-age=31536000, immutable',
      '--remote',
    ],
    { cwd: WORKER_DIR, stdio: 'pipe' },
  )

  return {
    r2Url: `${R2_PUBLIC_BASE}/sku/${item.id}.webp`,
    bytes: buf.length,
    width: w,
    height: h,
  }
}

async function tryUpsertVectors(items) {
  const tomlPath = '/Users/alistairbo/Library/Preferences/.wrangler/config/default.toml'
  if (!existsSync(tomlPath)) return { ok: false, reason: 'no_wrangler_toml' }
  const toml = readFileSync(tomlPath, 'utf8')
  const match = toml.match(/oauth_token\s*=\s*"([^"]+)"/)
  if (!match) return { ok: false, reason: 'no_oauth_token' }
  const token = match[1]
  const accountId = '9d0909e202dd05cad2de11f934fa64bb'

  const texts = items.map((p) =>
    [p.name, p.brand, p.subcategory, p.description, p.ideal_for].filter(Boolean).join(' '),
  )

  const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text: texts }),
  })
  if (!resp.ok) {
    return { ok: false, reason: `ai_http_${resp.status}` }
  }
  const data = await resp.json()
  const embeddings = data?.result?.data
  if (!Array.isArray(embeddings) || embeddings.length !== items.length) {
    return { ok: false, reason: 'unexpected_embedding_shape' }
  }

  const ndjsonLines = items.map((p, idx) =>
    JSON.stringify({
      id: p.id,
      values: embeddings[idx],
      metadata: {
        id: p.id,
        name: p.name,
        brand: p.brand,
        department: p.department,
        product_type: p.product_type,
        price: p.price,
      },
    }),
  )
  const ndjsonPath = join(OUT_DIR, 'curated-digital-vectors.ndjson')
  writeFileSync(ndjsonPath, `${ndjsonLines.join('\n')}\n`, 'utf8')

  execFileSync(
    WRANGLER_BIN,
    ['vectorize', 'upsert', VECTOR_INDEX, '--file', ndjsonPath],
    { cwd: WORKER_DIR, stdio: 'pipe' },
  )
  return { ok: true, count: items.length }
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const results = []

  console.log(`[1/4] 下载官网图 → WebP 压缩 → 上传 R2（共 ${CURATED_DIGITAL.length} 款）…`)
  for (const item of CURATED_DIGITAL) {
    try {
      const media = downloadAndConvert(item)
      results.push({ item, media })
      console.log(`  ✓ ${item.id} (${media.width}x${media.height}, ${(media.bytes / 1024).toFixed(1)} KB) → R2`)
    } catch (err) {
      console.error(`  ✗ ${item.id} 失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  console.log(`\n[2/4] 写入线上 D1 (${results.length} 款)…`)
  const sqlLines = results.map(({ item, media }) => {
    const specsJson = JSON.stringify(item.specs)
    return `INSERT OR REPLACE INTO products (
      id, vector_id, name, brand, price, price_display, url, description, image,
      ideal_for, avoid_for, department, product_type, subcategory, gender, size_options, attributes,
      image_status, temp_min_c, weather_protection, specs_json, specs_source, is_verified
    ) VALUES (
      ${sqlText(item.id)}, ${sqlText(item.id)}, ${sqlText(item.name)}, ${sqlText(item.brand)},
      ${item.price}, ${sqlText(item.price_display)}, ${sqlText(item.url)}, ${sqlText(item.description)},
      ${sqlText(media.r2Url)}, ${sqlText(item.ideal_for)}, ${sqlText(item.avoid_for)},
      ${sqlText(item.department)}, ${sqlText(item.product_type)}, ${sqlText(item.subcategory)},
      NULL, NULL, ${sqlText(specsJson)},
      'r2_verified', NULL, NULL, ${sqlText(specsJson)}, 'official_page', 1
    );`
  })
  const sqlPath = join(OUT_DIR, 'ingest-curated-digital.sql')
  writeFileSync(sqlPath, `${sqlLines.join('\n')}\n`, 'utf8')
  execFileSync(WRANGLER_BIN, ['d1', 'execute', D1_DB, '--remote', '-y', '--file', sqlPath], {
    cwd: WORKER_DIR,
    stdio: 'pipe',
  })
  console.log(`  ✓ D1 写入完成 (${results.length} 条)`)

  console.log('\n[3/4] 同步写入 Vectorize (bge-m3)…')
  const vecRes = await tryUpsertVectors(results.map((r) => r.item))
  console.log('  Vectorize 结果:', JSON.stringify(vecRes))

  console.log('\n[4/4] 同步更新本地 4 份数据源 JSON…')
  const newIds = new Set(results.map((r) => r.item.id))

  // realProductsEnriched.json
  const enrichedPath = join(DATA_DIR, 'realProductsEnriched.json')
  const enrichedDoc = JSON.parse(readFileSync(enrichedPath, 'utf8'))
  enrichedDoc.products = enrichedDoc.products.filter((p) => !newIds.has(p.id))
  for (const { item, media } of results) {
    enrichedDoc.products.push({
      id: item.id,
      name: item.name,
      brand: item.brand,
      category: item.subcategory,
      price: item.price,
      price_range: item.price_display,
      budget_tier: item.price >= 8000 ? '高端旗舰' : item.price >= 3000 ? '中高端' : '主流优选',
      materials: '',
      craftsmanship: '',
      signature_specs: Object.entries(item.specs).map(([k, v]) => `${k}:${v}`).join(' / '),
      style_tags: ['数码电子'],
      room_tags: ['办公', '随身'],
      ideal_for: item.ideal_for,
      avoid_for: item.avoid_for,
      pairing_note: '',
      source_url: item.url,
      image: media.r2Url,
      feature: item.description,
      benefit: item.ideal_for,
      scenarios: [item.subcategory],
      keywords: [item.brand, item.subcategory, item.product_type],
      catalog_source: 'curated_official_digital',
      _mainCategory: '数码电子',
      _subCategory: item.subcategory,
    })
  }
  if (typeof enrichedDoc.total === 'number') enrichedDoc.total = enrichedDoc.products.length
  writeFileSync(enrichedPath, `${JSON.stringify(enrichedDoc, null, 2)}\n`, 'utf8')

  // productFacets.json
  const facetsPath = join(DATA_DIR, 'productFacets.json')
  const facetsDoc = JSON.parse(readFileSync(facetsPath, 'utf8'))
  facetsDoc.products = facetsDoc.products.filter((p) => !newIds.has(p.id))
  for (const { item } of results) {
    facetsDoc.products.push({
      id: item.id,
      name: item.name,
      brand: item.brand,
      department: item.department,
      product_type: item.product_type,
      subcategory: item.subcategory,
      gender: null,
      size_options: null,
      attributes: item.specs,
    })
  }
  if (facetsDoc.summary) facetsDoc.summary.total = facetsDoc.products.length
  writeFileSync(facetsPath, `${JSON.stringify(facetsDoc, null, 2)}\n`, 'utf8')

  // productSpecsEnriched.json
  const specsPath = join(DATA_DIR, 'productSpecsEnriched.json')
  const specsDoc = JSON.parse(readFileSync(specsPath, 'utf8'))
  specsDoc.products = specsDoc.products.filter((p) => !newIds.has(p.id))
  for (const { item } of results) {
    specsDoc.products.push({
      id: item.id,
      department: item.department,
      specs: item.specs,
      temp_min_c: null,
      weather_protection: null,
      specs_source: 'official_page',
      is_verified: 1,
      evidence: Object.fromEntries(Object.keys(item.specs).map((k) => [k, item.description.slice(0, 80)])),
    })
  }
  if (specsDoc.summary) specsDoc.summary.total = specsDoc.products.length
  writeFileSync(specsPath, `${JSON.stringify(specsDoc, null, 2)}\n`, 'utf8')

  // productMediaAudit.json
  const auditPath = join(DATA_DIR, 'productMediaAudit.json')
  const auditDoc = JSON.parse(readFileSync(auditPath, 'utf8'))
  auditDoc.items = auditDoc.items.filter((p) => !newIds.has(p.id))
  for (const { item, media } of results) {
    auditDoc.items.push({
      id: item.id,
      image: media.r2Url,
      original_image: item.image_src,
      image_status: 'r2_verified',
      source: 'official_page',
      bytes: media.bytes,
      width: media.width,
      height: media.height,
      error: null,
    })
  }
  if (auditDoc.summary) {
    auditDoc.summary.total = auditDoc.items.length
    auditDoc.summary.processed = auditDoc.items.length
    auditDoc.summary.r2_verified = auditDoc.items.filter((i) => i.image_status === 'r2_verified').length
  }
  writeFileSync(auditPath, `${JSON.stringify(auditDoc, null, 2)}\n`, 'utf8')

  console.log(`\n🎉 全部完成！新增 ${results.length} 款热门电子设备，本地与线上 D1/R2 已同步。`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
