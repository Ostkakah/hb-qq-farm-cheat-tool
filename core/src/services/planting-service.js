const { sendMsgAsync, getUserState, getWsErrorState } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, toLong, toTimeSec, getServerTimeSec, log, logWarn, sleep } = require('../utils/utils');
const { getPlantNameBySeedId, getPlantGrowTime, formatGrowTime, getAllSeeds, getPlantBySeedId, getPlantById, getItemById, isEventSeedId, isFeaturedSeedId } = require('../config/gameConfig');
const { getLandTypeByLevel, FERTILIZER_LAND_TYPE_LABELS } = require('../config/land-types');
const {
  getPlantingStrategy,
  getPlantingLandOverrides,
  getTwoByTwoRegion,
  syncBagSeedPriority,
  getBagSeedFallbackStrategy,
  getPrioritize2x2Crops,
  getPrioritizeGrowthTasks,
  getAuto2x2SyncBuy,
  getPlantSeedPriority,
} = require('../models/store');
const { getPlantRankings } = require('./analytics');
const { getBagSeeds } = require('./warehouse');
const { getShopInfo, buyGoods, getSeedShopId } = require('./farm-api');
const { buildLandMap, getDisplayLandContext } = require('./farm-land-analyzer');
const { runFertilizerByConfig } = require('./farm-fertilizer');
const { removePlant } = require('./farm-api');

const FARM_COLUMNS = 4;
const FARM_ROWS = 6;
let reserved2x2GroupKeys = [];
let last2x2WaitingSignature = '';
const failed2x2Retries = new Map();
// 2x2 预留的开始时间：groupKey → 首次预留的时刻。
// 预留区里已经空着的地会被 1x1 种植器跳过，等不到区域清空就一直空着。
// 超过下面的上限就释放预留，把地还给普通种植（宁可少种 2x2，也别让地空着）。
const reserved2x2Since = new Map();
// 最近一次因等待超时而被释放的 2x2 预留区（调用方用来打日志）
let expired2x2Groups = [];
const TWO_BY_TWO_RETRY_DELAY_MS = 30_000;
// 2x2 预留最长等待（分钟）。0 = 不限制。
const TWO_BY_TWO_RESERVE_MAX_WAIT_MIN = Math.max(
    0,
    Number.parseInt(process.env.FARM_2X2_RESERVE_MAX_WAIT_MIN, 10) || 30,
);
const TWO_BY_TWO_RESERVE_MAX_WAIT_MS = TWO_BY_TWO_RESERVE_MAX_WAIT_MIN * 60 * 1000;
// 同一批种下的普通作物会因请求间隔产生少量成熟时间偏差。
// 这类偏差不应让 2x2 预留区向后排漂移；一分钟内视为同时清空。
const TWO_BY_TWO_CLEAR_TIME_TOLERANCE_SEC = 60;
const TWO_BY_TWO_SYNC_MIN_WAIT_SEC = 90;
const TWO_BY_TWO_SYNC_MAX_WAIT_SEC = 12 * 3600;
const TWO_BY_TWO_SYNC_BUY_DAILY_LIMIT = 30;
const twoByTwoSyncBuyCountByAccount = new Map();

// 牧草种子（牧场动物口粮作物）：不在种子商店（shop 2），而是与头像框/农家装扮
// 同列表挂在饲料商店 shop 4。抓包实证（2026-11-15）：BuyGoods goods_id=2129
// price=20 金币，conds 仅 type=1(等级) param=1，回包 item_id=20040 item_count=1。
const PASTURE_GRASS_SEED_ID = 20040;
const PASTURE_GRASS_SHOP_ID = 4;
const PASTURE_GRASS_GOODS_ID = 2129;
const PASTURE_GRASS_REQUIRED_LEVEL = 1;

/**
 * 查询饲料商店（shop 4）中的牧草种子商品
 * @returns {object|null} goods 原始结构，商店异常或下架时返回 null
 */
async function getPastureGrassGoods() {
  try {
    const shopInfo = await getShopInfo(PASTURE_GRASS_SHOP_ID);
    const goods = (Array.isArray(shopInfo?.goods_list) ? shopInfo.goods_list : [])
      .find(item => toNum(item.id) === PASTURE_GRASS_GOODS_ID);
    return goods || null;
  } catch {
    return null;
  }
}

/**
 * 构造牧草种子的商店候选（供 findBestSeed / getAvailableSeeds 复用）
 * @param {object|null} goods - getPastureGrassGoods 的结果
 * @returns {object|null} 不可购买（未解锁/售罄/等级不足/价格为 0）时返回 null
 */
function buildPastureGrassCandidate(goods, userLevel = 0) {
  if (!goods) return null;
  const limitCount = toNum(goods.limit_count);
  if (limitCount > 0 && toNum(goods.bought_num) >= limitCount) return null;
  const price = toNum(goods.price);
  if (price <= 0) return null;
  const lockedByLevel = userLevel > 0 && userLevel < PASTURE_GRASS_REQUIRED_LEVEL;
  return {
    goods,
    goodsId: toNum(goods.id),
    seedId: PASTURE_GRASS_SEED_ID,
    price,
    requiredLevel: PASTURE_GRASS_REQUIRED_LEVEL,
    locked: !goods.unlocked || lockedByLevel,
    soldOut: limitCount > 0 && toNum(goods.bought_num) >= limitCount,
  };
}

function getSeedGrowSeconds(seedId) {
  const grow = Number(getPlantGrowTime(toNum(seedId)));
  return Number.isFinite(grow) && grow > 0 ? grow : 0;
}

function pickSyncFillSeed(targetRemainSec, bagSeeds, shopCandidates) {
  const bag = (bagSeeds || [])
    .filter(seed => Number(seed?.count) > 0 && Number(seed?.plantSize) === 1)
    .map(seed => ({ ...seed, growSec: getSeedGrowSeconds(seed.seedId), source: 'bag' }))
    .filter(seed => seed.growSec > 0 && seed.growSec <= targetRemainSec)
    .sort((a, b) => b.growSec - a.growSec || a.price - b.price);
  if (bag.length > 0) return bag[0];
  const shop = (shopCandidates || [])
    .filter(seed => seed.growSec > 0 && seed.growSec <= targetRemainSec)
    .sort((a, b) => b.growSec - a.growSec || a.price - b.price);
  return shop[0] || null;
}

async function getSyncFillShopCandidates(userLevel) {
  const seedShopId = await getSeedShopId();
  let shopInfo;
  try { shopInfo = await getShopInfo(seedShopId); } catch { return []; }
  const goodsList = Array.isArray(shopInfo?.goods_list) ? shopInfo.goods_list : [];
  const candidates = [];
  for (const goods of goodsList) {
    if (!goods?.unlocked) continue;
    const seedId = toNum(goods.item_id);
    if (seedId <= 0 || getPlantSizeBySeedId(seedId) !== 1) continue;
    let locked = false;
    for (const cond of (goods.conds || [])) {
      if (toNum(cond.type) === 1 && userLevel < toNum(cond.param)) { locked = true; break; }
    }
    if (locked) continue;
    const limitCount = toNum(goods.limit_count);
    if (limitCount > 0 && toNum(goods.bought_num) >= limitCount) continue;
    const price = toNum(goods.price);
    if (price <= 0) continue;
    const growSec = getSeedGrowSeconds(seedId);
    if (growSec <= 0) continue;
    candidates.push({ source: 'shop', seedId, goodsId: toNum(goods.id), name: getPlantNameBySeedId(seedId), price, growSec });
  }
  return candidates;
}

