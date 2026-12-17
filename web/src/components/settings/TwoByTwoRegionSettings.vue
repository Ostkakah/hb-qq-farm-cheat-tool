<script setup lang="ts">
import { computed } from 'vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

const props = withDefaults(defineProps<{
  /** 2x2 优先种植总开关 */
  prioritize2x2Crops?: boolean
}>(), {
  prioritize2x2Crops: false,
})
const emit = defineEmits<{ enableTwoByTwo: [] }>()
const region = defineModel<{ enabled: boolean, landIds: number[] }>('region', { required: true })
const FARM_COLUMNS = 4
const FARM_ROWS = 6
const TOTAL_LANDS = FARM_COLUMNS * FARM_ROWS

/** 地块 ID 按行递增：第 1 行 1-4，第 2 行 5-8 …… */
const cells = computed(() => Array.from({ length: TOTAL_LANDS }, (_, index) => ({
  landId: index + 1,
})))

const selectedIds = computed(() => new Set(region.value?.landIds || []))

/**
 * 可成组的 2x2 区块：四块地相邻且全部落在所选区域内。
 * 与后端 build2x2LandGroups 的组网规则一致（锚点为左下角）。
 */
const groupBlocks = computed(() => {
  const selected = selectedIds.value
  const blocks: number[][] = []
  for (let bottomRow = 1; bottomRow < FARM_ROWS; bottomRow++) {
    for (let column = 0; column < FARM_COLUMNS - 1; column++) {
      const master = bottomRow * FARM_COLUMNS + column + 1
      const landIds = [master, master + 1, master - FARM_COLUMNS, master - FARM_COLUMNS + 1]
      if (landIds.every(id => selected.has(id)))
        blocks.push(landIds)
    }
  }
  return blocks
})

const groupLandIds = computed(() => new Set(groupBlocks.value.flat()))

function isSelected(landId: number) {
  return selectedIds.value.has(landId)
}

function isInGroup(landId: number) {
  return groupLandIds.value.has(landId)
}

function toggleLand(landId: number) {
  const next = new Set(selectedIds.value)
  if (next.has(landId))
    next.delete(landId)
  else
    next.add(landId)
  region.value = { enabled: region.value?.enabled === true, landIds: [...next].sort((a, b) => a - b) }
}

/** 只保留能成组的 2x2 区块，清掉其余零散地块。 */
function keepOnlyGroups() {
  const landIds = [...groupLandIds.value].sort((a, b) => a - b)
  region.value = { enabled: region.value?.enabled === true, landIds }
}

function clearAll() {
  region.value = { enabled: region.value?.enabled === true, landIds: [] }
}

function selectAll() {
  region.value = {
    enabled: region.value?.enabled === true,
    landIds: cells.value.map(cell => cell.landId),
  }
}
</script>

<template>
  <section class="border border-gray-100 rounded-lg p-4 space-y-3 dark:border-gray-700">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="text-sm text-gray-700 font-medium dark:text-gray-300">
          2×2 优先种植区域
        </div>
        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
          开启后，只有选中的地块会种 2×2 作物；区域内没有四格作物时改种普通作物，区域外的土地一律不种 2×2。
        </p>
      </div>
      <BaseSwitch
        :model-value="region?.enabled === true"
        label="限定区域"
        @update:model-value="(v: boolean | undefined) => {
          region = { enabled: !!v, landIds: region?.landIds || [] };
          if (v) emit('enableTwoByTwo');
        }"
      />
    </div>

    <div v-if="region?.enabled" class="space-y-3">
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="text-gray-500 dark:text-gray-400">已选 {{ region.landIds.length }} 块</span>
        <span class="text-gray-500 dark:text-gray-400">可成组 {{ groupBlocks.length }} 个 2×2</span>
        <div class="ml-auto flex flex-wrap gap-2">
          <button type="button" class="border rounded px-2 py-1 dark:border-gray-600" @click="selectAll">
            全选
          </button>
          <button type="button" class="border rounded px-2 py-1 dark:border-gray-600 disabled:opacity-50" :disabled="groupBlocks.length === 0" @click="keepOnlyGroups">
            只留成组
          </button>
          <button type="button" class="border rounded px-2 py-1 dark:border-gray-600 disabled:opacity-50" :disabled="region.landIds.length === 0" @click="clearAll">
            清空
          </button>
        </div>
      </div>

      <div class="grid grid-cols-4 w-fit gap-1.5">
        <button
          v-for="cell in cells"
          :key="cell.landId"
          type="button"
          class="grid h-10 w-10 place-items-center border rounded text-xs tabular-nums transition"
          :class="[
            isInGroup(cell.landId)
              ? 'border-[var(--theme-primary)] bg-[color-mix(in_srgb,var(--theme-primary)_18%,transparent)] font-semibold text-gray-900 dark:text-gray-100'
              : isSelected(cell.landId)
                ? 'border-amber-400 bg-amber-50 text-amber-700 dark:border-amber-500 dark:bg-amber-500/20 dark:text-amber-300'
                : 'border-gray-200 bg-white text-gray-500 hover:border-gray-300 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400',
          ]"
          :aria-pressed="isSelected(cell.landId)"
          :title="`地块 #${cell.landId}${isInGroup(cell.landId) ? '（可成组 2×2）' : ''}`"
          @click="toggleLand(cell.landId)"
        >
          {{ cell.landId }}
        </button>
      </div>

      <p v-if="!props.prioritize2x2Crops" class="text-xs text-amber-600 dark:text-amber-400">
        「优先种植 2×2 作物」尚未开启，区域限定暂不生效。
      </p>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        深色为可成组的 2×2 区块，浅色为已选但凑不成整块的地块——这些地只会种普通作物。
      </p>
    </div>

    <p v-else class="text-xs text-gray-500 dark:text-gray-400">
      未限定区域时，2×2 作物按现有规则在全农场挑选（需同时开启「优先种植 2×2 作物」）。开启限定区域后，这里选中的地块就是唯一会种 2×2 的地方。
    </p>
  </section>
</template>
