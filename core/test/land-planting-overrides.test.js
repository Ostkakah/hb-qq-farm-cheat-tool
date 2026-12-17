const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-land-overrides-'));
process.env.FARM_DATA_DIR = dataDir;

const store = require('../src/models/store');
const { normalizeLandPlantingOverrides, normalizeTwoByTwoRegion } = require('../src/models/store')._test;
const { getLandTypeByLevel } = require('../src/config/land-types');
const { build2x2LandGroups } = require('../src/services/planting-service');

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('land overrides keep only known land types and positive seed ids', () => {
  const result = normalizeLandPlantingOverrides({
    blue: { seedId: 20001 },
    normal: { seedId: 0 },
    unknown: { seedId: 20002 },
    gold: { seedId: -5 },
    black: {},
  });

  assert.deepEqual(result, { blue: { seedId: 20001 } });
});

test('land overrides drop invalid seed ids and keep the rest', () => {
  const result = normalizeLandPlantingOverrides({
    red: { seedId: '20129' },
    purple: { seedId: 'abc' },
    normal: { seedId: 20130 },
  });

  assert.deepEqual(result, {
    red: { seedId: 20129 },
    normal: { seedId: 20130 },
  });
});

test('per account land overrides persist and survive reload', () => {
  const accountId = 'land-overrides';
  store.applyConfigSnapshot({
    plantingLandOverrides: {
      blue: { seedId: 20129 },
      normal: { seedId: 20130 },
    },
  }, { accountId, persist: false });

  assert.deepEqual(store.getPlantingLandOverrides(accountId), {
    blue: { seedId: 20129 },
    normal: { seedId: 20130 },
  });
  assert.deepEqual(store.getPlantingLandOverrides('other-account'), {});

  const snapshot = store.getConfigSnapshot(accountId);
  assert.deepEqual(snapshot.plantingLandOverrides, {
    blue: { seedId: 20129 },
    normal: { seedId: 20130 },
  });
});

test('invalid land override input falls back to the default config', () => {
  const accountId = 'land-overrides-invalid';
  store.applyConfigSnapshot({
    plantingLandOverrides: { blue: { seedId: 0 }, nope: { seedId: 5 } },
  }, { accountId, persist: false });

  assert.deepEqual(store.getPlantingLandOverrides(accountId), {});
});

test('land level maps to the official land type', () => {
  assert.equal(getLandTypeByLevel(1), 'normal');
  assert.equal(getLandTypeByLevel(2), 'red');
  assert.equal(getLandTypeByLevel(3), 'black');
  assert.equal(getLandTypeByLevel(4), 'gold');
  assert.equal(getLandTypeByLevel(5), 'purple');
  assert.equal(getLandTypeByLevel(6), 'blue');
});

test('lands reserved for a specific seed are excluded from 2x2 groups', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));
  const allGroups = build2x2LandGroups(lands);
  const excludedLandIds = new Set(allGroups[0].landIds);

  const filtered = build2x2LandGroups(lands, { excludedLandIds });

  assert.ok(allGroups.length > filtered.length, `all=${allGroups.length} filtered=${filtered.length}`);
  assert.equal(filtered.some(group => group.landIds.some(id => excludedLandIds.has(id))), false);
});

test('2x2 groups without exclusions stay unchanged', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));
  assert.equal(build2x2LandGroups(lands).length, build2x2LandGroups(lands, { excludedLandIds: [] }).length);
});

test('2x2 candidates are limited to blocks fully inside the selected region', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));
  // 选中最下两行（地块 13-24）：只有完全落在其中的 2x2 块才可成组。
  const regionLandIds = new Set([13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);

  const groups = build2x2LandGroups(lands, { regionLandIds });

  assert.ok(groups.length > 0);
  assert.equal(groups.every(group => group.landIds.every(id => regionLandIds.has(id))), true);
  assert.equal(groups.some(group => group.landIds.some(id => id <= 12)), false);
});

test('an empty region yields no 2x2 candidates at all', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));

  assert.deepEqual(build2x2LandGroups(lands, { regionLandIds: new Set() }), []);
});

test('a region covering the whole farm keeps every 2x2 candidate', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));
  const regionLandIds = new Set(lands.map(land => land.id));

  assert.equal(
    build2x2LandGroups(lands, { regionLandIds }).length,
    build2x2LandGroups(lands).length,
  );
});