async function fillWaiting2x2Lands({ reservations, readyKeys, emptySet, lands, userState, accountId, allowBuy }) {
  const waitingGroups = (reservations || []).filter(group => !readyKeys.has(group.key));
  if (waitingGroups.length === 0) return;
  const landMap = buildLandMap(lands);
  const nowSec = getServerTimeSec();
  const userLevel = Number(userState?.level) || 0;
  let bagSeeds = [];
  try { bagSeeds = await getBagSeeds(); } catch { bagSeeds = []; }
  const shopCandidates = allowBuy ? await getSyncFillShopCandidates(userLevel) : [];
  const budgetKey = String(accountId || 'default');
  let buyUsed = twoByTwoSyncBuyCountByAccount.get(budgetKey) || 0;

  for (const group of waitingGroups) {
    const emptyLands = group.landIds.filter(id => emptySet.has(id));
    const occupiedLands = group.landIds.filter(id => !emptySet.has(id));
    if (emptyLands.length === 0 || occupiedLands.length === 0) continue;
    let clearAt = 0;
    for (const landId of occupiedLands) {
      const estimated = getEstimatedLandClearAt(landMap.get(landId), emptySet);
      if (estimated > clearAt) clearAt = estimated;
    }
    if (!clearAt || clearAt === Number.MAX_SAFE_INTEGER) continue;
    const remainSec = clearAt - nowSec;
    if (remainSec < TWO_BY_TWO_SYNC_MIN_WAIT_SEC || remainSec > TWO_BY_TWO_SYNC_MAX_WAIT_SEC) continue;

    for (const landId of emptyLands) {
      if (!emptySet.has(landId)) continue;
      const remainForLand = Math.max(0, clearAt - getServerTimeSec());
      if (remainForLand < TWO_BY_TWO_SYNC_MIN_WAIT_SEC) break;
      let seed = pickSyncFillSeed(remainForLand, bagSeeds, allowBuy ? shopCandidates : []);
      if (!seed) continue;
      if (seed.source === 'shop') {
        if (!allowBuy || buyUsed >= TWO_BY_TWO_SYNC_BUY_DAILY_LIMIT) continue;
        if (Number(seed.price) > Number(userState?.gold || 0)) continue;
        try {
          await buyGoods(seed.goodsId, 1, seed.price);
          userState.gold = Math.max(0, Number(userState.gold || 0) - Number(seed.price));
          buyUsed += 1;
          twoByTwoSyncBuyCountByAccount.set(budgetKey, buyUsed);
          log('购买', `为 2x2 同步购买 ${seed.name || seed.seedId}种子，花费 ${seed.price} 金币`, {
            module: 'farm', event: '2x2同步买种', result: 'ok', seedId: seed.seedId, landId, remainSec: remainForLand,
          });
        } catch (err) {
          logWarn('购买', `2x2 同步买种失败: ${err.message}`, { module: 'farm', event: '2x2同步买种', result: 'error', seedId: seed.seedId, landId });
          continue;
        }
      } else {
        seed.count = Math.max(0, Number(seed.count || 0) - 1);
      }
      try {
        const planted = await plantSeeds(seed.seedId, [landId], { maxPlantCount: 1 });
        if (planted?.planted > 0) {
          emptySet.delete(landId);
          log('种植', `2x2 同步填格 ${seed.name || seed.seedId} → 地块#${landId}，约 ${formatGrowTime(seed.growSec)} 成熟（目标 ${formatGrowTime(remainForLand)}）`, {
            module: 'farm', event: '2x2同步填格', result: 'ok', seedId: seed.seedId, landId, growSec: seed.growSec, remainSec: remainForLand, source: seed.source,
          });
        }
      } catch (err) {
        logWarn('种植', `2x2 同步填格失败: ${err.message}`, { module: 'farm', event: '2x2同步填格', result: 'error', seedId: seed.seedId, landId });
      }
      await sleep(200, 350);
    }
  }
}

// ─── 种植核心 ───

const PLANTING_STRATEGY_LABELS = {
  level: '最高等级作物',
  max_exp: '最大经验/时',
  max_fert_exp: '最大普通肥经验/时',
  max_profit: '最大净利润/时',
  max_fert_profit: '最大普通肥净利润/时',
  bag_priority: '背包种子优先',
  task_priority: '任务作物优先',
  seed_priority: '优先种植指定种子'
};

function getPlantingStrategyLabel(strategy) {
  return PLANTING_STRATEGY_LABELS[strategy] || strategy;
}

function getCurrentAccountId() {
  const userState = getUserState();
  return String((userState && userState.accountId) || process.env.FARM_ACCOUNT_ID || '').trim();
}

/**
 * 构建 地块ID → 土地类型 的映射。
 * 土地类型由地块自身的 level 决定（1 普通 / 2 红 / 3 黑 / 4 金 / 5 紫 / 6 蓝）。
 */
function buildLandTypeMap(lands) {
  const map = new Map();
  for (const land of (Array.isArray(lands) ? lands : [])) {
    const landId = toNum(land && land.id);
    if (!landId) continue;
    const landType = getLandTypeByLevel(land && land.level);
    // 与施肥/展示口径保持一致：等级缺失或越界的土地按普通地处理。
    map.set(landId, landType === 'unknown' ? 'normal' : landType);
  }
  return map;
}

/**
 * 查找指定种子在种子商店中的商品（用于按土地类型指定种子后自动补种）。
 * @returns {Promise<{ goodsId: number, price: number, limit: number } | null>} 可购买商品信息，不可购买时返回 null
 */
async function findShopGoodsBySeedId(seedId, userLevel) {
  const targetSeedId = toNum(seedId);
  if (!targetSeedId) return null;
  if (targetSeedId === PASTURE_GRASS_SEED_ID) {
    const pasture = buildPastureGrassCandidate(await getPastureGrassGoods(), Number(userLevel) || 0);
    return pasture ? { goodsId: pasture.goodsId, price: pasture.price, limit: 0 } : null;
  }
  let shopInfo;
  try {
    const seedShopId = await getSeedShopId();
    shopInfo = await getShopInfo(seedShopId);
  } catch {
    return null;
  }
  const goods = (Array.isArray(shopInfo?.goods_list) ? shopInfo.goods_list : [])
    .find(item => toNum(item.item_id) === targetSeedId && item.unlocked);
  if (!goods) return null;
  for (const cond of (goods.conds || [])) {
    if (toNum(cond.type) === 1 && (Number(userLevel) || 0) < toNum(cond.param)) return null;
  }
  const limitCount = toNum(goods.limit_count);
  const boughtNum = toNum(goods.bought_num);
  if (limitCount > 0 && boughtNum >= limitCount) return null;
  const price = toNum(goods.price);
  if (price <= 0) return null;
  return {
    goodsId: toNum(goods.id),
    price,
    limit: limitCount > 0 ? Math.max(0, limitCount - boughtNum) : 0,
  };
}

/**
 * 在指定地块上种指定种子：背包里已有的先用掉，不足的部分从商店购买补齐。
 * @param {number} seedId - 种子 ID
 * @param {number[]} landIds - 目标地块 ID 列表
 * @param {object} userState - 用户状态（金币、等级）
 * @returns {{ plantedLands: number[], plantedCount: number, occupiedCount: number, failedLandIds: number[] }} 种植结果与未能种植的地块
 */
async function plantSpecificSeedOnLands(seedId, landIds, userState) {
  const targetSeedId = toNum(seedId);
  const failedLandIds = [];
  const result = { plantedLands: [], plantedCount: 0, occupiedCount: 0, failedLandIds };
  if (!targetSeedId || !landIds.length) return result;

  if (getPlantSizeBySeedId(targetSeedId) !== 1) {
    logWarn('种植', `指定种子 ${targetSeedId} 是多格作物，不能用于单格种植`, {
      module: 'farm', event: '种植种子', result: 'skip', seedId: targetSeedId,
    });
    failedLandIds.push(...landIds);
    return result;
  }

  const seedName = getPlantNameBySeedId(targetSeedId);
  let bagCount = 0;
  try {
    const bagSeeds = await getBagSeeds();
    bagCount = Math.max(0, Number(bagSeeds.find(seed => Number(seed.seedId) === targetSeedId)?.count) || 0);
  } catch {
    bagCount = 0;
  }

  let remaining = [...landIds];
  if (bagCount > 0 && remaining.length) {
    const use = Math.min(bagCount, remaining.length);
    const planted = await plantSeeds(targetSeedId, remaining.slice(0, use), { maxPlantCount: use });
    result.plantedLands.push(...planted.plantedLandIds);
    result.plantedCount += planted.planted;
    result.occupiedCount += planted.occupiedLandIds.length > 0 ? planted.occupiedLandIds.length : planted.planted;
    const used = new Set(planted.occupiedLandIds.map(Number));
    remaining = remaining.filter(id => !used.has(Number(id)));
  }

  if (remaining.length) {
    const goods = await findShopGoodsBySeedId(targetSeedId, Number(userState?.level) || 0);
    if (!goods) {
      logWarn('种植', `${seedName || targetSeedId} 无法购买，剩余 ${remaining.length} 块地改用默认策略`, {
        module: 'farm', event: '种植种子', result: 'skip', seedId: targetSeedId,
      });
      failedLandIds.push(...remaining);
      return result;
    }
    const affordable = Math.floor((Number(userState?.gold) || 0) / goods.price);
    const buyCount = Math.min(remaining.length, Math.max(0, affordable), goods.limit || remaining.length);
    if (buyCount <= 0) {
      logWarn('种植', `金币不足，无法补种 ${seedName || targetSeedId}`, {
        module: 'farm', event: '购买种子跳过', result: 'insufficient_gold',
        seedId: targetSeedId, need: remaining.length, current: userState?.gold,
      });
      failedLandIds.push(...remaining);
      return result;
    }
    try {
      const buyResult = await buyGoods(goods.goodsId, buyCount, goods.price);
      let finalSeedId = targetSeedId;
      const item = (buyResult?.get_items || [])[0];
      if (item && toNum(item.id) > 0) finalSeedId = toNum(item.id);
      userState.gold = Math.max(0, (Number(userState?.gold) || 0) - buyCount * goods.price);
      const planted = await plantSeeds(finalSeedId, remaining.slice(0, buyCount), { maxPlantCount: buyCount });
      result.plantedLands.push(...planted.plantedLandIds);
      result.plantedCount += planted.planted;
      result.occupiedCount += planted.occupiedLandIds.length > 0 ? planted.occupiedLandIds.length : planted.planted;
      const used = new Set(planted.occupiedLandIds.map(Number));
      remaining = remaining.filter(id => !used.has(Number(id)));
      log('种植', `已在 ${planted.planted} 块地种植指定种子 ${seedName || finalSeedId}`, {
        module: 'farm', event: '种植种子', result: 'ok', seedId: finalSeedId, count: planted.planted,
      });
    } catch (err) {
      logWarn('种植', `指定种子 ${seedName || targetSeedId} 购买或种植失败: ${err.message}`, {
        module: 'farm', event: '种植种子', result: 'error', seedId: targetSeedId,
      });
    }
  }

  failedLandIds.push(...remaining);
  return result;
}

