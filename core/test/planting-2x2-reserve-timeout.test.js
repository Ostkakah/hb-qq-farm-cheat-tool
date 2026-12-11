const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * 2x2 预留的最长等待上限。
 *
 * 为了种 2x2 作物，机器人会预留 4 块地等区域清空；预留区里已经空着的地
 * 会被 1x1 种植器跳过。没有上限时，区域迟迟腾不出来时那 1~2 块地会一直空着
 * （线上实测最长空了好几个小时），用户看到的现象就是「有空地、种子没种上」。
 *
 * 因此：预留超过上限就释放，把地还给普通种植（宁可少种 2x2，也不让地空着）。
 */

process.env.FARM_2X2_RESERVE_MAX_WAIT_MIN = '30';
const { select2x2Reservations } = require('../src/services/planting-service');

function emptyLand(id) {
  return { id, level: 0, unlocked: true };
}

function growingLand(id, matureAt, level = 0) {
  return {
    id,
    level,
    unlocked: true,
    plant: { id: 1, season: 1, phases: [{ phase: 6, begin_time: matureAt }] },
  };
}

test('2x2 预留等待超时后释放地块，地交回普通种植', () => {
  const group = { key: '1-2-5-6', masterLandId: 5, landIds: [5, 6, 1, 2] };
  const now = Math.floor(Date.now() / 1000);
  // 1、2 已空；5、6 还要一小时才成熟 → 机器人会预留这 4 块地等
  const lands = [emptyLand(1), emptyLand(2), growingLand(5, now + 3600), growingLand(6, now + 3600)];

  const first = select2x2Reservations([group], [1, 2], 1, lands);
  assert.deepEqual(first.map(item => item.key), [group.key], '第一轮应当预留');

  // 时间拨过 40 分钟（超过 30 分钟上限）
  const realNow = Date.now;
  Date.now = () => realNow() + 40 * 60 * 1000;
  try {
    const second = select2x2Reservations([group], [1, 2], 1, lands);
    assert.deepEqual(second, [], '超时后应释放预留，把地还给普通种植');
  } finally {
    Date.now = realNow;
  }
});

test('未超时的预留继续保留', () => {
  const group = { key: '3-4-7-8', masterLandId: 7, landIds: [7, 8, 3, 4] };
  const now = Math.floor(Date.now() / 1000);
  const lands = [emptyLand(3), emptyLand(4), growingLand(7, now + 3600), growingLand(8, now + 3600)];

  const first = select2x2Reservations([group], [3, 4], 1, lands);
  assert.deepEqual(first.map(item => item.key), [group.key]);

  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60 * 1000;
  try {
    const second = select2x2Reservations([group], [3, 4], 1, lands);
    assert.deepEqual(second.map(item => item.key), [group.key], '没超时就不该释放');
  } finally {
    Date.now = realNow;
  }
});
