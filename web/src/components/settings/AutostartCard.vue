<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

interface AutostartStatus {
  supported: boolean
  installed: boolean
  state: string
  lastRunTime: string
  lastTaskResult: string
  portPid: string
  scriptPath: string
  logPath: string
  logTail: string[]
  error?: string
}

/**
 * 开机自启（Windows 计划任务）卡片。
 *
 * 开关 = 安装/卸载「登录即启动」的任务；任务动作是 core/scripts/bot-supervisor.ps1，
 * 内部是监督循环，bot 进程退出后 30 秒自动拉起。
 *
 * 这张卡片放在设置页与后台「系统配置」两处：它是机器级开关（管的是机器人进程，
 * 不是某个账号），但用户通常是从设置页找过来的。
 */
const autostart = ref<AutostartStatus | null>(null)
const autostartLoading = ref(false)
const autostartError = ref('')
const autostartEnabled = ref(false)

const autostartStateText = computed(() => {
  const status = autostart.value
  if (!status) return '读取中…'
  if (!status.supported) return '当前系统不支持'
  if (!status.installed) return '未安装'
  if (status.state === 'Running') return '运行中'
  if (status.state === 'Ready') return '已就绪（未运行）'
  return status.state || '未知'
})

async function loadAutostart() {
  autostartLoading.value = true
  try {
    const { data } = await api.get('/api/admin/autostart')
    const status = (data?.status || null) as AutostartStatus | null
    autostart.value = status
    autostartEnabled.value = !!status?.installed
    autostartError.value = status?.error || ''
  } catch (e: any) {
    autostartError.value = e?.response?.data?.error || e?.message || '读取开机自启状态失败'
  } finally {
    autostartLoading.value = false
  }
}

async function runAutostartAction(action: 'install' | 'uninstall' | 'start' | 'stop') {
  autostartLoading.value = true
  autostartError.value = ''
  try {
    const { data } = await api.post('/api/admin/autostart', { action })
    const status = (data?.status || null) as AutostartStatus | null
    if (status) {
      autostart.value = status
      autostartEnabled.value = !!status.installed
    }
  } catch (e: any) {
    autostartError.value = e?.response?.data?.error || e?.message || '操作失败'
  } finally {
    autostartLoading.value = false
  }
}

async function toggleAutostart(next: boolean | undefined) {
  if (next) await runAutostartAction('install')
  else await runAutostartAction('uninstall')
}

onMounted(loadAutostart)
</script>

<template>
  <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
    <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
      <div class="i-carbon-power" />
      开机自启
    </h4>

    <div v-if="autostart && !autostart.supported" class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:bg-gray-900/40 dark:text-gray-300">
      当前系统不支持开机自启（仅 Windows 可用）。
    </div>

    <div v-else class="space-y-3">
      <BaseSwitch
        :model-value="autostartEnabled"
        :disabled="autostartLoading"
        label="开机自动启动机器人"
        @update:model-value="toggleAutostart"
      />

      <div class="grid gap-3 md:grid-cols-3">
        <div class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            任务状态
          </div>
          <div class="mt-1 font-semibold">
            {{ autostartStateText }}
          </div>
        </div>
        <div class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            上次运行
          </div>
          <div class="mt-1 font-semibold">
            {{ autostart?.lastRunTime || '—' }}
          </div>
        </div>
        <div class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            机器人进程
          </div>
          <div class="mt-1 font-semibold">
            {{ autostart?.portPid ? `PID ${autostart.portPid}` : '未运行' }}
          </div>
        </div>
      </div>

      <div class="mb-1 rounded-2xl bg-gray-50 px-4 py-3 text-xs text-gray-500 dark:bg-gray-900/40 dark:text-gray-400">
        开启后注册一个 Windows 计划任务（登录即启动，隐藏窗口运行）；机器人进程意外退出会在 30 秒内自动拉起。
        注销登录后任务会随之结束，需要「登录自启」以外的方式长期驻留时，得用管理员身份注册（S4U）。
      </div>

      <div v-if="autostartError" class="rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
        {{ autostartError }}
      </div>

      <div v-if="autostart?.logTail?.length" class="rounded-2xl bg-gray-50 px-4 py-3 text-xs text-gray-500 dark:bg-gray-900/40 dark:text-gray-400">
        <div class="mb-1">
          监督日志（{{ autostart.logPath }}）
        </div>
        <div v-for="line in autostart.logTail.slice(-5)" :key="line" class="font-mono">
          {{ line }}
        </div>
      </div>

      <div class="mt-3 flex flex-wrap justify-end gap-2">
        <BaseButton
          variant="secondary"
          size="sm"
          :loading="autostartLoading"
          @click="loadAutostart"
        >
          刷新状态
        </BaseButton>
        <BaseButton
          variant="secondary"
          size="sm"
          :loading="autostartLoading"
          @click="runAutostartAction('start')"
        >
          立即启动
        </BaseButton>
        <BaseButton
          variant="secondary"
          size="sm"
          :loading="autostartLoading"
          @click="runAutostartAction('stop')"
        >
          立即停止
        </BaseButton>
      </div>
    </div>
  </div>
</template>