// ─── 编码/解码 ───

/** 编码种植请求 */
function encodePlantRequest(seedId, landIds) {
  return types.PlantRequest.encode(types.PlantRequest.create({
    items: [{
      seed_id: toLong(seedId),
      land_ids: (landIds || []).map(id => toLong(id)),
    }],
  })).finish();
}

/** 根据种子 ID 获取植物占地大小（用于合并种植） */
function getPlantSizeBySeedId(seedId) {
  const plant = getPlantBySeedId(toNum(seedId));
  return Math.max(1, toNum(plant && plant.size) || 1);
}

function isSeedLockedByLevel(seed, userLevel) {
  const requiredLevel = Number(seed && seed.requiredLevel);
  if (!Number.isFinite(requiredLevel)) return false;
  // 活动植物种子（EventPlants 收录）的 >=200 等级是官方占位值，不参与本地种植等级限制；
  // 普通种子按真实等级判断，官方已把等级上限开放到 280（2026-11 客户端 RoleLevel 表 280 行）。
  if (requiredLevel >= 200 && isEventSeedId(seed && (seed.seedId ?? seed.seed_id))) return false;
  return requiredLevel > Number(userLevel || 0);
}

function isLockedPlantError(error) {
  const message = String(error && error.message || error || '').toLowerCase();
  return /锁定|未解锁|等级不足|level|lock|unlock/.test(message);
}

function groupKey(landIds) {
  return [...landIds].map(Number).sort((a, b) => a - b).join('-');
}

/**
 * 构建所有合法 2x2 组合；协议锚点为左下角。
 * @param {Array} lands - 全农场地块快照
 * @param {object} [options] - { excludedLandIds, regionLandIds }
 *   - excludedLandIds：这些地块不参与 2x2（已按土地类型指定种子的地块）
 *   - regionLandIds：限定区域，只有四块地全部落在区域内的 2x2 才是候选。
 *     传 null 表示不限区域；传空集合表示区域内没有可用地块，一个 2x2 都不种。
 */
function build2x2LandGroups(lands, options = {}) {
  const { excludedLandIds = null, regionLandIds = null } = options || {};
  const unlockedIds = new Set(
    (Array.isArray(lands) ? lands : [])
      .filter(land => land?.unlocked)
      .map(land => toNum(land.id))
      .filter(Boolean)
  );
  const excluded = excludedLandIds instanceof Set
    ? excludedLandIds
    : new Set((Array.isArray(excludedLandIds) ? excludedLandIds : []).map(toNum).filter(Boolean));
  const region = regionLandIds === null || regionLandIds === undefined
    ? null
    : regionLandIds instanceof Set
      ? regionLandIds
      : new Set((Array.isArray(regionLandIds) ? regionLandIds : []).map(toNum).filter(Boolean));
  const groups = [];

  for (let bottomRow = 1; bottomRow < FARM_ROWS; bottomRow++) {
    for (let column = 0; column < FARM_COLUMNS - 1; column++) {
      const masterLandId = bottomRow * FARM_COLUMNS + column + 1;
      const landIds = [
        masterLandId,
        masterLandId + 1,
        masterLandId - FARM_COLUMNS,
        masterLandId - FARM_COLUMNS + 1,
      ];
      if (!landIds.every(id => unlockedIds.has(id))) continue;
      // 已按土地类型指定种子的地块不参与 2x2 预留，避免被四格作物占走。
      if (landIds.some(id => excluded.has(id))) continue;
      // 限定区域时，四块地必须全部在区域内，否则区域外的土地会被种上 2x2。
      if (region !== null && !landIds.every(id => region.has(id))) continue;
      groups.push({
        key: groupKey(landIds),
        masterLandId,
        landIds,
      });
    }
  }
  return groups;
}

function getActive2x2Footprints(lands) {
  return (Array.isArray(lands) ? lands : [])
    .map((land) => {
      const masterLandId = toNum(land?.id);
      const slaves = Array.isArray(land?.slave_land_ids)
        ? land.slave_land_ids.map(toNum).filter(Boolean)
        : [];
      const landIds = [masterLandId, ...slaves].filter(Boolean);
      return slaves.length === 3
        ? { key: groupKey(landIds), landIds: new Set(landIds) }
        : null;
    })
    .filter(Boolean);
}

function overlapsLandIds(left, right) {
  return left.some(id => right.has(id));
}

function selectMaximumNonOverlappingGroups(groups, limit) {
  const candidates = [...groups].sort((a, b) => a.masterLandId - b.masterLandId);
  let best = [];

  function search(index, selected, occupied) {
    if (selected.length > best.length) best = [...selected];
    if (selected.length >= limit || index >= candidates.length) return;
    if (selected.length + candidates.length - index <= best.length) return;

    const group = candidates[index];
    if (!group.landIds.some(id => occupied.has(id))) {
      const nextOccupied = new Set(occupied);
      group.landIds.forEach(id => nextOccupied.add(id));
      search(index + 1, [...selected, group], nextOccupied);
    }
    search(index + 1, selected, occupied);
  }

  search(0, [], new Set());
  return best;
}

function getEstimatedLandClearAt(land, emptySet) {
  const landId = toNum(land?.id);
  if (emptySet.has(landId)) return 0;

  const plant = land?.plant;
  const phases = Array.isArray(plant?.phases) ? plant.phases : [];
  // 不在已确认空地集合内且缺少生长阶段时，不能乐观地当作立即清空。
  if (phases.length === 0) return Number.MAX_SAFE_INTEGER;

  const maturePhase = phases.find(phase => toNum(phase?.phase) === 6);
  const matureAt = toTimeSec(maturePhase?.begin_time);
  if (matureAt <= 0) return Number.MAX_SAFE_INTEGER;

  const plantConfig = getPlantById(toNum(plant.id));
  const currentSeason = Math.max(1, toNum(plant.season) || 1);
  const totalSeasons = Math.max(currentSeason, toNum(plantConfig?.seasons) || currentSeason);
  const remainingSeasons = Math.max(0, totalSeasons - currentSeason);
  const growSeconds = Math.max(0, toNum(getPlantGrowTime(toNum(plant.id))));

  return Math.max(getServerTimeSec(), matureAt) + remainingSeasons * growSeconds;
}

function get2x2GroupMetrics(group, landMap, emptySet, previousReservations) {
  const clearTimes = group.landIds.map(id => getEstimatedLandClearAt(landMap.get(id), emptySet));
  const clearAt = Math.max(...clearTimes);
  const now = getServerTimeSec();
  const lockCost = clearAt >= Number.MAX_SAFE_INTEGER
    ? Number.MAX_SAFE_INTEGER
    : clearTimes.reduce((sum, time) => {
        const normalized = time === 0 ? now : time;
        return Math.min(Number.MAX_SAFE_INTEGER, sum + Math.max(0, clearAt - normalized));
      }, 0);
  return {
    group,
    level: toNum(landMap.get(group.masterLandId)?.level),
    clearAt,
    lockCost,
    waiting: !group.landIds.every(id => emptySet.has(id)),
    reserved: previousReservations.has(group.key),
  };
}

function compareNumberArrays(left, right, direction = 1) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    if (left[index] !== right[index]) return direction * (left[index] - right[index]);
  }
  return 0;
}

function compareClearTimeArrays(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const difference = left[index] - right[index];
    if (Math.abs(difference) > TWO_BY_TWO_CLEAR_TIME_TOLERANCE_SEC) return -difference;
  }
  return 0;
}

/** 返回正数表示 left 方案优于 right。 */
function compare2x2Plans(left, right) {
  const leftLevels = left.map(item => item.level).sort((a, b) => b - a);
  const rightLevels = right.map(item => item.level).sort((a, b) => b - a);
  const levelResult = compareNumberArrays(leftLevels, rightLevels, 1);
  if (levelResult !== 0) return levelResult;

  if (left.length !== right.length) return left.length - right.length;

  const leftClearTimes = left.map(item => item.clearAt).sort((a, b) => a - b);
  const rightClearTimes = right.map(item => item.clearAt).sort((a, b) => a - b);
  const clearResult = compareClearTimeArrays(leftClearTimes, rightClearTimes);
  if (clearResult !== 0) return clearResult;

  const leftLockCost = left.reduce((sum, item) => Math.min(Number.MAX_SAFE_INTEGER, sum + item.lockCost), 0);
  const rightLockCost = right.reduce((sum, item) => Math.min(Number.MAX_SAFE_INTEGER, sum + item.lockCost), 0);
  if (leftLockCost !== rightLockCost) return rightLockCost - leftLockCost;

  const leftReserved = left.filter(item => item.reserved).length;
  const rightReserved = right.filter(item => item.reserved).length;
  if (leftReserved !== rightReserved) return leftReserved - rightReserved;

  const leftIds = left.map(item => item.group.masterLandId).sort((a, b) => a - b);
  const rightIds = right.map(item => item.group.masterLandId).sort((a, b) => a - b);
  return compareNumberArrays(leftIds, rightIds, -1);
}

/**
 * 全局选择互不重叠的 2x2 区域。左下锚点品级最高优先，同品级再减少等待与锁地浪费；
 * 已完全空闲的区域可以选择多组，需要等待清空的区域最多预留一组。
 */
