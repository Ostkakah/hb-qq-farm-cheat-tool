/**
 * 开机自启管理 API（仅 admin / super_admin）。
 *
 *   GET  /api/admin/autostart          查询自启状态（是否已安装、任务状态、端口占用、日志尾巴）
 *   POST /api/admin/autostart          { action: 'install' | 'uninstall' | 'start' | 'stop' }
 *
 * 背后的实现见 core/src/services/bot-autostart.js：注册一个登录即启动的
 * Windows 计划任务，任务动作是 core/scripts/bot-supervisor.ps1（监督循环，
 * bot 进程退出后 30 秒自动拉起）。
 */

const autostart = require('../services/bot-autostart');

function registerAdminAutostartRoutes({ app, requireAdminRole, sendProviderError }) {
    app.get('/api/admin/autostart', requireAdminRole, async (req, res) => {
        try {
            res.json({ ok: true, status: await autostart.getStatus() });
        } catch (error) {
            sendProviderError(res, error);
        }
    });

    app.post('/api/admin/autostart', requireAdminRole, async (req, res) => {
        const action = String((req.body || {}).action || '').trim();
        try {
            if (action === 'install') await autostart.install();
            else if (action === 'uninstall') await autostart.uninstall();
            else if (action === 'start') await autostart.start();
            else if (action === 'stop') await autostart.stop();
            else return res.status(400).json({ ok: false, error: '未知操作' });
            res.json({ ok: true, status: await autostart.getStatus() });
        } catch (error) {
            sendProviderError(res, error);
        }
    });
}

module.exports = { registerAdminAutostartRoutes };
