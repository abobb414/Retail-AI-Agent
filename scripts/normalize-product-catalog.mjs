#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const sourceFile = resolve(
  process.env.PRODUCTS_FILE ?? "frontend/server/data/realProductsEnriched.json",
);
const sourceFileLabel = process.env.PRODUCTS_FILE ?? "frontend/server/data/realProductsEnriched.json";
const outputFile = resolve(
  process.env.FACETS_FILE ?? "frontend/server/data/productFacets.json",
);

const source = JSON.parse(await readFile(sourceFile, "utf8"));
const products = Array.isArray(source) ? source : source.products;

if (!Array.isArray(products)) {
  throw new Error("Product file must be an array or contain a products array.");
}

const normalizedProducts = products.map(normalizeProduct);
const departmentCounts = countBy(normalizedProducts, (product) => product.department);
const productTypeCounts = countBy(normalizedProducts, (product) => product.product_type);
const unmapped = normalizedProducts.filter((product) => product.department === "other");

const output = {
  version: 1,
  source_file: sourceFileLabel,
  generated_at: new Date().toISOString(),
  summary: {
    total: normalizedProducts.length,
    department_counts: departmentCounts,
    product_type_counts: productTypeCounts,
    unmapped_count: unmapped.length,
    unmapped_samples: unmapped.slice(0, 40).map((product) => ({
      id: product.id,
      name: product.name,
      source_category: product.source_category,
      source_subcategory: product.source_subcategory,
    })),
  },
  products: normalizedProducts,
};

await mkdir(dirname(outputFile), { recursive: true });
await writeFile(outputFile, `${JSON.stringify(output, null, 2)}\n`, "utf8");

console.log(JSON.stringify(output.summary, null, 2));
console.log(`Wrote ${normalizedProducts.length} product facets to ${outputFile}`);

function normalizeProduct(product) {
  const sourceCategory = stringValue(product._mainCategory ?? product.category);
  const sourceSubcategory = stringValue(product._subCategory);
  const productIdentity = normalizeText(`${product.id} ${product.name}`);
  const rawTextParts = [
    product.name,
    product.brand,
    product.category,
    sourceCategory,
    sourceSubcategory,
    product.materials,
    product.craftsmanship,
    product.feature,
    product.keywords,
    product.signature_specs,
    product.room_tags,
  ].flat();
  const rawText = rawTextParts.map((v) => String(v ?? "")).join(" ");
  const text = normalizeText(rawText);
  const fullText = normalizeText([...rawTextParts, product.style_tags].flat().join(" "));

  const department = classifyDepartment({
    sourceCategory,
    sourceSubcategory,
    text,
    rawText,
    name: productIdentity,
    rawName: String(product.name ?? ""),
    feature: stringValue(product.feature),
  });
  const productType = classifyProductType({
    department,
    sourceCategory,
    sourceSubcategory,
    text,
    rawText,
    name: productIdentity,
    feature: stringValue(product.feature),
    craftsmanship: stringValue(product.craftsmanship),
  });
  const gender = department === "apparel" ? classifyGender(fullText, rawText) : null;
  const sizeOptions = extractSizeOptions(fullText);
  const attributes = extractAttributes(fullText);
  const priceCny = extractPrice(product);

  return {
    id: stringValue(product.id),
    brand: stringValue(product.brand),
    department,
    product_type: productType,
    subcategory: getNormalizedSubcategory(productType, sourceSubcategory, sourceCategory),
    gender,
    size_options: sizeOptions,
    attributes,
    price_cny: priceCny,
    price_display: priceCny ? `CNY ${priceCny}` : isSuspiciousCnyPrice(product) ? "价格以官网为准" : stringValue(product.price_range),
    source_category: sourceCategory,
    source_subcategory: sourceSubcategory,
    name: stringValue(product.name),
  };
}

