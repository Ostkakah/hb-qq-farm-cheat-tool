<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import BaseSelect from '@/components/ui/BaseSelect.vue'

interface ShopSeed {
  seedId: number
  name: string
  requiredLevel: number
  locked?: boolean
  soldOut?: boolean
}

interface BagSeed {
  seedId: number
  name: string
  requiredLevel: number
  count: number
  plantSize?: number
}

const props = withDefaults(defineProps<{
  accountId?: string | number | null
  availableSeeds?: ShopSeed[]
}>(), {
  availableSeeds: () => [],
})

const overrides = defineModel<Record<string, { seedId: number }>>('overrides', { required: true })

const LAND_TYPES = [
  { value: 'blue', label: '蓝晶土地' },
  { value: 'purple', label: '紫晶土地' },
  { value: 'gold', label: '金土地' },
  { value: 'black', label: '黑土地' },
  { value: 'red', label: '红土地' },
  { value: 'normal', label: '普通土地' },
]

const bagSeeds = ref<BagSeed[]>([])
const loading = ref(false)
const error = ref('')
let requestId = 0

onBeforeUnmount(() => {
  requestId += 1
})

/** 商店可买的种子与背包里的种子合并，按名称+ID 去重。四格作物无法种在单格地块，不进入选项。 */
const seedOptions = computed(() => {
  const merged = new Map<number, { label: string, value: number }>()
  for (const seed of props.availableSeeds) {
    if (seed.locked || seed.soldOut)
      continue
    merged.set(seed.seedId, { label: `${seed.name} (Lv.${seed.requiredLevel})`, value: seed.seedId })
  }
  for (const seed of bagSeeds.value) {
    if ((seed.plantSize || 1) >= 2 || merged.has(seed.seedId))
      continue
    merged.set(seed.seedId, { label: `${seed.name} (Lv.${seed.requiredLevel})`, value: seed.seedId })
  }
  return [
    { label: '跟随全局种植策略', value: 0 },
    ...merged.values(),
  ]
})

function selectedSeedId(landType: string) {
  return Number(overrides.value?.[landType]?.seedId) || 0
}

function selectSeed(landType: string, value: string | number | undefined) {
  const seedId = Math.floor(Number(value) || 0)
  const next = { ...(overrides.value || {}) }
  if (seedId > 0)
    next[landType] = { seedId }
  else
    delete next[landType]
  overrides.value = next
}

const configuredCount = computed(() => Object.keys(overrides.value || {}).length)

async function refresh() {
  if (!props.accountId)
    return
  const request = ++requestId
  loading.value = true
  error.value = ''
  try {
    const res = await api.get('/api/bag/seeds', { headers: { 'x-account-id': props.accountId } })
    if (request !== requestId)
      return
    if (!res.data.ok)
      throw new Error(res.data.error || '读取背包失败')
    bagSeeds.value = res.data.data.seeds || []
  }
  catch (e) {
    if (request === requestId)
      error.value = e instanceof Error ? e.message : '读取背包失败'
  }
  finally {
    if (request === requestId)
      loading.value = false
  }
}

watch(() => props.accountId, () => {
  bagSeeds.value = []
  void refresh()
}, { immediate: true })
</script>

<template>
  <section class="border border-gray-100 rounded-lg p-4 space-y-3 dark:border-gray-700">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-sm text-gray-700 font-medium dark:text-gray-300">
        按土地类型指定种子
      </div>
      <div class="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span>已设置 {{ configuredCount }}/{{ LAND_TYPES.length }}</span>
        <button type="button" class="text-[var(--theme-primary)] disabled:opacity-50" :disabled="loading" @click="refresh">
          {{ loading ? '读取中…' : '刷新' }}
        </button>
      </div>
    </div>
    <p class="text-xs text-gray-500 dark:text-gray-400">
      指定后，该类型土地只种选中的种子（背包里没有时按需自动购买）；未指定的土地仍按上面的种植策略选种。四格作物不适用此项。
    </p>
    <p v-if="error" role="alert" class="text-xs text-red-500">
      {{ error }}
    </p>
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <BaseSelect
        v-for="land in LAND_TYPES"
        :key="land.value"
        :model-value="selectedSeedId(land.value)"
        :options="seedOptions"
        :label="land.label"
        @update:model-value="(v: string | number | undefined) => selectSeed(land.value, v)"
      />
    </div>
  </section>
</template>