function select2x2Reservations(groups, emptyLandIds, desiredCount, lands) {
  const emptySet = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const landMap = buildLandMap(lands);
  const activeFootprints = getActive2x2Footprints(lands);
  const candidates = (groups || []).filter((group) => {
    return !activeFootprints.some(
      footprint => overlapsLandIds(group.landIds, footprint.landIds)
    );
  });
  const previousReservations = new Set(reserved2x2GroupKeys);
  const metrics = candidates.map(group => get2x2GroupMetrics(
    group,
    landMap,
    emptySet,
    previousReservations,
  ));
  const limit = Math.max(0, Math.min(toNum(desiredCount), metrics.length));
  let best = [];

  function search(index, chosen, occupied, waitingCount) {
    if (compare2x2Plans(chosen, best) > 0) best = [...chosen];
    if (index >= metrics.length || chosen.length >= limit) return;

    const item = metrics[index];
    if ((!item.waiting || waitingCount === 0)
      && !item.group.landIds.some(id => occupied.has(id))) {
      const nextOccupied = new Set(occupied);
      item.group.landIds.forEach(id => nextOccupied.add(id));
      search(index + 1, [...chosen, item], nextOccupied, waitingCount + (item.waiting ? 1 : 0));
    }
    search(index + 1, chosen, occupied, waitingCount);
  }

  search(0, [], new Set(), 0);
  const selected = best.map(item => item.group);

  // 预留超时未清空 → 释放，把这些地还给普通种植。
  // 预留区里已经空着的地会被 1x1 种植器跳过；没有上限的话，区域迟迟腾不出来时
  // 那 1~2 块地会一直空着（实测最长能空好几个小时）。
  const now = Date.now();
  const expired = [];
  const kept = [];
  for (const group of selected) {
    if (group.landIds.every(id => emptySet.has(id))) { kept.push(group); continue; }
    const since = reserved2x2Since.get(group.key) || 0;
    if (TWO_BY_TWO_RESERVE_MAX_WAIT_MS > 0 && since > 0 && now - since > TWO_BY_TWO_RESERVE_MAX_WAIT_MS) {
      expired.push(group);
      continue;
    }
    if (!since) reserved2x2Since.set(group.key, now);
    kept.push(group);
  }
  reserved2x2GroupKeys = kept
    .filter(group => !group.landIds.every(id => emptySet.has(id)))
    .map(group => group.key);
  for (const key of [...reserved2x2Since.keys()]) {
    if (!reserved2x2GroupKeys.includes(key)) reserved2x2Since.delete(key);
  }
  expired2x2Groups = expired;
  return kept;
}

function expandRemoved2x2Lands(emptyLandIds, removedLandIds, lands) {
  const result = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const landMap = buildLandMap(lands);
  for (const rawId of removedLandIds || []) {
    const landId = toNum(rawId);
    if (!landId) continue;
    result.add(landId);
    const land = landMap.get(landId);
    for (const slaveId of land?.slave_land_ids || []) {
      const id = toNum(slaveId);
      if (id) result.add(id);
    }
  }
  return [...result];
}

async function plant2x2Seed(seedId, group) {
  const payload = encodePlantRequest(seedId, group.landIds);
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', payload);
  const reply = types.PlantReply.decode(body);
  const landMap = buildLandMap(reply?.land || []);
  const master = landMap.get(group.masterLandId);
  const actualSlaves = new Set(
    (master?.slave_land_ids || []).map(toNum).filter(Boolean)
  );
  const expectedSlaves = group.landIds.filter(id => id !== group.masterLandId);
  const linked = expectedSlaves.every((id) => {
    return actualSlaves.has(id) && toNum(landMap.get(id)?.master_land_id) === group.masterLandId;
  });
  if (!master || toNum(master.land_size) !== 2 || !linked) {
    throw new Error(`服务器未确认 2x2 土地关联: ${group.landIds.join(',')}`);
  }
  return {
    masterLandId: group.masterLandId,
    occupiedLandIds: [...group.landIds],
  };
}

async function plantPrioritized2x2Crops(emptyLandIds, lands, accountId, options = {}) {
  const { excludedLandIds = null } = options || {};
  // 2x2 优先种植的开关有两个来源：全局「优先 2×2 作物」开关，或限定区域。
  // 区域配置同时收窄范围：限定区域后，只有四块地全部落在区域内的 2x2 才是候选，
  // 区域外的土地永不种 2x2；区域为空则一个 2x2 都不种。
  const region = getTwoByTwoRegion(accountId);
  const globalEnabled = getPrioritize2x2Crops(accountId);
  if (!globalEnabled && !region.enabled) {
    reserved2x2GroupKeys = [];
    reserved2x2Since.clear();
    expired2x2Groups = [];
    last2x2WaitingSignature = '';
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }
  const regionLandIds = region.enabled ? new Set(region.landIds) : null;

  let bagSeeds;
  try {
    bagSeeds = await getBagSeeds();
  } catch (err) {
    logWarn('种植', `读取四格种子失败，继续普通种植: ${err.message}`, {
      module: 'farm',
      event: '读取2x2种子',
      result: 'error',
    });
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }
  // 背包种子不看种植等级：活动/礼包获得的高等级种子官方允许直接种植，
  // 等级锁只约束商店购买；若服务端仍拒绝，按锁定错误跳过（isLockedPlantError 兜底）。
  const syncedPriority = syncBagSeedPriority(accountId, bagSeeds, { persist: false });
  const excludedSet = new Set(syncedPriority.excluded || []);
  const sortedSize2Seeds = sortBagSeedsForPlanting(
    syncedPriority.seeds.filter(seed => (Number(seed.plantSize) || 1) === 2 && !excludedSet.has(seed.seedId)),
    syncedPriority.priority
  ).map(seed => ({ ...seed, count: Number(seed.count) || 0 }));
  const size2Seeds = sortedSize2Seeds;

  const totalSeedCount = size2Seeds.reduce((sum, seed) => sum + seed.count, 0);
  if (totalSeedCount <= 0) {
    reserved2x2GroupKeys = [];
    reserved2x2Since.clear();
    expired2x2Groups = [];
    last2x2WaitingSignature = '';
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }

  const groups = build2x2LandGroups(lands, { excludedLandIds, regionLandIds });
  expired2x2Groups = [];
  const reservations = select2x2Reservations(
    groups,
    emptyLandIds,
    Math.min(totalSeedCount, groups.length),
    lands
  );
  if (expired2x2Groups.length > 0) {
    log('种植', `2x2 预留等待超过 ${TWO_BY_TWO_RESERVE_MAX_WAIT_MIN} 分钟仍未清空，释放地块改种普通作物: ${expired2x2Groups.map(group => group.landIds.join(',')).join(' | ')}`, {
      module: 'farm', event: '预留2x2土地', result: 'expired',
      groups: expired2x2Groups.map(group => group.landIds.join(',')),
      waitMinutes: TWO_BY_TWO_RESERVE_MAX_WAIT_MIN,
    });
  }
  const reservedLandIdSet = new Set(reservations.flatMap(group => group.landIds));
  const emptySet = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const readyGroups = reservations.filter(group => group.landIds.every(id => emptySet.has(id)));
  const plantedMasterIds = [];
  let occupiedCount = 0;

  function release2x2Reservation(group) {
    for (const landId of group.landIds) reservedLandIdSet.delete(landId);
  }

  function hasRetryBlocked2x2Seed(group) {
    const now = Date.now();
    return size2Seeds.some((seed) => {
      if (Number(seed.count || 0) <= 0) return false;
      const retryKey = `${group.key}:${seed.seedId}`;
      const retryAt = failed2x2Retries.get(retryKey) || 0;
      return retryAt > now;
    });
  }

  function pickNext2x2Seed(group) {
    const now = Date.now();
    return size2Seeds.find((seed) => {
      if (Number(seed.count || 0) <= 0) return false;
      const retryKey = `${group.key}:${seed.seedId}`;
      const retryAt = failed2x2Retries.get(retryKey) || 0;
      return retryAt <= now;
    }) || null;
  }

  for (const group of readyGroups) {
    let seed = pickNext2x2Seed(group);
    if (!seed && !hasRetryBlocked2x2Seed(group)) {
      release2x2Reservation(group);
      continue;
    }

    while (seed) {
      const retryKey = `${group.key}:${seed.seedId}`;
      try {
        const result = await plant2x2Seed(seed.seedId, group);
        failed2x2Retries.delete(retryKey);
        seed.count -= 1;
        plantedMasterIds.push(result.masterLandId);
        occupiedCount += result.occupiedLandIds.length;
        result.occupiedLandIds.forEach(id => emptySet.delete(id));
        log('种植', `已优先种植 2x2 作物 ${seed.name}，主地块#${result.masterLandId}，占地 ${result.occupiedLandIds.join(',')}`, {
          module: 'farm',
          event: '种植2x2作物',
          result: 'ok',
          seedId: seed.seedId,
          masterLandId: result.masterLandId,
          landIds: result.occupiedLandIds,
        });
        break;
      } catch (err) {
        if (isLockedPlantError(err)) {
          seed.count = 0;
          failed2x2Retries.delete(retryKey);
          const nextSeed = pickNext2x2Seed(group);
          logWarn('种植', nextSeed
            ? `2x2 作物 ${seed.name} 当前不可种植，已切换其他 2x2 作物: ${err.message}`
            : `2x2 作物 ${seed.name} 当前不可种植，且没有其他可切换的 2x2 作物: ${err.message}`, {
            module: 'farm',
            event: '种植2x2作物',
            result: 'seed_locked',
            seedId: seed.seedId,
            landIds: group.landIds,
          });
          if (!nextSeed && !hasRetryBlocked2x2Seed(group))
            release2x2Reservation(group);
          seed = nextSeed;
          continue;
        }

        failed2x2Retries.set(retryKey, Date.now() + TWO_BY_TWO_RETRY_DELAY_MS);
        logWarn('种植', `2x2 作物 ${seed.name} 种植失败: ${err.message}`, {
          module: 'farm',
          event: '种植2x2作物',
          result: 'error',
          seedId: seed.seedId,
          landIds: group.landIds,
        });
        break;
      }
    }
    await sleep(200, 400);
  }

  // L3：预留区有空格时，用短周期 1x1 填格（可自动买种），减少闲置
  if (getAuto2x2SyncBuy(accountId)) {
    await fillWaiting2x2Lands({
      reservations,
      readyKeys: new Set(readyGroups.map(group => group.key)),
      emptySet,
      lands,
      userState,
      accountId,
      allowBuy: true,
    });
  }

  if (reservations.length > readyGroups.length) {
    const readyKeys = new Set(readyGroups.map(group => group.key));
    const waiting = reservations
      .filter(group => !readyKeys.has(group.key))
      .map(group => group.landIds.join(','));
    const waitingSignature = waiting.join('|');
    if (waiting.length > 0 && waitingSignature !== last2x2WaitingSignature) {
      log('种植', `已为 2x2 作物预留土地，等待区域清空: ${waiting.join(' | ')}`, {
        module: 'farm',
        event: '预留2x2土地',
        result: 'waiting',
        groups: waiting,
      });
    }
    last2x2WaitingSignature = waitingSignature;
  } else {
    last2x2WaitingSignature = '';
  }

  return {
    reservedLandIds: [...reservedLandIdSet],
    plantedMasterIds,
    plantedCount: plantedMasterIds.length,
    occupiedCount
  };
}