function getNormalizedSubcategory(productType, sourceSubcategory, sourceCategory) {
  const labels = {
    tops: "上衣",
    pants: "裤装",
    shoes: "鞋履",
    outerwear: "外套",
    dress: "裙装",
    underwear: "内衣",
    apparel_accessory: "服饰配件",
    phone: "手机",
    tablet: "平板电脑",
    computer: "电脑",
    monitor: "显示器",
    audio: "音频设备",
    wearable: "可穿戴设备",
    digital_accessory: "数码配件",
    television: "电视",
    storage_device: "存储设备",
    network_device: "网络设备",
    smart_display: "智能屏幕",
    media_player: "影音播放器",
    sofa: "沙发",
    bed: "床具",
    chair: "椅凳",
    table: "桌几",
    storage: "收纳家具",
    home_textile: "床品家纺",
    home_decor: "家居装饰",
    home_organization: "家居收纳",
    home_accessory: "家居配件",
    tableware: "餐厨用品",
    air_conditioner: "空调",
    refrigerator: "冰箱",
    washer: "洗衣机",
    dishwasher: "洗碗机",
    kitchen_appliance: "厨房电器",
    cleaning_appliance: "清洁电器",
    lamp: "灯具",
    toy: "玩具",
    exercise_equipment: "运动健身器材",
    hand_care: "手部护理",
    skincare: "护肤用品",
    personal_care: "个护用品",
    baby_product: "母婴用品",
    pet_food: "宠物食品",
    food: "食品饮料",
  };
  return labels[productType] || sourceSubcategory || sourceCategory || "其他";
}

