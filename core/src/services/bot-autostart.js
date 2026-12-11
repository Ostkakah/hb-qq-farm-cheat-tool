/**
 * 开机自启（Windows 计划任务）管理。
 *
 * 面板「开机自启」开关背后就是这个模块：把机器人注册成一个登录即启动的
 * Windows 计划任务，任务动作是 core/scripts/bot-supervisor.ps1 —— 它内部是
 * 监督循环，bot 进程退出后 30 秒自动拉起。
 *
 * 为什么不用计划任务自带的「失败后重启」：进程被外部杀掉时，任务调度器会记成
 * 「用户终止」而不是「失败」，不会触发重启（实测过）。自愈由监督脚本兜住。
 *
 * 非 Windows 平台（含打包成 exe 的单机版）一律降级为 supported=false，
 * 不做任何注册动作。
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TASK_NAME = 'QQFarmBot';
const SERVICE_PORT = 3007;
const coreRoot = path.resolve(__dirname, '../..');
const repoRoot = path.resolve(coreRoot, '..');
const supervisorScript = path.join(coreRoot, 'scripts', 'bot-supervisor.ps1');
const logDir = path.join(coreRoot, 'data', 'logs');
const supervisorLog = path.join(logDir, 'supervisor.log');

function isWindows() {
    return process.platform === 'win32';
}

/** 当前 Windows 用户（任务的主体与登录触发器都要用它） */
function currentWindowsUser() {
    const user = String(os.userInfo().username || '');
    const domain = String(process.env.USERDOMAIN || '').trim();
    if (!user) return '';
    return domain ? `${domain}\\${user}` : user;
}

/** 任务注册命令：隐藏窗口 + 登录触发 + 失败重启 + 端口冲突不并发拉起 */
function buildRegisterCommand({ user = currentWindowsUser(), script = supervisorScript, workingDir = coreRoot, taskName = TASK_NAME } = {}) {
    const q = value => `'${String(value).replace(/'/g, "''")}'`;
    return [
        `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-WindowStyle Hidden -ExecutionPolicy Bypass -File ' + ${q(script)}) -WorkingDirectory ${q(workingDir)}`,
        `$trigger = New-ScheduledTaskTrigger -AtLogOn -User ${q(user)}`,
        '$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Hidden',
        `$principal = New-ScheduledTaskPrincipal -UserId ${q(user)} -LogonType Interactive -RunLevel Limited`,
        `Register-ScheduledTask -TaskName ${q(taskName)} -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'QQ farm bot supervisor: start at logon, hidden window, restart the bot 30s after it exits' -Force | Out-Null`,
        'Write-Output "OK"',
    ].join('; ');
}