test('region and excluded lands combine to drop shared blocks', () => {
  const lands = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, unlocked: true }));
  const regionLandIds = new Set(lands.map(land => land.id));
  const allGroups = build2x2LandGroups(lands);
  const excludedLandIds = new Set(allGroups[0].landIds);

  const groups = build2x2LandGroups(lands, { excludedLandIds, regionLandIds });

  assert.equal(groups.some(group => group.landIds.some(id => excludedLandIds.has(id))), false);
  // 排除的 4 块地与相邻区块共享边角，因此不止少一个区块。
  assert.ok(groups.length < allGroups.length);
  assert.equal(groups.length, build2x2LandGroups(lands, { excludedLandIds }).length);
});

test('2x2 region config keeps only positive land ids and drops them when disabled', () => {
  assert.deepEqual(normalizeTwoByTwoRegion({ enabled: true, landIds: [5, 3, 5, 0, -2, 'x'] }), {
    enabled: true,
    landIds: [3, 5],
  });
  assert.deepEqual(normalizeTwoByTwoRegion({ enabled: false, landIds: [1, 2, 3] }), {
    enabled: false,
    landIds: [],
  });
  assert.deepEqual(normalizeTwoByTwoRegion(null), { enabled: false, landIds: [] });
});

test('2x2 region persists per account and reaches the worker snapshot', () => {
  const accountId = 'two-by-two-region';
  store.applyConfigSnapshot({
    twoByTwoRegion: { enabled: true, landIds: [13, 14, 17, 18] },
  }, { accountId, persist: false });

  assert.deepEqual(store.getTwoByTwoRegion(accountId), {
    enabled: true,
    landIds: [13, 14, 17, 18],
  });
  assert.deepEqual(store.getTwoByTwoRegion('two-by-two-other'), { enabled: false, landIds: [] });

  const { createRuntimeState } = require('../src/runtime/runtime-state');
  const state = createRuntimeState({ store, operationKeys: [] });
  assert.deepEqual(state.buildConfigSnapshotForAccount(accountId).twoByTwoRegion, {
    enabled: true,
    landIds: [13, 14, 17, 18],
  });
});

test('settings API persists land overrides and syncs them to workers', async () => {
  const schedulerPath = require.resolve('../src/services/scheduler');
  const cachedScheduler = require.cache[schedulerPath];
  require.cache[schedulerPath] = { id: schedulerPath, filename: schedulerPath, loaded: true, exports: { getSchedulerRegistrySnapshot: () => [] } };
  const { createDataProvider } = require('../src/runtime/data-provider');
  if (cachedScheduler) require.cache[schedulerPath] = cachedScheduler;
  else delete require.cache[schedulerPath];

  const broadcasts = [];
  const provider = createDataProvider({
    store: { ...store, applyConfigSnapshot: (patch, options) => store.applyConfigSnapshot(patch, { ...options, persist: false }) },
    getAccounts: () => ({ accounts: [{ id: 'land-settings' }, { id: 'land-other' }] }),
    nextConfigRevision: () => 1,
    broadcastConfigToWorkers: id => broadcasts.push(id),
  });

  await provider.saveSettings('land-settings', {
    plantingLandOverrides: { blue: { seedId: 20129 }, normal: { seedId: 20130 } },
    twoByTwoRegion: { enabled: true, landIds: [13, 14, 17, 18] },
  });

  assert.deepEqual(store.getPlantingLandOverrides('land-settings'), {
    blue: { seedId: 20129 },
    normal: { seedId: 20130 },
  });
  assert.deepEqual(store.getPlantingLandOverrides('land-other'), {});
  assert.deepEqual(store.getTwoByTwoRegion('land-settings'), {
    enabled: true,
    landIds: [13, 14, 17, 18],
  });
  assert.deepEqual(store.getTwoByTwoRegion('land-other'), { enabled: false, landIds: [] });
  assert.deepEqual(broadcasts, ['land-settings']);
});

test('worker config snapshot carries land overrides', () => {
  const accountId = 'land-worker-sync';
  store.applyConfigSnapshot({
    plantingLandOverrides: { blue: { seedId: 20129 } },
  }, { accountId, persist: false });

  const { createRuntimeState } = require('../src/runtime/runtime-state');
  const state = createRuntimeState({ store, operationKeys: [] });
  const snapshot = state.buildConfigSnapshotForAccount(accountId);

  assert.deepEqual(snapshot.plantingLandOverrides, { blue: { seedId: 20129 } });
});
