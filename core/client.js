const process = require('node:process');

const {
    startAdminServer,
    emitRealtimeStatus,
    emitRealtimeLog,
    emitRealtimeAccountLog,
} = require('./src/controllers/admin');
const { createRuntimeEngine } = require('./src/runtime/runtime-engine');
const { createModuleLogger } = require('./src/services/logger');
const { verifyAndRun } = require('./src/services/license');

const mainLogger = createModuleLogger('main');
const isWorkerProcess = process.env.FARM_WORKER === '1';

async function bootstrap() {
    if (isWorkerProcess) {
        require('./src/core/worker');
        return;
    }

    // 抓包服务子命令：qq-farm-bot --capture（或 FARM_CAPTURE_SERVER=1）
    if (process.argv.includes('--capture') || process.env.FARM_CAPTURE_SERVER === '1') {
        const { startCaptureServer } = require('./src/capture/index');
        const { resolveAdvertiseAddresses } = require('./src/capture/ip-utils');
        const { config, stop, log } = await startCaptureServer();
        const advertise = resolveAdvertiseAddresses(config);
        log.info(`抓包服务已启动，API: http://${config.apiHost}:${config.apiPort}`);
        log.info(`对外代理地址: ${advertise.addresses.length
            ? advertise.addresses.map(item => `${item.address} (${item.kind})`).join(', ')
            : '未检测到可用地址'}`);
        const shutdown = (signal) => {
            log.info(`收到 ${signal}，正在关闭抓包服务...`);
            void stop().then(() => process.exit(0));
        };
        process.on('SIGINT', () => shutdown('SIGINT'));
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        return;
    }

    const licenseValid = await verifyAndRun();
    if (!licenseValid) {
        console.error('');
        console.error('[Error] License verification failed, exiting.');
        console.error('');
        process.exit(1);
        return;
    }

    const runtimeEngine = createRuntimeEngine({
        processRef: process,
        mainEntryPath: __filename,
        startAdminServer,
        onStatusSync: (accountId, status) => {
            emitRealtimeStatus(accountId, status);
        },
        onLog: (entry, accountId) => {
            if (accountId && entry) {
                entry.accountId = accountId;
            }
            emitRealtimeLog(entry);
        },
        onAccountLog: (entry) => {
            emitRealtimeAccountLog(entry);
        },
    });

    // 启动时自动拉起所有账号：无人值守的农场机器人重启后应自行恢复收菜。
    // 微信账号会先走一次 Code 刷新再启动（见 runtime-engine.startAllAccounts）。
    // 需要保持上游「重启后手动点启动」的行为时设 FARM_AUTO_START_ACCOUNTS=false。
    const autoStartAccounts = process.env.FARM_AUTO_START_ACCOUNTS !== 'false';

    runtimeEngine.start({
        startAdminServer: true,
        autoStartAccounts,
    }).catch((err) => {
        mainLogger.error('runtime bootstrap failed', {
            error: err && err.message ? err.message : String(err),
        });
    });

    // 开机自启默认开启：面板起来后确保「登录即启动」的计划任务已注册，
    // 这样机器重启/重新登录后机器人能自己回来，不需要人工点启动。
    // 注册失败只记录日志，不能拖垮面板启动（面板上的开关仍可手动开关）。
    void (async () => {
        try {
            const autostart = require('./src/services/bot-autostart');
            const result = await autostart.ensureInstalled();
            if (result.installed) {
                mainLogger.info('开机自启任务已就位', {
                    taskName: autostart.TASK_NAME,
                    action: result.skipped,
                });
            } else if (result.skipped === 'failed') {
                mainLogger.warn('开机自启任务注册失败，可在面板系统设置里手动开启', {
                    error: result.error,
                });
            }
        } catch (err) {
            mainLogger.warn('开机自启任务检查跳过', {
                error: err && err.message ? err.message : String(err),
            });
        }
    })();
}

bootstrap().catch((err) => {
    console.error('Bootstrap failed:', err);
    process.exit(1);
});
