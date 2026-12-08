const assert = require('node:assert/strict');
const test = require('node:test');

/**
 * 被顶号后的重登策略（按账号配置）。
 *
 * 背景：同一账号只能在一个端登录。玩家在手机上登了同一个号，机器人会被顶下线，
 * 账号停止 → 田里收获完就空着。机器人默认 5 分钟后自动顶回去（顶回会把手机挤下线），
 * 但如果玩家在手机上每隔几分钟登一次，每次顶号都会把重登倒计时往后推，
 * 机器人永远等不到重登窗口 —— 账号一直离线，田就一直空着。
 *
 * 因此：
 * 1) 已有待执行的重登时不再延后截止时间（保持最早的那次机会）；
 * 2) 「被顶号后自动顶回」按账号开关，关掉 = 把号让给手机；
 * 3) 顶回延迟按账号配置（0 = 立刻顶回）。
 */

const { createAutoCodeRefreshService } = require('../src/runtime/auto-code-refresh');
const { getSchedulerRegistrySnapshot } = require('../src/services/scheduler');

function fixture(overrides = {}, accountId = '1') {
    const logs = [];
    const accountConfig = {
        enabled: true,
        intervalMinutes: 60,
        kickoutRelogin: true,
        kickoutDelayMinutes: 5,
        ...overrides,
    };
    const accounts = [{ id: accountId, name: `账号${accountId}`, platform: 'wx', loginBuffer: `buffer-${accountId}`, refreshtoken: 'rt-1' }];
    const service = createAutoCodeRefreshService({
        store: { getAutoCodeRefresh: () => accountConfig },
        getAccounts: () => ({ accounts }),
        addOrUpdateAccount: () => {},
        resolveWorkerControls: () => ({ restartWorker: () => {} }),
        wxLoginAdapter: {
            keepWxCredentialAlive: async () => ({ Success: true }),
            getFarmCode: async () => ({ Success: true, Data: { code: 'fresh-code' } }),
        },
        log: (...args) => logs.push(args),
        addAccountLog: (...args) => logs.push(args),
    });
    return { service, logs, accountConfig };
}

function reloginTask(accountId = '1') {
    const snap = getSchedulerRegistrySnapshot('auto_code_refresh');
    const tasks = (snap.schedulers[0] || { tasks: [] }).tasks || [];
    return tasks.find(task => task.name === `relogin_${accountId}`) || null;
}

test('默认开启自动顶回，并按账号配置的延迟排队', () => {
    const f = fixture({ kickoutDelayMinutes: 1 }, '11');
    assert.equal(f.service.scheduleRelogin('11', 'kickout:已在其他终端登录'), true);
    assert.equal(f.service.isReloginPending('11'), true);
    const task = reloginTask('11');
    assert.ok(task);
    assert.equal(task.delayMs, 60 * 1000, '1 分钟');
    assert.equal(task.runCount, 0);
});

test('延迟 0 = 立刻顶回', () => {
    const f = fixture({ kickoutDelayMinutes: 0 }, '12');
    f.service.scheduleRelogin('12', 'kickout:已在其他终端登录');
    const task = reloginTask('12');
    assert.ok(task);
    assert.equal(task.delayMs, 0);
});

test('关闭「被顶号后自动顶回」时不排队，把号让给手机', () => {
    const f = fixture({ kickoutRelogin: false }, '13');
    assert.equal(f.service.scheduleRelogin('13', 'kickout:已在其他终端登录'), false);
    assert.equal(f.service.isReloginPending('13'), false);
    assert.ok(f.logs.some(entry => String(entry[1] || '').includes('不自动顶回')));
});

test('已有待执行的重登时不再延后截止时间（否则永远顶不回来）', async () => {
    // 用一个很短的延迟，测试结束后定时器很快自己销毁，不留悬挂句柄
    const f = fixture({ kickoutDelayMinutes: 0.02 }, '14');
    f.service.scheduleRelogin('14', 'kickout:已在其他终端登录');
    const first = reloginTask('14');
    assert.ok(first);
    const firstDeadline = first.nextRunAt;

    await new Promise(resolve => setTimeout(resolve, 200));
    // 又被顶了一次：倒计时不能被往后推
    f.service.scheduleRelogin('14', 'kickout:已在其他终端登录');
    const second = reloginTask('14');
    assert.ok(second);
    assert.equal(second.nextRunAt, firstDeadline, '截止时间必须保持最早的那次');
    assert.ok(f.logs.some(entry => String(entry[1] || '').includes('不再延后')));
    await new Promise(resolve => setTimeout(resolve, 1400));
});