function classifyDepartment({ sourceCategory, sourceSubcategory, text, rawText, name, rawName, feature }) {
  if (containsAny(text, ["laut ers", "lauters", "台灯", "落地灯", "吊灯", "壁灯", "灯具", "照明", "led灯泡", "灯泡", "灯线装置", "lamp", "lighting"])) {
    return "lighting";
  }

  if (containsAny(text, ["lillabo", "利乐宝", "玩具", "火车轨道", "积木", "毛绒玩具"])) {
    return "toys";
  }

  if (containsAny(text, ["动感单车", "健身器材", "跑步机", "瑜伽垫", "exercise bike", "fitness equipment"])) {
    return "fitness";
  }

  if (containsAny(text, ["婴儿", "婴童", "幼儿", "新生儿", "和尚服", "蝴蝶衣", "爬服", "baby", "infant", "newborn"])) {
    return "baby";
  }

  if (containsAny(name, ["猫粮", "狗粮", "猫湿粮", "宠物食品", "宠物零食", "猫条"]) || containsAny(text, ["猫粮", "狗粮", "宠物食品", "宠物零食", "猫湿粮"])) {
    return "pet";
  }

  if (containsAny(name, ["护手霜", "护手", "洗发", "沐浴", "洁面", "护肤", "美妆", "润唇", "卸妆", "身体乳", "面膜", "湿敷片膜", "泥膜", "腮红", "化妆水", "精华水", "乳液", "指甲护理油", "指缘", "洗手液", "香皂", "牙膏", "漱口水", "口腔喷雾", "身体磨砂膏", "磨砂膏"]) || containsAny(text, ["护手霜", "护手", "洗发", "沐浴", "洁面", "护肤", "美妆", "润唇", "卸妆", "身体乳"])) {
    return "personal_care";
  }

  if (containsAny(name, ["脆脆面", "零食", "牛肉片", "海苔", "茶饮料", "果冻", "薯片", "薯条", "梅饼", "杏干", "蜜桔干", "西梅干", "樱桃干", "柠檬皮", "曲奇", "虾条", "年轮蛋糕", "牛排脆", "饼干", "果干", "肉脯"]) || containsAny(feature, ["请直接当作零食享用", "浇在热狗上", "扁桃仁为底"])) {
    return "food";
  }

  if (containsAny(name, ["圆珠笔", "笔芯", "口袋笔", "笔袋", "文件夹", "票卡夹", "收藏夹", "替芯", "便签"]) || containsAny(feature, ["画具包"])) {
    return "stationery";
  }

  if (containsAny(text, ["床上用品", "床单", "被子", "羽绒被", "凉被", "被套", "褥垫", "床笠", "枕套"])) {
    return "home_goods";
  }

  if (containsAny(text, ["trofast", "舒法特", "askersund", "阿斯克松", "voxtorp", "沃托普", "enhet", "安纳特", "bergsbo", "伯尔思波", "skogsta", "斯古塔", "släkt", "斯莱克", "komplement", "康普蒙", "pax", "帕克思", "boaxel", "博阿克塞", "brusali", "布鲁萨里", "metod", "米多", "knoxhult", "诺克胡", "godmorgon", "古德莫", "platsa", "普拉萨", "bestå", "贝达", "kallax", "卡莱克"])) {
    return "furniture";
  }

  if (containsAny(name, ["空调", "冰箱", "冰柜", "冰水分配", "洗衣机", "洗烘", "烘干机", "干衣机", "洗碗机", "烤箱", "微波炉", "咖啡机", "吸尘器", "扫地机", "空气净化器", "衣物护理机", "手持风扇", "夹子风扇", "refrigerator", "washer", "dryer", "dishwasher", "air-conditioner", "airconditioner", "side-by-side", "shaver", "toothbrush"])) {
    return "appliance";
  }

  if (containsAny(name, ["手机壳", "保护壳", "保护套", "携带包", "表带", "触控笔", "s pen", "screen protector", "memory card", "microsd", "sd card", "存储卡", "内存卡", "充电器", "数据线", "手机", "smartphone", "iphone", "redmi", "galaxy", "xiaomi", "显示器", "monitor", "电视", "mini led", "qled", "oled", "耳机", "耳塞", "headphone", "buds", "音箱", "音响", "soundbar", "条形音响", "watch", "手表", "手环", "ring", "fit3", "笔记本", "电脑", "laptop", "macbook", "book", "ssd", "固态硬盘", "blu-ray", "dvd", "投影仪"])) {
    return "digital";
  }

  if (containsAny(sourceCategory, ["餐具·厨具", "餐具", "厨具", "收纳用品"])) {
    return "home_goods";
  }

  if (containsAny(name, ["擦拭布", "清洁布", "清洁巾", "保温杯", "焖烧杯", "水杯", "马克杯", "随行杯", "咖啡杯", "保温壶", "水壶", "杯子", "茶壶", "咖啡壶", "面碗", "汤碗", "深碟", "小碟", "浅盘", "椭圆碟", "分格盘", "方钵", "豆皿", "砧板", "菜板", "厨房剪刀", "磨刀器", "制冰器", "保存容器", "食品盒", "便当盒", "调味盒", "沥水篮", "沥水盆", "不锈钢盆", "耐热玻璃盆", "热水盆", "奶锅", "餐勺", "汤勺", "漏勺", "浮沫勺", "茶叉", "搅拌棒", "刮铲", "煎铲", "料理刷", "餐巾", "多用布", "除尘滚轮", "垃圾桶", "化妆盒", "药丸盒", "笔筒", "分装瓶", "分装软管", "化妆包", "双拉链包", "立体网眼袋", "购物袋", "海绵", "清洁刮板", "眼罩", "芳香油", "橡胶手套"])) {
    return "home_goods";
  }

  if (
    containsAny(sourceCategory, [
      "家用电器",
      "空调",
      "电器",
      "air-conditioners",
      "home-appliances",
      "kitchen-appliances",
      "cooking-baking",
      "dishwashers",
      "washers-and-dryers",
      "cleaning-and-care",
      "personal-care/home-appliances",
      "vacuum-cleaners",
      "refrigerators",
    ]) ||
    containsAny(sourceSubcategory, ["空调", "冰箱", "洗衣机", "烘干机", "洗碗机", "烤箱", "咖啡机", "剃须刀", "电动牙刷", "家电"])
  ) {
    return "appliance";
  }

  if (
    containsAny(sourceCategory, [
      "家具",
      "收纳家具",
      "storage furniture",
      "office furniture",
      "solid wood furniture",
      "bedroom furniture",
      "seating",
      "tables",
      "沙发床",
      "实木/成品家具",
    ])
  ) {
    return "furniture";
  }

  if (containsAny(name, ["双肩包", "背包", "书包", "登山包", "斜挎包", "单肩包", "托特包", "腰包", "手提包", "波士顿包", "卡包", "backpack", "裤", "t恤", "短袖", "背心", "衬衫", "罩衫", "吊带衫", "吊带", "毛衣", "针织衫", "训练服", "泳衣", "外套", "大衣", "棉服", "夹克", "冲锋衣", "硬壳", "软壳", "羽绒服", "羽绒外套", "羽绒夹克", "抓绒", "风衣", "防风衣", "防晒衣", "防晒服", "皮肤衣", "裙", "连衣裙", "内衣", "内裤", "文胸", "鞋", "袜", "围巾", "披肩", "口罩", "太阳镜", "眼镜", "发圈"]) || containsWord(rawName, ["women", "womens", "men", "mens"])) {
    return "apparel";
  }

  if (containsAny(name, ["沙发", "床", "床架", "床垫", "书桌", "餐桌", "梳妆台", "按摩椅", "椅", "凳", "chair", "lounge", "bench", "desk", "table", "console", "柜", "架", "收纳", "推车", "trofast", "askersund", "voxtorp", "enhet", "bergsbo"])) {
    return "furniture";
  }

  if (containsAny(name, ["床单", "被套", "被子", "褥垫", "枕套", "靠垫", "餐具", "厨具", "香薰", "扩香", "蜡烛", "衣架", "晾衣架"])) {
    return "home_goods";
  }

  if (
    containsAny(sourceCategory, ["数码", "digital", "monitors", "audio-sound"]) ||
    containsAny(sourceSubcategory, ["手机", "平板", "显示器", "耳机", "音频", "智能手表", "手环", "相机", "数码", "工作站", "主机"])
  ) {
    return "digital";
  }

  if (
    containsAny(sourceCategory, [
      "运动服饰",
      "户外服饰",
      "T恤",
      "外套",
      "裤装",
      "内衣",
      "幼儿服装",
      "新生儿",
      "连衣裙",
      "衬衫",
      "起居系列",
      "配件",
    ]) ||
    containsAny(sourceSubcategory, ["T恤", "裤装", "外套", "背心", "衬衫", "裙装", "内衣", "鞋", "袜", "服装", "泳衣"])
  ) {
    return "apparel";
  }

  // IKEA and model-named home_goods whose feature clearly describes textiles/decor/tableware/organizers
  if (
    containsAny(feature, ["香味烛", "烛光", "遮光帘", "网帘", "窗帘环", "窗帘杆", "地毯", "地垫", "人体工学枕", "这款枕头", "花束", "画框", "图片架", "仙人掌", "植物耐养", "洒水壶", "簸箕", "食品盒", "刀叉", "竹砧板", "茶壶", "大碗", "保鲜袋", "这款冰袋", "这款袋子", "手工编织篮", "黄麻篮", "图案由", "食物保鲜"]) ||
    (containsAny(feature, ["垫套", "垫心"]) && !containsAny(feature, ["沙发", "沙发床", "双人床", "单人床", "躺椅", "转角"]))
  ) {
    return "home_goods";
  }

  if (containsAny(feature, ["空气净化器", "净水", "扫地机", "吸尘器"])) {
    return "appliance";
  }

  if (containsAny(text, [
    "家具",
    "地板",
    "露台",
    "阳台",
    "沙发",
    "沙发床",
    "床垫",
    "床头",
    "床尾",
    "床架",
    "书架",
    "书桌",
    "餐桌",
    "办公桌",
    "茶几",
    "咖啡桌",
    "折叠桌",
    "圆形茶几",
    "一桌四椅",
    "桌面和桌腿",
    "椅子",
    "靠背椅",
    "会议椅",
    "扶手椅",
    "凳子",
    "矮凳",
    "脚凳",
    "衣柜",
    "餐边柜",
    "抽屉柜",
    "展示柜",
    "电视机组合柜",
    "镜柜",
    "高柜",
    "底柜",
    "厨房系列",
    "厨房单元",
    "浴室家具组合",
    "储物组合",
    "储物装置",
    "储物系列",
    "搁架单元",
    "合叶门",
    "柜门",
    "前挡板",
    "前板",
    "操作台面",
    "凉棚",
    "凉亭",
    "långfjäll",
    "trotten",
    "skarsta",
    "ekedalen",
    "lisabo",
    "nordviken",
    "bergmund",
    "eket",
    "bodarp",
    "bodbyn",
    "veddinge",
    "lerhyttan",
    "mehamn",
    "hultarp",
    "kasker",
    "ekbacken",
  ]) || containsAny(sourceSubcategory, ["沙发", "床", "椅凳", "桌子", "柜架"])) {
    return "furniture";
  }

  if (containsAny(text, [
    "裤",
    "t恤",
    "短袖",
    "衬衫",
    "外套",
    "夹克",
    "裙",
    "内衣",
    "鞋",
    "袜",
    "帽",
    "背包",
    "围巾",
    "口罩",
    "太阳镜",
    "眼镜",
    "女式",
    "男式",
  ]) || containsWord(rawText, ["women", "womens", "men", "mens"])) {
    return "apparel";
  }

  if (containsAny(text, [
    "空气净化器",
    "净化器",
    "吸尘器",
    "扫地机",
    "风扇",
    "空调",
    "电动牙刷",
    "剃须刀",
  ])) {
    return "appliance";
  }

  if (containsAny(text, ["碗", "盘", "杯", "筷", "刀叉", "砧板", "锅", "餐具", "厨具", "香薰", "蜡烛", "扩香", "床品", "床上用品", "床单", "被套", "枕套", "褥垫", "被子", "靠垫", "毛巾", "衣架", "晾衣架", "木器护理", "木油", "储物盒", "搁板", "收纳", "拉钮", "水槽塞", "炊具", "bandfisk", "班德菲斯", "vårda", "瓦尔达"])) {
    return "home_goods";
  }

  if (containsAny(text, ["护肤", "美妆", "洁面", "洗发", "沐浴", "润唇", "卸妆", "身体乳", "护手霜", "护手", "牙膏", "漱口水"])) {
    return "personal_care";
  }

  if (containsAny(text, ["零食", "食品", "咖啡", "茶", "饮料", "饼干", "薯片", "果干", "肉脯", "海苔"])) {
    return "food";
  }

  if (containsAny(text, ["宠物", "猫粮", "狗粮", "宠物食品", "宠物零食"])) {
    return "pet";
  }

  if (containsAny(text, ["婴儿", "婴童", "母婴", "宝宝", "儿童用品", "婴儿床"])) {
    return "baby";
  }

  if (containsAny(text, ["文具", "笔袋", "圆珠笔", "文件夹", "票卡夹", "替芯", "便签"])) {
    return "stationery";
  }

  if (containsAny(text, ["手机", "平板电脑", "显示器", "galaxy", "xiaomi", "redmi"])) {
    return "digital";
  }

  if (containsAny(text, ["ikea"])) {
    return "home_goods";
  }

  return "other";
}