// ─── 种植核心 ───

/**
 * 在指定地块种植指定种子
 * @param {number} seedId - 种子 ID
 * @param {number[]} landIds - 地块 ID 列表
 * @param {object} options - { maxPlantCount }
 * @returns {{ planted, plantedLandIds, occupiedLandIds }} 种植结果
 */
async function plantSeeds(seedId, landIds, options = {}) {
  let planted = 0;
  const plantedLandIds = [];
  const occupiedSet = new Set();
  const maxPlantCount = Math.max(1, toNum(options.maxPlantCount) || 1) || Number.POSITIVE_INFINITY;
  const remainingLandIds = new Set(
    (Array.isArray(landIds) ? landIds : []).map(id => toNum(id)).filter(Boolean)
  );

  for (const rawLandId of landIds) {
    const landId = toNum(rawLandId);
    if (!landId || !remainingLandIds.has(landId)) continue;
    if (planted >= maxPlantCount) break;

    try {
      const payload = encodePlantRequest(seedId, [landId]);
      const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', payload);
      const reply = types.PlantReply.decode(body);
      const replyLands = Array.isArray(reply && reply.land) ? reply.land : [];
      const landMap = buildLandMap(replyLands);
      const tempLand = landMap.get(landId) || { id: landId };
      const displayCtx = getDisplayLandContext(tempLand, landMap);
      const occupiedIds = displayCtx.occupiedLandIds.length > 1
        ? displayCtx.occupiedLandIds
        : [landId];

      planted++;
      plantedLandIds.push(displayCtx.masterLandId || landId);

      for (const occId of occupiedIds) {
        occupiedSet.add(occId);
        remainingLandIds.delete(occId);
      }
    } catch (err) {
      logWarn('种植', `土地#${landId} 失败: ${err.message}`);
    }
    // 多地种植时加间隔
    if (landIds.length > 1) await sleep(200, 400);
  }

  return {
    planted,
    plantedLandIds,
    occupiedLandIds: [...occupiedSet]
  };
}

// ─── 背包种子种植 ───

/**
 * 按背包优先级排序背包种子
 *
 * 排序层级（从高到低）：
 *   1. 活动重点种子（蜜薯 20307）—— 背包里有就先种它
 *   2. 用户自定义的优先清单
 *   3. 品质：黄(4) > 紫(3) > 蓝(2) > 普通(1)
 *   4. 需求等级、种子 ID
 *
 * 蜜薯没有就退回旧逻辑（优先清单 → 品质排序），行为不变。
 *
 * @param {Array} bagSeeds - 背包种子列表
 * @param {Array} priorityList - 优先级种子 ID 列表
 */
function sortBagSeedsForPlanting(bagSeeds, priorityList) {
  const priorityMap = new Map();
  const priorities = Array.isArray(priorityList) ? priorityList : [];
  priorities.forEach((seedId, index) => {
    const num = Number(seedId);
    if (num > 0) priorityMap.set(num, index);
  });

  return [...(Array.isArray(bagSeeds) ? bagSeeds : [])].sort((a, b) => {
    // 活动重点种子（蜜薯）永远排最前
    const featuredA = isFeaturedSeedId(a.seedId) ? 1 : 0;
    const featuredB = isFeaturedSeedId(b.seedId) ? 1 : 0;
    if (featuredA !== featuredB) return featuredB - featuredA;

    const priorityA = priorityMap.has(a.seedId) ? priorityMap.get(a.seedId) : Number.MAX_SAFE_INTEGER;
    const priorityB = priorityMap.has(b.seedId) ? priorityMap.get(b.seedId) : Number.MAX_SAFE_INTEGER;
    if (priorityA !== priorityB) return priorityA - priorityB;

    // 品质优先：黄(4) > 紫(3) > 蓝(2) > 普通(1)。
    // 用户自定义的优先清单仍然最优先，这里只在其之后按品质排。
    const rarityA = Number(a.rarity || 0);
    const rarityB = Number(b.rarity || 0);
    if (rarityA !== rarityB) return rarityB - rarityA;

    const levelA = Number(a.requiredLevel || 0);
    const levelB = Number(b.requiredLevel || 0);
    if (levelA !== levelB) return levelB - levelA;

    return Number(a.seedId || 0) - Number(b.seedId || 0);
  });
}

/**
 * 使用背包种子种植（bag_priority 策略）
 * @param {number[]} emptyLandIds - 空地 ID 列表
 */
async function plantFromBagSeeds(emptyLandIds, accountId = getCurrentAccountId()) {
  const landIds = (Array.isArray(emptyLandIds) ? emptyLandIds : [])
    .map(id => Number(id))
    .filter(id => id > 0);

  if (landIds.length === 0) {
    return {
      remainingLandIds: [], fallbackAllowed: false,
      plantedLandIds: [], totalPlanted: 0, occupiedCount: 0
    };
  }

  const bagSeeds = await getBagSeeds();
  const allSeeds = Array.isArray(bagSeeds) ? bagSeeds : [];
  const syncedPriority = syncBagSeedPriority(accountId, allSeeds, { persist: false });
  if (syncedPriority.changed && typeof process.send === 'function') {
    try {
      process.send({
        type: 'bag_seed_priority_sync',
        priority: syncedPriority.priority,
        knownIds: syncedPriority.knownIds,
      });
    } catch { }
  }
  const seedPriority = syncedPriority.priority;
  const excludedSet = new Set(syncedPriority.excluded || []);

  // The synchronized list is the same order shown in the settings page.
  // 1x1 planter only consumes single-cell seeds; 2x2 crops are reserved by
  // plantPrioritized2x2Crops. Excluded (removed) seeds never plant.
  const availableSeeds = sortBagSeedsForPlanting(
    syncedPriority.seeds.filter(seed => (Number(seed.plantSize) || 1) === 1 && !excludedSet.has(seed.seedId)),
    seedPriority
  );

  if (availableSeeds.length === 0) {
    const hasAnySeeds = allSeeds.some(s => Number(s && s.count) > 0);
    log('种植', hasAnySeeds
      ? '背包中没有可用的 1x1 种子，准备按第二优先策略补种'
      : '背包种子已用完，准备按第二优先策略补种', {
      module: 'farm', event: '种植种子', result: 'fallback_ready', strategy: 'bag_priority'
    });
    return {
      remainingLandIds: landIds, fallbackAllowed: true,
      plantedLandIds: [], totalPlanted: 0, occupiedCount: 0
    };
  }

  let remainingIds = [...landIds];
  let fallbackAllowed = true;
  let totalPlanted = 0;
  let totalOccupied = 0;
  const allPlantedIds = [];
  const batches = [];

  for (const seed of availableSeeds) {
    if (remainingIds.length === 0) break;

    const maxCount = Math.min(
      Number(seed.count || 0),
      remainingIds.length
    );
    if (maxCount <= 0) continue;

    const plantResult = await plantSeeds(seed.seedId, remainingIds, { maxPlantCount: maxCount });
    const occupiedIds = (Array.isArray(plantResult.occupiedLandIds) ? plantResult.occupiedLandIds : [])
      .map(Number).filter(id => id > 0);
    const plantedIds = (Array.isArray(plantResult.plantedLandIds) ? plantResult.plantedLandIds : [])
      .map(Number).filter(id => id > 0);

    if (plantResult.planted > 0) {
      totalPlanted += plantResult.planted;
      totalOccupied += occupiedIds.length > 0 ? occupiedIds.length : plantResult.planted;
      allPlantedIds.push(...plantedIds);
      remainingIds = remainingIds.filter(id => !occupiedIds.includes(id));
      batches.push(`${seed.name  }x${  plantResult.planted}`);
    }

    // 如果实际种植数少于请求数，避免误购商店种子
    if (plantResult.planted < maxCount && remainingIds.length > 0) {
      fallbackAllowed = false;
      logWarn('种植', `背包种子 ${seed.name} 实际种植 ${plantResult.planted}/${maxCount}，为避免误购商店种子，本轮不执行第二优先策略`, {
        module: 'farm', event: '种植种子', result: 'partial_bag_failure',
        seedId: seed.seedId, requested: maxCount, planted: plantResult.planted
      });
    }
  }

  if (batches.length > 0) {
    log('种植', `已按背包优先策略种植: ${batches.join('，')}`, {
      module: 'farm', event: '种植种子', result: 'ok',
      strategy: 'bag_priority', count: totalPlanted
    });
  }

  return {
    remainingLandIds: remainingIds,
    fallbackAllowed,
    plantedLandIds: [...new Set(allPlantedIds)],
    totalPlanted,
    occupiedCount: totalOccupied
  };
}