/** 状态查询命令：任务状态 + 上次运行结果 + 端口占用进程，一次性返回 JSON */
function buildStatusCommand({ taskName = TASK_NAME, port = SERVICE_PORT } = {}) {
    const q = value => `'${String(value).replace(/'/g, "''")}'`;
    // 用换行拼装：PowerShell 的哈希字面量不能挤在一行里用分号分隔
    return [
        `$task = Get-ScheduledTask -TaskName ${q(taskName)} -ErrorAction SilentlyContinue`,
        '$info = $null',
        'if ($task) { $info = Get-ScheduledTaskInfo -TaskName ' + q(taskName) + ' -ErrorAction SilentlyContinue }',
        `$conn = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
        '$payload = [ordered]@{',
        '  installed = [bool]$task',
        "  state = if ($task) { [string]$task.State } else { '' }",
        "  lastRunTime = if ($info) { $info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' }",
        "  lastTaskResult = if ($info) { [string]$info.LastTaskResult } else { '' }",
        "  nextRunTime = if ($info) { [string]$info.NextRunTime } else { '' }",
        "  portPid = if ($conn) { [string]$conn.OwningProcess } else { '' }",
        "  actionArguments = if ($task) { [string]$task.Actions[0].Arguments } else { '' }",
        '}',
        '$payload | ConvertTo-Json -Compress',
    ].join('\n');
}

function runPowerShell(command, timeout = 30000) {
    return new Promise((resolve, reject) => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
            { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error) {
                    const detail = String(stderr || error.message || '').trim();
                    reject(new Error(detail || '命令执行失败'));
                    return;
                }
                resolve(String(stdout || '').trim());
            },
        );
    });
}

function parseStatusJson(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function supervisorLogTail(lines = 20) {
    try {
        if (!fs.existsSync(supervisorLog)) return [];
        return fs.readFileSync(supervisorLog, 'utf8')
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-lines);
    } catch {
        return [];
    }
}

/** 当前自启状态（供面板展示） */
async function getStatus() {
    const base = {
        supported: isWindows(),
        platform: process.platform,
        taskName: TASK_NAME,
        scriptPath: supervisorScript,
        scriptExists: fs.existsSync(supervisorScript),
        port: SERVICE_PORT,
        installed: false,
        state: '',
        lastRunTime: '',
        lastTaskResult: '',
        nextRunTime: '',
        portPid: '',
        logPath: supervisorLog,
        logTail: supervisorLogTail(),
        user: currentWindowsUser(),
    };
    if (!base.supported) return base;
    try {
        const parsed = parseStatusJson(await runPowerShell(buildStatusCommand()));
        if (!parsed) return base;
        return {
            ...base,
            installed: parsed.installed === true || parsed.installed === 'True',
            state: String(parsed.state || ''),
            lastRunTime: String(parsed.lastRunTime || ''),
            lastTaskResult: String(parsed.lastTaskResult || ''),
            nextRunTime: String(parsed.nextRunTime || ''),
            portPid: String(parsed.portPid || ''),
            actionArguments: String(parsed.actionArguments || ''),
        };
    } catch (error) {
        return { ...base, error: error.message };
    }
}

/** 安装开机自启任务（已存在则覆盖为当前配置） */
async function install() {
    if (!isWindows()) throw new Error('当前系统不支持开机自启（仅 Windows）');
    if (!fs.existsSync(supervisorScript)) throw new Error(`监督脚本缺失：${supervisorScript}`);
    await runPowerShell(buildRegisterCommand());
    return { installed: true };
}

/** 卸载开机自启任务（不动当前已在跑的进程） */
async function uninstall() {
    if (!isWindows()) throw new Error('当前系统不支持开机自启（仅 Windows）');
    await runPowerShell(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue; Write-Output 'OK'`);
    return { installed: false };
}

/** 立即启动（或重新启动）受任务托管的机器人 */
async function start() {
    if (!isWindows()) throw new Error('当前系统不支持开机自启（仅 Windows）');
    await runPowerShell(`Start-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction Stop; Write-Output 'OK'`);
    return { started: true };
}

/**
 * 确保开机自启任务已就位（默认开启）。
 *
 * 面板启动时调用：没装过就装上；已经装过但指向的监督脚本不是当前版本时才重注册
 * （盲目重注册会把正在运行的任务状态重置成 Ready，运行中的实例变成没人管的孤儿）。
 * 任何失败都只记录，不影响面板启动 —— 开机自启是锦上添花，
 * 不能因为注册不了任务就让整个机器人起不来。
 */
async function ensureInstalled({ autoInstall = true } = {}) {
    const status = await getStatus();
    if (!status.supported) return { installed: false, skipped: 'unsupported' };
    if (!status.scriptExists) return { installed: false, skipped: 'missing-script' };
    if (status.installed && !autoInstall) return { installed: true, skipped: 'already-installed' };
    if (status.installed && status.actionArguments.includes(supervisorScript)) {
        return { installed: true, skipped: 'already-installed' };
    }
    try {
        await install();
        return { installed: true, skipped: status.installed ? 'refreshed' : 'installed' };
    } catch (error) {
        return { installed: false, skipped: 'failed', error: error.message };
    }
}

/** 停止受任务托管的机器人（含监督循环） */
async function stop() {
    if (!isWindows()) throw new Error('当前系统不支持开机自启（仅 Windows）');
    await runPowerShell(`Stop-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue; Write-Output 'OK'`);
    return { stopped: true };
}

module.exports = {
    TASK_NAME,
    SERVICE_PORT,
    supervisorScript,
    buildRegisterCommand,
    buildStatusCommand,
    currentWindowsUser,
    getStatus,
    install,
    ensureInstalled,
    isWindows,
    start,
    stop,
    uninstall,
};