function classifyProductType({ department, sourceCategory, sourceSubcategory, text, name, feature, craftsmanship }) {
  const value = `${name} ${sourceCategory}`;
  const sourceValue = `${value} ${sourceSubcategory}`;
  const details = `${value} ${sourceSubcategory} ${feature} ${craftsmanship} ${text}`;

  if (department === "lighting") return "lamp";
  if (department === "toys") return "toy";

  if (department === "digital") {
    if (containsAny(value, ["保护壳", "手机壳", "保护套", "携带包", "表带", "触控笔", "贴膜", "充电器", "数据线", "case", "cover", "stylus", "s pen", "watch band"])) return "digital_accessory";
    if (containsAny(value, ["memory card", "microsd", "sd card", "存储卡", "固态硬盘", "ssd", "硬盘"])) return "storage_device";
    if (containsAny(value, ["电视", "smart tv", "television", "qled", "oled", "mini led", "redmi max", "redmi a pro", "s mini"])) return "television";
    if (containsAny(value, ["路由", "router", "mesh"])) return "network_device";
    if (containsAny(value, ["手机", "smartphone", "iphone", "turbo", "note"]) || /(?:xiaomi|redmi|galaxy)\s*[a-z]?\d/.test(name)) return "phone";
    if (containsAny(value, ["平板", "tablet", "ipad", "pad", "galaxy tab"])) return "tablet";
    if (containsAny(value, ["显示器", "monitor"])) return "monitor";
    if (containsAny(value, ["耳机", "耳塞", "buds", "headphone", "audio", "音频", "音箱", "soundbar", "条形音响"])) return "audio";
    if (containsAny(value, ["智能手表", "手表", "watch", "手环", "ring", "fit3", "眼镜"])) return "wearable";
    if (containsAny(value, ["笔记本", "电脑", "laptop", "macbook", "mac studio", "工作站", "主机", "redmibook", "book"])) return "computer";
    if (containsAny(value, ["智能家庭屏", "智能家居屏", "smart display"])) return "smart_display";
    if (containsAny(value, ["blu-ray", "dvd player", "dvd播放器"])) return "media_player";
    return "other_digital";
  }

  if (department === "apparel") {
    if (containsAny(name, ["双肩包", "背包", "书包", "登山包", "斜挎包", "单肩包", "托特包", "腰包", "手提包", "波士顿包", "卡包", "包袋", "backpack", "tote", "围巾", "披肩", "口罩", "太阳镜", "眼镜", "手套", "帽子", "鸭舌帽", "渔夫帽", "棒球帽", "针织帽", "袜", "短袜", "船袜", "袜子", "发圈", "beanie", "scarf", "sunglasses", "socks"])) return "apparel_accessory";
    if (containsAny(name, ["鞋", "sneaker", "shoe", "靴", "拖鞋"])) return "shoes";
    if (containsAny(name, ["背心", "t恤", "短袖", "半袖", "衬衫", "罩衫", "吊带衫", "吊带", "毛衣", "针织衫", "训练服", "泳衣上装", "上装", "polo", "上衣", "shirt", "tee"])) return "tops";
    if (containsAny(name, ["裤", "pants", "trouser", "jeans", "shorts"])) return "pants";
    if (containsAny(name, ["裙", "dress", "skirt"])) return "dress";
    if (containsAny(name, ["外套", "大衣", "棉服", "夹克", "冲锋衣", "硬壳", "软壳", "羽绒服", "羽绒", "抓绒", "抓绒衣", "风衣", "防风衣", "防晒衣", "防晒服", "防晒皮肤衣", "皮肤衣", "卫衣", "jacket", "coat", "fleece", "softshell", "hardshell"])) return "outerwear";
    if (containsAny(name, ["内衣", "内裤", "文胸", "bra", "睡衣", "家居服"])) return "underwear";
    if (containsAny(sourceValue, ["鞋", "sneaker", "shoe", "靴", "拖鞋"])) return "shoes";
    if (containsAny(sourceValue, ["裤", "pants", "trouser", "jeans", "shorts"])) return "pants";
    if (containsAny(sourceValue, ["裙", "dress", "skirt"])) return "dress";
    if (containsAny(sourceValue, ["外套", "大衣", "棉服", "夹克", "冲锋衣", "硬壳", "软壳", "羽绒服", "羽绒", "抓绒", "抓绒衣", "风衣", "防风衣", "防晒衣", "防晒服", "防晒皮肤衣", "皮肤衣", "卫衣", "jacket", "coat", "fleece", "softshell", "hardshell"])) return "outerwear";
    if (containsAny(sourceValue, ["内衣", "内裤", "文胸", "bra", "睡衣", "家居服"])) return "underwear";
    if (containsAny(sourceValue, ["背心", "马甲", "T恤", "短袖", "半袖", "衬衫", "罩衫", "吊带衫", "吊带", "毛衣", "针织衫", "训练服", "上装", "shirt", "polo", "上衣"])) return "tops";
    if (containsAny(sourceValue, ["帽", "包", "双肩包", "背包", "书包", "登山包", "手套", "围巾", "披肩", "口罩", "太阳镜", "眼镜", "袜", "发圈", "配件", "cap", "bag", "backpack", "accessory", "scarf", "sunglasses", "socks"])) return "apparel_accessory";
    return "other_apparel";
  }

  if (department === "appliance") {
    // Accessory and maintenance products often inherit the parent appliance
    // subcategory from the source feed. The product name is the authority here.
    if (containsAny(name, ["清洁片", "清洁剂", "cleaner", "cleaning tablets", "滤芯", "filter", "replacement", "配件", "accessory", "degreaser", "cloth", "e-cloth", "pizza peel"])) {
      return "other_appliance";
    }
    if (containsAny(sourceValue, ["空调", "air conditioner"])) return "air_conditioner";
    if (containsAny(sourceValue, ["冰箱", "冰水分配", "refrigerator", "fridge", "side-by-side", "freezer"])) return "refrigerator";
    if (containsAny(sourceValue, ["洗衣机", "洗烘", "washer", "dryer", "烘干机"])) return "washer";
    if (containsAny(sourceValue, ["洗碗机", "dishwasher"])) return "dishwasher";
    if (containsAny(sourceValue, ["烤箱", "微波炉", "面包机", "咖啡机", "oven", "microwave", "coffee", "kitchen-appliances", "induction"])) return "kitchen_appliance";
    if (containsAny(sourceValue, ["剃须刀", "电动牙刷", "吹风机", "美容仪", "personal-care", "shaver", "toothbrush"])) return "personal_care";
    if (containsAny(sourceValue, ["吸尘器", "扫地机", "空气净化器", "vacuum", "清洁"]) || containsAny(feature, ["空气净化器", "吸尘器", "扫地机"])) return "cleaning_appliance";
    return "other_appliance";
  }

  if (department === "furniture") {
    const furnitureIdentity = `${name} ${sourceSubcategory}`;
    if (containsAny(furnitureIdentity, ["沙发", "sofa"])) return "sofa";
    if (containsAny(furnitureIdentity, ["床", "bed", "mattress"])) return "bed";
    if (containsAny(furnitureIdentity, ["skogsta", "斯古塔", "按摩椅", "椅", "凳", "chair", "bench"]) || containsAny(sourceCategory, ["seating"])) return "chair";
    if (containsAny(furnitureIdentity, ["桌", "梳妆台", "table", "desk"]) || containsAny(sourceCategory, ["tables", "desks"])) return "table";
    if (containsAny(furnitureIdentity, ["柜", "架", "收纳", "推车", "console", "storage", "shelf", "cabinet"]) || containsAny(sourceCategory, ["storage furniture", "storage", "收纳家具"])) return "storage";
    // IKEA and similar feeds use model names with no product noun. Use an
    // explicit noun in the product description only when it describes the
    // item itself, excluding incidental compatibility/mention text.
    if (containsAny(feature, ["办公椅", "电脑椅", "靠背椅", "会议椅", "扶手椅", "凳子", "矮凳", "脚凳", "椅面", "备用座椅", "变为座椅", "office chair", "desk chair"]) && !containsAny(feature, ["垫套"])) return "chair";
    if (containsAny(feature, ["床架", "床头/床尾板", "这张床", "这款床", "platform bed", "bed frame"]) && !containsAny(feature, ["床架和", "床架等", "床架产品"])) return "bed";
    if (containsAny(feature, ["床垫", "mattress"]) && !containsAny(feature, ["床垫另售", "mattress sold separately"])) return "bed";
    if (containsAny(feature, ["沙发", "sofa"]) && !containsAny(feature, ["垫套"])) return "sofa";
    if (containsAny(feature, ["桌子", "书桌", "办公桌", "餐桌", "茶几", "咖啡桌", "折叠桌", "一桌四椅", "桌面和桌腿", "圆形茶几", "table", "desk"])) return "table";
    if (containsAny(feature, ["收纳柜", "储物柜", "抽屉柜", "餐边柜", "展示柜", "电视机组合柜", "鞋柜", "衣柜", "高柜", "镜柜", "底柜", "书架", "搁架单元", "搁板", "储物组合", "储物装置", "储物系列", "储物方案", "储物空间", "储物盒", "内部收纳件", "壁式储物", "内置收纳", "收纳鞋子", "收纳电线", "厨房系列", "厨房单元", "浴室家具组合", "柜门", "合叶门", "前挡板", "前板", "覆盖条", "trofast", "舒法特", "storage cabinet", "cabinet"])) return "storage";
    return "other_furniture";
  }

  if (department === "home_goods") {
    if (containsAny(details, ["擦拭布", "清洁布", "清洁巾"])) return "home_accessory";
    if (containsAny(details, ["香薰", "蜡烛", "香味烛", "烛光", "芳香油", "扩香", "花瓶", "花束", "植物", "仙人掌", "装饰", "地毯", "地垫", "镜子", "画框", "图片架", "洒水壶", "图案由"])) return "home_decor";
    if (containsAny(sourceValue, ["碗", "盘", "碟", "钵", "杯", "壶", "筷", "勺", "叉", "锅", "砧板", "菜板", "餐具", "厨具"]) || containsAny(details, ["面碗", "汤碗", "大碗", "浅盘", "分格盘", "深碟", "小碟", "椭圆碟", "豆皿", "方钵", "茶杯", "便携杯", "保温杯", "焖烧杯", "水杯", "马克杯", "随行杯", "水壶", "茶壶", "咖啡壶", "刀叉", "餐勺", "汤勺", "漏勺", "浮沫勺", "茶叉", "搅拌棒", "刮铲", "煎铲", "料理刷", "砧板", "菜板", "奶锅", "炊具", "厨具", "餐具", "厨房剪刀", "磨刀器", "制冰器", "沥水篮", "沥水盆", "不锈钢盆", "耐热玻璃盆", "保存容器", "食品盒", "便当盒", "调味盒", "餐巾", "保鲜袋", "橡胶手套", "兼用盖", "盛放饮料", "食物保鲜"])) return "tableware";
    if (containsAny(details, ["床品", "床上用品", "床单", "被套", "被子", "羽绒被", "凉被", "褥垫", "枕套", "枕头", "人体工学枕", "靠垫", "垫套", "座垫", "坐垫", "垫心", "毛巾", "遮光帘", "网帘", "窗帘", "多用布", "眼罩", "睡眠体验", "棉缎"])) return "home_textile";
    if (containsAny(details, ["衣架", "晾衣架", "木器护理", "木油", "收纳", "软盒", "储物箱", "杂物箱", "丝篮", "藤编", "草编篮", "编织篮", "黄麻篮", "储物盒", "储物系列", "储物装置", "搁板", "搁架", "除尘滚轮", "垃圾桶", "化妆盒", "药丸盒", "笔筒", "分装瓶", "分装软管", "化妆包", "双拉链包", "立体网眼袋", "购物袋", "冰袋", "这款袋子", "簸箕", "海绵", "清洁刮板", "窗帘环", "窗帘杆", "热水盆", "拉钮", "把手", "水槽塞", "快捷按钮", "vårda", "瓦尔达"])) return "home_organization";
    if (containsAny(details, ["bandfisk", "班德菲斯"])) return "home_accessory";
    return "other_home_goods";
  }

  if (department === "personal_care") {
    if (containsAny(details, ["护手霜", "护手", "指甲护理油", "指缘"])) return "hand_care";
    if (containsAny(details, ["护肤", "面霜", "乳液", "精华", "洁面", "防晒", "面膜", "湿敷片膜", "泥膜", "化妆水", "腮红", "磨砂膏", "skincare", "moisturizer", "cleanser"])) return "skincare";
    return "personal_care";
  }
  if (department === "fitness") return "exercise_equipment";
  if (department === "food") return "food";
  if (department === "pet") return "pet_food";
  if (department === "baby") return "baby_product";
  if (department === "stationery") return "stationery";

  return "other";
}