// ─── 商店购买种植 ───

/**
 * 根据种植策略查找最佳种子
 * @param {string} overrideStrategy - 覆盖策略（可选）
 */
async function findBestSeed(overrideStrategy, accountId = getCurrentAccountId()) {
  const seedShopId = await getSeedShopId();
  let shopInfo;
  try {
    shopInfo = await getShopInfo(seedShopId);
  } catch (err) {
    logWarn('商店', `查询种子商店失败: ${err.message}，使用本地备选列表`);
    // 回退到本地种子数据
    return await findBestSeedFromLocal(overrideStrategy, accountId);
  }
  if (!shopInfo.goods_list || shopInfo.goods_list.length === 0) {
    logWarn('商店', '种子商店无商品');
    return null;
  }

  const userState = getUserState();
  const candidates = [];

  // 筛选可购买的种子
  for (const goods of shopInfo.goods_list) {
    if (!goods.unlocked) continue;

    let requiredLevel = 0;
    const conds = goods.conds || [];
    for (const cond of conds) {
      if (toNum(cond.type) === 1) {
        requiredLevel = toNum(cond.param);
        if (userState.level < requiredLevel) { requiredLevel = -1; break; }
      }
    }
    if (requiredLevel === -1) continue;

    // 检查限购
    const limitCount = toNum(goods.limit_count);
    const boughtNum = toNum(goods.bought_num);
    if (limitCount > 0 && boughtNum >= limitCount) continue;

    const seedId = toNum(goods.item_id);
    if (getPlantSizeBySeedId(seedId) !== 1) continue;
    candidates.push({
      goods, goodsId: toNum(goods.id), seedId,
      price: toNum(goods.price), requiredLevel
    });
  }

  if (candidates.length === 0) {
    logWarn('商店', '没有可购买的种子');
    return null;
  }

  const strategy = overrideStrategy || getPlantingStrategy(accountId);

  // 最贵策略：背包里实在没有种子可种时，到商店买最贵的作物来种。
  // 直接按商店价格降序，不走排行榜（排行榜是按经验/产值算的）。
  if (strategy === 'max_price') {
    return [...candidates].sort((a, b) => b.price - a.price)[0];
  }

  const rankingStrategies = {
    max_exp: 'exp',
    max_fert_exp: 'fert',
    max_profit: 'profit',
    max_fert_profit: 'fert_profit'
  };

  const rankingType = rankingStrategies[strategy];

  // 使用排行榜策略
  if (rankingType) {
    try {
      const rankings = getPlantRankings(rankingType);
      const candidateMap = new Map(candidates.map(c => [c.seedId, c]));
      for (const rank of rankings) {
        const seedId = Number(rank && rank.seedId) || 0;
        if (seedId <= 0) continue;

        const level = Number(rank && rank.level);
        if (Number.isFinite(level) && level > userState.level) continue;

        const match = candidateMap.get(seedId);
        if (match) return match;
      }
      logWarn('商店', `策略 ${strategy} 未找到可购买作物，回退最高等级`);
    } catch (err) {
      logWarn('商店', `策略 ${strategy} 计算失败: ${err.message}，回退最高等级`);
    }
    // 回退：按所需等级降序
    return candidates.sort((a, b) => b.requiredLevel - a.requiredLevel)[0];
  }

  // seed_priority 策略：优先种植指定种子
  if (strategy === 'seed_priority') {
    const prioritySeedId = getPlantSeedPriority(accountId);
    if (prioritySeedId) {
      const match = candidates.find(c => c.seedId === prioritySeedId);
      if (match) return match;
      // 牧草种子挂在饲料商店（shop 4），不在种子商店候选里，单独兜底
      if (prioritySeedId === PASTURE_GRASS_SEED_ID) {
        const pasture = buildPastureGrassCandidate(
          await getPastureGrassGoods(),
          Number(userState?.level) || 0
        );
        if (pasture) return pasture;
      }
      logWarn('商店', `优先种子 ${prioritySeedId} 不可购买，回退最高等级`);
    }
  }

  candidates.sort((a, b) => b.requiredLevel - a.requiredLevel);

  return candidates[0];
}

/**
 * 从背包库存中查找最佳种子（商店不可用时的回退）
 */
async function findBestSeedFromLocal(overrideStrategy, accountId = getCurrentAccountId()) {
  const userState = getUserState();
  const allSeeds = getAllSeeds();
  if (!allSeeds || allSeeds.length === 0) return null;

  let bagSeeds = [];
  try {
    bagSeeds = await getBagSeeds();
  } catch (err) {
    logWarn('商店', `商店不可用且读取背包种子失败: ${err.message}，已跳过本轮自动种植`);
    return null;
  }

  const ownedSeedMap = new Map(
    (Array.isArray(bagSeeds) ? bagSeeds : [])
      .filter(seed => Number(seed && seed.count) > 0)
      .map(seed => [Number(seed.seedId), seed])
  );

  if (ownedSeedMap.size === 0) {
    logWarn('商店', '商店不可用且背包中没有可种植的种子，已跳过本轮自动种植');
    return null;
  }

  const availableSeeds = allSeeds.reduce((list, seed) => {
    const seedId = Number(seed && seed.seedId) || 0;
    if (seedId <= 0 || !ownedSeedMap.has(seedId)) return list;
    if (getPlantSizeBySeedId(seedId) !== 1) return list;

    const owned = ownedSeedMap.get(seedId);
    list.push({
      ...seed,
      count: Math.max(0, Number(owned && owned.count) || 0),
    });
    return list;
  }, []);

  if (availableSeeds.length === 0) {
    logWarn('商店', '商店不可用且本地种子库与背包库存未匹配到可种植种子，已跳过本轮自动种植');
    return null;
  }

  const strategy = overrideStrategy || getPlantingStrategy(accountId);

  const rankingStrategies = {
    max_exp: 'exp',
    max_fert_exp: 'fert',
    max_profit: 'profit',
    max_fert_profit: 'fert_profit'
  };

  const rankingType = rankingStrategies[strategy];
  if (rankingType) {
    try {
      const rankings = getPlantRankings(rankingType);
      for (const rank of rankings) {
        const seedId = Number(rank && rank.seedId) || 0;
        if (seedId <= 0) continue;
        const level = Number(rank && rank.level);
        if (Number.isFinite(level) && level > userState.level) continue;
        const match = availableSeeds.find(s => s.seedId === seedId);
        if (match && match.requiredLevel <= userState.level) return match;
      }
    } catch { /* fall through */ }
  }

  // seed_priority 策略：优先种植指定种子
  if (strategy === 'seed_priority') {
    const prioritySeedId = getPlantSeedPriority(accountId);
    if (prioritySeedId) {
      const match = availableSeeds.find(s => s.seedId === prioritySeedId && s.requiredLevel <= userState.level);
      if (match) return match;
      logWarn('本地', `优先种子 ${prioritySeedId} 不可用，回退最高等级`);
    }
  }

  // 回退策略：按等级降序，选当前等级以下最高等级种子
  const candidates = availableSeeds.filter(s => s.requiredLevel <= userState.level);
  candidates.sort((a, b) => b.requiredLevel - a.requiredLevel);
  return candidates[0] || null;
}

/**
 * 获取所有可用种子列表（供前端展示）
 */
