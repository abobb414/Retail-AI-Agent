-- 003_specs_and_media.sql
-- 分品类结构化参数 + 图片状态。
--
-- 设计口径（不要改）：
-- 1. 任何物理参数都必须有原文或官方详情页依据；没有依据一律 NULL / 'unknown'，
--    绝不允许用「看起来合理」的数字填空。is_verified 是这条规则的开关。
-- 2. temp_min_c / weather_protection 是高频硬过滤列，单独提列而不是塞进 specs_json，
--    因为 SQLite 对独立列的索引与比较远快于 json_extract。
-- 3. specs_json 只放分品类的长尾参数，键名由 worker/specSchemas.ts 统一定义，
--    写入前必须过值域校验（越界丢弃为 NULL，不写入脏值）。
-- 4. image_status 三态：
--      r2_verified     图片已转存 R2，地址稳定（首选）
--      source_verified 原站图可用（未转存，仍可能防盗链）
--      missing         无合格官图，前端走品牌规格卡降级，禁止裂图
--    另外保留 'unknown' 作为未体检的默认值。

ALTER TABLE products ADD COLUMN image_status TEXT DEFAULT 'unknown';
ALTER TABLE products ADD COLUMN temp_min_c REAL;
ALTER TABLE products ADD COLUMN weather_protection TEXT;
ALTER TABLE products ADD COLUMN specs_json TEXT;
ALTER TABLE products ADD COLUMN specs_source TEXT;
ALTER TABLE products ADD COLUMN is_verified INTEGER DEFAULT 0;

-- 场景-约束翻译器的核心查询：WHERE temp_min_c <= ? AND is_verified = 1
CREATE INDEX IF NOT EXISTS products_verified_temp_idx ON products(is_verified, temp_min_c);

-- 卡片降级与排序加权：先按图片状态筛，再回表
CREATE INDEX IF NOT EXISTS products_image_status_idx ON products(image_status);

-- 红线一（price > 0）几乎出现在每一条检索 SQL 里，给它一个索引
CREATE INDEX IF NOT EXISTS products_price_idx ON products(price);