function classifyGender(text, rawText = "") {
  if (containsAny(text, ["男童", "女童", "儿童", "婴童", "幼儿", "大童", "小童", "童装"]) || containsWord(rawText, ["baby", "kids"])) return "child";
  if (containsAny(text, ["中性", "男女"]) || containsWord(rawText, ["unisex"])) return "unisex";
  if (containsAny(text, ["女子", "女式", "女士", "女款", "女性", "女装"]) || containsWord(rawText, ["women", "womens"])) return "female";
  if (containsAny(text, ["男子", "男式", "男士", "男款", "男性", "男装"]) || containsWord(rawText, ["men", "mens"])) return "male";
  return null;
}

function extractSizeOptions(text) {
  const values = new Set();
  for (const match of text.matchAll(/\b(?:xxxs|xxs|xs|s|m|l|xl|xxl|xxxl)\b/gi)) values.add(match[0].toUpperCase());
  for (const match of text.matchAll(/\b\d{2,3}(?:cm|厘米|mm|毫米|英寸|寸)\b/gi)) values.add(match[0]);
  return [...values].slice(0, 32);
}

function extractAttributes(text) {
  const attributes = {};
  const screen = text.match(/(\d+(?:\.\d+)?)\s*(?:英寸|寸)/);
  const storage = text.match(/(\d+(?:\.\d+)?)\s*(tb|gb|g)\b/i);
  const capacity = text.match(/(\d+(?:\.\d+)?)\s*((?:升|l|kg|匹))\b/i);
  const dimension = text.match(/\b\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\s*(?:cm|厘米)?\b/i);

  if (screen) attributes.screen_size_inch = Number(screen[1]);
  if (storage) attributes.storage_gb = storage[2].toLowerCase() === "tb" ? Number(storage[1]) * 1024 : Number(storage[1]);
  if (capacity) attributes.capacity_value = `${capacity[1]}${capacity[2]}`;
  if (dimension) attributes.dimensions = dimension[0].replace(/\s+/g, "");

  return attributes;
}