async function getAvailableSeeds() {
  const seedShopId = await getSeedShopId();
  const userState = getUserState();
  let seeds = [];

  try {
    const shopInfo = await getShopInfo(seedShopId);
    if (shopInfo.goods_list) {
      for (const goods of shopInfo.goods_list) {
        let requiredLevel = 0;
        for (const cond of (goods.conds || [])) {
          if (toNum(cond.type) === 1) requiredLevel = toNum(cond.param);
        }
        const limitCount = toNum(goods.limit_count);
        const boughtNum = toNum(goods.bought_num);
        const soldOut = limitCount > 0 && boughtNum >= limitCount;

        seeds.push({
          seedId: toNum(goods.item_id),
          goodsId: toNum(goods.id),
          name: getPlantNameBySeedId(toNum(goods.item_id)),
          price: toNum(goods.price),
          // 品质：黄(4) > 紫(3) > 蓝(2) > 普通(1)，前端预览与选种排序都用它
          rarity: Math.max(0, Number(getItemById(toNum(goods.item_id))?.rarity) || 0),
          requiredLevel,
          locked: !goods.unlocked || userState.level < requiredLevel,
          soldOut
        });
      }
    }
  } catch (err) {
    const wsError = getWsErrorState();
    if (!wsError || Number(wsError.code) !== 400) {
      logWarn('商店', `获取商店失败: ${err.message}，使用本地备选列表`);
    }
  }

  // 牧草种子挂在饲料商店（shop 4），补进列表供"优先种植种子"下拉选择
  if (!seeds.some(s => s.seedId === PASTURE_GRASS_SEED_ID)) {
    const pasture = buildPastureGrassCandidate(
      await getPastureGrassGoods(),
      Number(userState?.level) || 0
    );
    if (pasture) {
      seeds.push({
        seedId: pasture.seedId,
        goodsId: pasture.goodsId,
        name: '牧草种子',
        price: pasture.price,
        requiredLevel: pasture.requiredLevel,
        locked: pasture.locked,
        soldOut: pasture.soldOut
      });
    }
  }

  // 商店不可用时回退到本地种子库
  if (seeds.length === 0) {
    const allSeeds = getAllSeeds();
    seeds = allSeeds.map(s => ({
      ...s, goodsId: 0, price: null,
      unknownMeta: true, locked: false, soldOut: false
    }));
  }

  return seeds.sort((a, b) => {
    const levelA = a.requiredLevel ?? 999;
    const levelB = b.requiredLevel ?? 999;
    return levelA - levelB;
  });
}

/**
 * 自动在空地上种植（主入口）
 * @param {number[]} deadLandIds - 枯死地块（需先铲除）
 * @param {number[]} emptyLandIds - 空地
 */
async function autoPlantEmptyLands(deadLandIds, emptyLandIds, lands = []) {
  let allEmptyLands = [...emptyLandIds];
  const userState = getUserState();
  const accountId = getCurrentAccountId();
  const result = {
    plantedLands: [],
    plantedCount: 0,
    occupiedCount: 0,
    removedCount: 0,
    reservedLandIds: []
  };

  // 铲除枯死作物
  if (deadLandIds.length > 0) {
    try {
      await removePlant(deadLandIds);
      log('铲除', `已铲除 ${deadLandIds.length} 块 (${deadLandIds.join(',')})`, {
        module: 'farm', event: '铲除植物', result: 'ok', count: deadLandIds.length
      });
      result.removedCount += deadLandIds.length;
      allEmptyLands.push(...deadLandIds);
    } catch (err) {
      logWarn('铲除', `批量铲除失败: ${err.message}`, {
        module: 'farm', event: '铲除植物', result: 'error'
      });
      allEmptyLands.push(...deadLandIds);
    }
  }

  allEmptyLands = expandRemoved2x2Lands(allEmptyLands, deadLandIds, lands);
  const strategy = String(getPlantingStrategy(accountId) || '').trim();
  const growthTaskPriorityEnabled = strategy === 'task_priority' || getPrioritizeGrowthTasks(accountId);
  if (allEmptyLands.length && growthTaskPriorityEnabled) {
    try {
      const { getTaskInfo, buildGrowthTasks } = require('./task');
      const { plantGrowthTasks } = require('./growth-planting');
      const taskResult = await plantGrowthTasks(allEmptyLands, {
        getTasks: async () => {
          const reply = await getTaskInfo();
          if (!reply.task_info) throw new Error('任务响应缺少任务信息');
          return buildGrowthTasks(reply.task_info);
        },
        getBagSeeds,
        getPlant: getPlantBySeedId,
        isLocked: plant => isSeedLockedByLevel({ requiredLevel: plant.land_level_need, seedId: plant.seed_id }, userState.level),
        plantSeeds,
        warn: message => logWarn('成长种植', message),
        buySeed: async (seedId, count, previousOwned) => {
          const shopId = await getSeedShopId();
          const shop = await getShopInfo(shopId);
          const goods = (shop.goods_list || []).find(item => toNum(item.item_id) === seedId && item.unlocked);
          if (!goods || (goods.conds || []).some(cond => toNum(cond.type) !== 1 || toNum(cond.param) > userState.level)) return 0;
          if (toNum(goods.item_count) !== 1) return 0;
          const price = toNum(goods.price);
          if (price <= 0) return 0;
          const limit = toNum(goods.limit_count);
          const available = limit > 0 ? Math.max(0, limit - toNum(goods.bought_num)) : count;
          const buyCount = Math.min(count, available, Math.max(0, Math.floor(userState.gold / price)));
          if (!buyCount) return 0;
          // The seed shop uses gold; no activity shop or premium-resource purchasing is used.
          await buyGoods(toNum(goods.id), buyCount, price);
          userState.gold = Math.max(0, userState.gold - buyCount * price);
          // Verify the delivered inventory instead of assuming purchase success means all seeds arrived.
          const bag = await getBagSeeds();
          const owned = Number(bag.find(seed => Number(seed.seedId) === seedId)?.count) || 0;
          return Math.min(buyCount, Math.max(0, owned - previousOwned));
        },
      });
      allEmptyLands = taskResult.remainingLandIds;
      result.plantedLands.push(...taskResult.plantedLandIds);
      result.plantedCount += taskResult.plantedLandIds.length;
      result.occupiedCount += taskResult.plantedLandIds.length;
      if (taskResult.plantedLandIds.length) {
        log('成长种植', `已优先种植 ${taskResult.plantedLandIds.length} 块任务作物`);
        await runFertilizerByConfig(taskResult.plantedLandIds);
      }
      if (!allEmptyLands.length) return result;
    } catch (error) {
      logWarn('成长种植', `任务种植中断，下轮重试: ${error.message}`);
      return result;
    }
  }
  // 按土地类型指定种子的地块：先算出它们的范围，
  // 这些地块不参与 2x2 预留，2x2 结束后再单独种植。
  const overrides = getPlantingLandOverrides(accountId);
  const landTypeMap = buildLandTypeMap(lands);
  const overrideLandIds = new Set();
  if (Object.keys(overrides).length > 0) {
    for (const land of (Array.isArray(lands) ? lands : [])) {
      const landId = toNum(land && land.id);
      if (!landId) continue;
      const landType = landTypeMap.get(landId);
      if (landType && overrides[landType]) overrideLandIds.add(landId);
    }
  }

  const size2Result = await plantPrioritized2x2Crops(allEmptyLands, lands, accountId, { excludedLandIds: overrideLandIds });
  if (overrideLandIds.size > 0) {
    log('种植', `${overrideLandIds.size} 块已指定种子的土地不参与 2x2 预留`, {
      module: 'farm', event: '按土地类型种植', result: 'reserved',
      count: overrideLandIds.size,
    });
  }
  const reservedLandSet = new Set(size2Result.reservedLandIds || []);
  const normalEmptyLands = allEmptyLands.filter(id => !reservedLandSet.has(Number(id)));
  result.reservedLandIds = [...reservedLandSet];
  result.plantedLands.push(...(size2Result.plantedMasterIds || []));
  result.plantedCount += Number(size2Result.plantedCount || 0);
  result.occupiedCount += Number(size2Result.occupiedCount || 0);

  if (size2Result.plantedMasterIds.length > 0) {
    await runFertilizerByConfig(size2Result.plantedMasterIds);
  }

  if (allEmptyLands.length === 0) return result;
  if (normalEmptyLands.length === 0) return result;

  // 按土地类型分组：配置了指定种子的土地先单独处理，
  // 未配置或种植失败的地块继续走全局种植策略。
  let remainingLands = normalEmptyLands;
  if (overrideLandIds.size > 0) {
    const groups = new Map();
    for (const landId of normalEmptyLands) {
      const landType = landTypeMap.get(Number(landId));
      if (!landType || !overrides[landType]) continue;
      if (!groups.has(landType)) groups.set(landType, []);
      groups.get(landType).push(Number(landId));
    }

    const fallbackLandIds = new Set();
    for (const [landType, landIds] of groups) {
      const override = overrides[landType];
      const planted = await plantSpecificSeedOnLands(override.seedId, landIds, userState);
      if (planted.plantedLands.length) {
        result.plantedLands.push(...planted.plantedLands);
        result.plantedCount += planted.plantedCount;
        result.occupiedCount += planted.occupiedCount;
        await runFertilizerByConfig(planted.plantedLands);
        log('种植', `${FERTILIZER_LAND_TYPE_LABELS[landType] || landType} 土地已按配置种植 ${planted.plantedLands.length} 块`, {
          module: 'farm', event: '按土地类型种植', result: 'ok',
          landType, count: planted.plantedLands.length,
        });
      }
      for (const failedId of planted.failedLandIds) fallbackLandIds.add(Number(failedId));
    }

    remainingLands = normalEmptyLands.filter((landId) => {
      const landType = landTypeMap.get(Number(landId));
      if (!landType || !overrides[landType]) return true;
      return fallbackLandIds.has(Number(landId));
    });
    if (remainingLands.length === 0) return result;
  }

  // 背包优先策略
  if (strategy === 'bag_priority') {
    let bagResult;
    try {
      bagResult = await plantFromBagSeeds(remainingLands, accountId);
    } catch (err) {
      logWarn('种植', `读取背包种子失败，本轮跳过第二优先策略以避免误购: ${err.message}`, {
        module: 'farm', event: '种植种子', result: 'bag_load_error'
      });
      return result;
    }

    const plantedLands = bagResult.plantedLandIds || [];
    result.plantedLands.push(...plantedLands);
    result.plantedCount += Number(bagResult.totalPlanted || 0);
    result.occupiedCount += Number(bagResult.occupiedCount || 0);

    // 背包种完后还有空地 → 使用第二优先策略
    if (bagResult.fallbackAllowed && bagResult.remainingLandIds.length > 0) {
      const fallbackStrategy = getBagSeedFallbackStrategy(accountId) || 'level';
      log('种植', `开始按第二优先策略"${getPlantingStrategyLabel(fallbackStrategy)}"补种剩余空地`, {
        module: 'farm', event: '种植种子', result: 'fallback_start',
        strategy: fallbackStrategy, remainingCount: bagResult.remainingLandIds.length
      });
      const shopResult = await plantFromShop(bagResult.remainingLandIds, userState, fallbackStrategy, accountId);
      const shopPlantedLands = shopResult.plantedLands || [];
      plantedLands.push(...shopPlantedLands);
      result.plantedLands.push(...shopPlantedLands);
      result.plantedCount += Number(shopResult.plantedCount || 0);
      result.occupiedCount += Number(shopResult.occupiedCount || 0);
    }

    // 种植后补肥
    if (plantedLands.length > 0) {
      await runFertilizerByConfig(plantedLands);
    }
    return result;
  }

  // 商店购买种植
  const fallbackStrategy = strategy === 'task_priority' ? getBagSeedFallbackStrategy(accountId) : undefined;
  const shopResult = await plantFromShop(remainingLands, userState, fallbackStrategy, accountId);
  result.plantedLands.push(...(shopResult.plantedLands || []));
  result.plantedCount += Number(shopResult.plantedCount || 0);
  result.occupiedCount += Number(shopResult.occupiedCount || 0);
  if (shopResult.plantedLands && shopResult.plantedLands.length > 0) {
    await runFertilizerByConfig(shopResult.plantedLands);
  }
  return result;
}

