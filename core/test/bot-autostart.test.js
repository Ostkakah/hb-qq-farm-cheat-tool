const assert = require('node:assert/strict');
const test = require('node:test');

/**
 * 开机自启（Windows 计划任务）。
 *
 * - 面板启动时默认注册任务（ensureInstalled），失败不影响面板启动；
 * - 注册命令必须：隐藏窗口、登录触发、失败重启、端口冲突不并发拉起；
 * - 非 Windows 平台降级为 supported=false，绝不执行任何注册动作。
 */

const autostart = require('../src/services/bot-autostart');

test('注册命令包含隐藏窗口、登录触发与失败重启设置', () => {
    const command = autostart.buildRegisterCommand({
        user: 'DESKTOP-1\\fjhb',
        script: 'D:\\repo\\core\\scripts\\bot-supervisor.ps1',
        workingDir: 'D:\\repo\\core',
        taskName: 'QQFarmBot',
    });
    assert.match(command, /Register-ScheduledTask/);
    assert.match(command, /'QQFarmBot'/);
    assert.match(command, /-WindowStyle Hidden/, '必须隐藏窗口：可见的控制台会被误关，进程随之被杀');
    assert.match(command, /-AtLogOn/, '必须是登录触发');
    assert.match(command, /-RestartCount 999/, '必须配置失败重启');
    assert.match(command, /-RestartInterval \(New-TimeSpan -Minutes 1\)/);
    assert.match(command, /-MultipleInstances IgnoreNew/, '端口冲突时不能并发拉起');
    assert.match(command, /D:\\repo\\core\\scripts\\bot-supervisor\.ps1/);
    assert.ok(command.includes('DESKTOP-1\\fjhb'), '登录触发器要带上当前 Windows 用户');
});

test('注册命令对路径里的单引号做转义（PowerShell 字符串注入防护）', () => {
    const command = autostart.buildRegisterCommand({
        user: "o'brien",
        script: "C:\\it's\\bot.ps1",
    });
    assert.match(command, /o''brien/);
    assert.ok(!/script = 'C:\\it's/.test(command), '不能出现未转义的引号');
});

test('状态查询命令同时取任务状态与端口占用进程', () => {
    const command = autostart.buildStatusCommand({ taskName: 'QQFarmBot', port: 3007 });
    assert.match(command, /Get-ScheduledTask -TaskName 'QQFarmBot'/);
    assert.match(command, /Get-ScheduledTaskInfo/);
    assert.match(command, /Get-NetTCPConnection -LocalPort 3007/);
    assert.match(command, /ConvertTo-Json/);
});

test('非 Windows 平台降级：不支持且不执行任何注册动作', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
        // 重新加载模块，走非 Windows 分支
        delete require.cache[require.resolve('../src/services/bot-autostart')];
        const nonWin = require('../src/services/bot-autostart');
        assert.equal(nonWin.isWindows(), false);
        const status = await nonWin.getStatus();
        assert.equal(status.supported, false);
        assert.equal(status.installed, false);
        await assert.rejects(() => nonWin.install(), /不支持/);
        await assert.rejects(() => nonWin.uninstall(), /不支持/);
        await assert.rejects(() => nonWin.start(), /不支持/);
        await assert.rejects(() => nonWin.stop(), /不支持/);
        const ensured = await nonWin.ensureInstalled();
        assert.equal(ensured.installed, false);
        assert.equal(ensured.skipped, 'unsupported');
    } finally {
        Object.defineProperty(process, 'platform', { value: original, configurable: true });
        delete require.cache[require.resolve('../src/services/bot-autostart')];
    }
});

test('监督脚本在仓库里且是纯 ASCII（cmd/PowerShell 按 ANSI 解析，含中文会失败）', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const script = autostart.supervisorScript;
    assert.ok(fs.existsSync(script), `监督脚本缺失：${script}`);
    const bytes = fs.readFileSync(script);
    const nonAscii = [...bytes].filter(b => b > 127).length;
    assert.equal(nonAscii, 0, '监督脚本必须纯 ASCII');
    const text = bytes.toString('utf8');
    assert.match(text, /while \(\$true\)/, '必须有监督循环');
    assert.match(text, /node client\.js/, '循环里要真的拉起机器人');
    assert.match(text, /Get-NetTCPConnection -LocalPort 3007/, '启动前要检查端口占用');
    assert.ok(path.basename(script) === 'bot-supervisor.ps1');
});