function extractPrice(product) {
  const text = [product.name, product.keywords, product.price_range].flat().join(" ");
  const explicit = [...text.matchAll(/(\d{2,6}(?:\.\d+)?)\s*(?:元|块)(?:起)?/g)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value));

  if (explicit.length) return Math.min(...explicit);

  const cny = stringValue(product.price_range).match(/CNY\s*(\d+(?:\.\d+)?)/i);
  if (!cny) return null;
  const value = Number(cny[1]);
  const numericNameTokens = String(product.name ?? "").match(/\d+(?:\.\d+)?/g) ?? [];
  return numericNameTokens.includes(String(value)) ? null : value;
}

function isSuspiciousCnyPrice(product) {
  return /CNY\s*\d+(?:\.\d+)?/i.test(stringValue(product.price_range)) && extractPrice(product) === null;
}

function countBy(items, getKey) {
  return items.reduce((counts, item) => {
    const key = getKey(item);
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}

function containsAny(value, candidates) {
  const text = normalizeText(value);
  return candidates.some((candidate) => text.includes(normalizeText(candidate)));
}

function containsWord(value, words) {
  const text = String(value ?? "").toLowerCase();
  return words.some((word) => new RegExp(`\\b${word.toLowerCase()}\\b`, "i").test(text));
}

function normalizeText(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, "");
}

function stringValue(value) {
  return typeof value === "string" ? value.trim() : "";
}