/**
 * 从商店购买种子并种植
 * @param {number[]} landIds - 目标地块
 * @param {object} userState - 用户状态
 * @param {string} overrideStrategy - 覆盖策略
 */
async function plantFromShop(landIds, userState, overrideStrategy, accountId = getCurrentAccountId()) {
  let bestSeed;
  try {
    bestSeed = await findBestSeed(overrideStrategy, accountId);
  } catch (err) {
    logWarn('商店', `查询失败: ${err.message}`);
    return { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
  }

  const result = { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
  if (!bestSeed) return result;

  const plantName = getPlantNameBySeedId(bestSeed.seedId);
  const growTime = getPlantGrowTime(bestSeed.seedId);
  const growTimeStr = growTime > 0 ? ` 生长${formatGrowTime(growTime)}` : '';
  const plantSize = getPlantSizeBySeedId(bestSeed.seedId);
  const footprint = plantSize * plantSize;
  const hasShopData = toNum(bestSeed.goodsId) > 0; // 来自真实商店数据才走购买流程

  log('商店', `最佳种子: ${plantName} (${bestSeed.seedId})${hasShopData ? ` 价格=${bestSeed.price}金币` : ' (本地回退)'}${growTimeStr}`, {
    module: 'warehouse', event: '选择种子', seedId: bestSeed.seedId, price: bestSeed.price, fromShop: hasShopData
  });

  // 合并种植需要占用 footprint 块地
  let plantCount = landIds.length;
  if (footprint > 1) {
    plantCount = Math.floor(landIds.length / footprint);
    if (plantCount <= 0) {
      log('种植', `${plantName} 需要至少 ${footprint} 块空地才能合并种植，当前仅 ${landIds.length} 块可用，已跳过`, {
        module: 'farm', event: '种植种子', result: 'skip',
        seedId: bestSeed.seedId, landFootprint: footprint, emptyCount: landIds.length
      });
      return result;
    }
  }

  const totalCost = (bestSeed.price || 0) * plantCount;
  // 金币检查（仅在来自商店数据时）
  if (hasShopData && totalCost > 0 && totalCost > userState.gold) {
    logWarn('商店', `金币不足! 需要 ${totalCost} 金币, 当前 ${userState.gold} 金币`, {
      module: 'farm', event: '购买种子跳过', result: 'insufficient_gold',
      need: totalCost, current: userState.gold
    });
    const affordable = Math.floor(userState.gold / bestSeed.price);
    if (affordable <= 0) return result;
    plantCount = affordable;
    const sizeMsg = plantSize > 1
      ? `金币有限，只尝试种植 ${affordable} 组 ${plantSize}x${plantSize} 作物`
      : `金币有限，只种 ${affordable} 块地`;
    log('商店', sizeMsg);
  }

  if (!hasShopData) {
    const availableCount = Math.max(0, Number(bestSeed.count) || 0);
    if (availableCount <= 0) {
      logWarn('种植', `${plantName} 在本地回退候选中无可用库存，已跳过本轮种植`, {
        module: 'farm', event: '种植种子', result: 'skip', seedId: bestSeed.seedId
      });
      return result;
    }
    if (plantCount > availableCount) {
      plantCount = availableCount;
      const stockMsg = plantSize > 1
        ? `背包仅剩 ${availableCount} 颗 ${plantName} 种子，本轮只尝试种植 ${availableCount} 组 ${plantSize}x${plantSize} 作物`
        : `背包仅剩 ${availableCount} 颗 ${plantName} 种子，本轮只尝试种植 ${availableCount} 块地`;
      log('种植', stockMsg, {
        module: 'farm', event: '种植种子', result: 'stock_limit',
        seedId: bestSeed.seedId, count: availableCount
      });
    }
  }

  let finalSeedId = bestSeed.seedId;
  if (hasShopData) {
    try {
      const buyResult = await buyGoods(bestSeed.goodsId, plantCount, bestSeed.price);
      // 从购买结果中提取实际种子 ID（可能是获取物品后得到的真实 ID）
      if (buyResult.get_items && buyResult.get_items.length > 0) {
        const item = buyResult.get_items[0];
        const itemId = toNum(item.id);
        if (itemId > 0) finalSeedId = itemId;
      }
      // 更新金币（扣除花费）
      if (buyResult.cost_items) {
        for (const costItem of buyResult.cost_items) {
          userState.gold -= toNum(costItem.count);
        }
      }
      const boughtName = getPlantNameBySeedId(finalSeedId);
      log('购买', `已购买 ${boughtName}种子 x${plantCount}, 花费 ${bestSeed.price * plantCount} 金币`, {
        module: 'warehouse', event: '购买种子', result: 'ok',
        seedId: finalSeedId, count: plantCount, cost: bestSeed.price * plantCount
      });
    } catch (err) {
      logWarn('购买', err.message);
      return { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
    }
  }

  // 执行种植
  let plantedLands = [];
  try {
    const { planted, plantedLandIds, occupiedLandIds } =
      await plantSeeds(finalSeedId, landIds, { maxPlantCount: plantCount });
    const occupiedCount = occupiedLandIds.length > 0 ? occupiedLandIds.length : planted;
    if (planted > 0) {
      if (plantSize > 1) {
        log('种植', `已种植 ${planted} 组 ${plantSize}x${plantSize} 作物，占用 ${occupiedCount} 块地 (${occupiedLandIds.join(',')})`, {
          module: 'farm', event: '种植种子', result: 'ok',
          seedId: finalSeedId, count: planted, occupiedCount
        });
      } else {
        log('种植', `已在 ${planted} 块地种植 (${landIds.slice(0, planted).join(',')})`, {
          module: 'farm', event: '种植种子', result: 'ok',
          seedId: finalSeedId, count: planted
        });
      }
      plantedLands = plantedLandIds;
      result.plantedCount = planted;
      result.occupiedCount = occupiedCount;
    }
  } catch (err) {
    logWarn('种植', err.message);
  }

  result.plantedLands = plantedLands;
  return result;
}

module.exports = {
  isSeedLockedByLevel,
  encodePlantRequest,
  getPlantSizeBySeedId,
  sortBagSeedsForPlanting,
  build2x2LandGroups,
  selectMaximumNonOverlappingGroups,
  select2x2Reservations,
  expandRemoved2x2Lands,
  plant2x2Seed,
  plantPrioritized2x2Crops,
  plantSeeds,
  PLANTING_STRATEGY_LABELS,
  getPlantingStrategyLabel,
  sortBagSeedsForPlanting,
  plantFromBagSeeds,
  findBestSeed,
  getAvailableSeeds,
  autoPlantEmptyLands,
  plantFromShop
};
