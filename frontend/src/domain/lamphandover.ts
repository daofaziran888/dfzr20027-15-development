import type { EntryRow } from '@/data/types'

/**
 * 换灯交接凭证领域
 *
 * 照明设备停用后，用换灯交接凭证办理同一点位的替件交接，并在交班核验通过后
 * 关闭原设备的巡检缺项。替件状态随「接领 → 点亮 → 交班核验」流转；旧灯停用
 * 后进入维修交接；借调替件未走收回/核验流程前，不能回到随意领用状态。
 */

export const MODULE = 'lamphandover'
export const ENTITY = '换灯交接凭证'
export const NAME = '换灯交接'
export const OPERATION_TERM = '提交确认'

export const FIELDS = [
  '凭证编号', '原灯设备编号', '替件编号', '点位编号', '点位名称',
  '接领人', '接领时间', '出库联编号', '试亮结果',
  '安装接电人', '安装签认时间', '复电回执编号', '处置去向',
  '交班核验人', '核验时间', '备注',
]
export const REQUIRED_FIELDS = ['凭证编号', '原灯设备编号', '替件编号', '点位编号']

export const STATUS_ORDER = [
  '草稿', '待接领', '已接领', '已试亮', '已安装',
  '值守备用', '已收回', '交班已核验', '已撤回',
]

/** 库房替件备件基数：下一笔出库可用数据此扣减/回补。 */
export const TOTAL_REPLACEMENT_STOCK = 4

/** 出库联已开、实物被冻结，不能再发给别人的状态。 */
export const FROZEN_STATUSES = ['待接领']
/** 已接领出库后的占用状态：借调中的替件不能回到随意领用状态。 */
export const BORROWED_OCCUPIED_STATUSES = ['已接领', '已试亮', '已安装', '值守备用', '交班已核验']
/** 收回回库：备件可以再发给下个暗点。 */
export const RETURNED_STATUS = '已收回'
/** 凭证终态。 */
export const TERMINAL_STATUSES = ['交班已核验', '已收回', '已撤回']

export const ACTION_RULES: Record<string, string> = {
  提交确认: '待接领',
  接领出库: '已接领',
  点亮试亮: '已试亮',
  安装签认: '已安装',
  交班核验: '交班已核验',
  收回备件: '已收回',
  转值守备用: '值守备用',
  撤回记录: '已撤回',
}

/** 事件型动作：登记原灯复电回执，不改变凭证当前状态（可能晚到、可能重送）。 */
export const RECEIPT_ACTION = '登记复电回执'

/** 各动作允许的来源状态；试亮不是安装的前置硬条件，但安装签认必须已接领出库。 */
const ALLOWED_FROM: Record<string, string[]> = {
  提交确认: ['草稿'],
  接领出库: ['待接领'],
  点亮试亮: ['已接领'],
  安装签认: ['已接领', '已试亮'],
  交班核验: ['已安装'],
  收回备件: ['已接领', '已试亮'],
  转值守备用: ['已接领', '已试亮'],
  撤回记录: ['草稿', '待接领'],
}

export type HandoverContext = Record<string, string>

export type HandoverTransitionResult = {
  ok: boolean
  message: string
  vouchers: EntryRow[]
  lights: EntryRow[]
  patrols: EntryRow[]
  /** 本动作对库房可用数的影响：接领 -1，收回回库 +1，其余 0。 */
  stockDelta: number
  /** 本动作是否闭环了原设备的巡检缺项。 */
  gapClosed: boolean
}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

/** 是否已有接电人及点位的安装签认（交班核验后同样视为已安装）。 */
export function isInstalled(row: EntryRow): boolean {
  return (
    ['已安装', '交班已核验'].includes(String(row.status)) &&
    !!String(row['安装接电人'] ?? '').trim() &&
    !!String(row['点位编号'] ?? '').trim()
  )
}

/** 仅完成试亮、尚无安装签认：试亮只能证明灯能点亮，不能证明装在桥头。 */
export function isTrialLitOnly(row: EntryRow): boolean {
  return String(row.status) === '已试亮' && !isInstalled(row)
}

/**
 * 借调替件能否回到自由领用池：只有收回回库（或尚未出库的草稿）可以；
 * 已接领、试亮、安装、值守备用、已核验的替件一律不能随意领用。
 */
export function canBeFreelyIssued(row: EntryRow): boolean {
  return String(row.status) === RETURNED_STATUS || String(row.status) === '草稿'
}

/** 库房下一笔出库的可用数：冻结与借用占用都扣减，收回回库的自动回补。 */
export function availableReplacementStock(total: number, rows: EntryRow[]): number {
  const occupied = rows.filter((row) =>
    [...FROZEN_STATUSES, ...BORROWED_OCCUPIED_STATUSES].includes(String(row.status)),
  ).length
  return Math.max(0, total - occupied)
}

function stockDeltaOf(action: string): number {
  if (action === '接领出库') return -1
  if (action === '收回备件') return 1
  return 0
}

/** 原灯复电回执登记：晚到可补登，重送按幂等处理，已有的安装签认一律保留不回滚。 */
export function applyPowerReceipt(
  rows: EntryRow[],
  id: number,
  receiptNo: string,
  receiptTime = '',
): HandoverTransitionResult {
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return fail(rows, [], [], `没有找到编号为 ${id} 的换灯交接凭证`)
  }
  const row = rows[index]
  if (['草稿', '已撤回'].includes(String(row.status))) {
    return fail(rows, [], [], `凭证当前状态「${row.status}」不能登记复电回执`)
  }
  const no = receiptNo.trim()
  if (!no) {
    return fail(rows, [], [], '登记复电回执必须提供回执编号')
  }
  // 重送同一张回执：幂等受理，凭证原样保留，安装签认不受影响。
  if (String(row['复电回执编号'] ?? '') === no) {
    return {
      ok: true,
      message: `复电回执 ${no} 已登记过，重复送达按幂等处理，安装与签认记录保留`,
      vouchers: rows,
      lights: [],
      patrols: [],
      stockDelta: 0,
      gapClosed: false,
    }
  }
  const updated: EntryRow = {
    ...row,
    复电回执编号: no,
    复电回执时间: receiptTime,
  }
  const next = [...rows]
  next[index] = updated
  const installed = isInstalled(row)
  return {
    ok: true,
    message: installed
      ? `原灯复电回执 ${no} 已登记；安装签认保留，不作回滚`
      : `原灯复电回执 ${no} 已登记；替件尚未安装，现场处置继续推进`,
    vouchers: next,
    lights: [],
    patrols: [],
    stockDelta: 0,
    gapClosed: false,
  }
}

function fail(
  vouchers: EntryRow[],
  lights: EntryRow[],
  patrols: EntryRow[],
  message: string,
): HandoverTransitionResult {
  return { ok: false, message, vouchers, lights, patrols, stockDelta: 0, gapClosed: false }
}

/**
 * 换灯交接动作流转（纯函数，不碰存储）。
 * 同步输出旧灯维修交接与巡检缺项闭环的联动结果，由 local-service 统一落盘。
 */
export function transitionHandover(
  vouchers: EntryRow[],
  lights: EntryRow[],
  patrols: EntryRow[],
  id: number,
  action: string,
  context: HandoverContext = {},
): HandoverTransitionResult {
  if (action === RECEIPT_ACTION) {
    return applyPowerReceipt(vouchers, id, context['复电回执编号'] ?? '', context['复电回执时间'] ?? context['时间'] ?? '')
  }

  const index = vouchers.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return fail(vouchers, lights, patrols, `没有找到编号为 ${id} 的换灯交接凭证`)
  }
  const row = vouchers[index]

  const target = ACTION_RULES[action]
  if (!target) {
    return fail(vouchers, lights, patrols, `${ENTITY}没有登记「${action}」这个动作`)
  }
  const allowedFrom = ALLOWED_FROM[action] ?? []
  if (!allowedFrom.includes(String(row.status))) {
    return fail(vouchers, lights, patrols, `凭证当前状态「${row.status}」不能执行「${action}」`)
  }
  if (!String(row['点位编号'] ?? '').trim()) {
    return fail(vouchers, lights, patrols, '凭证缺少点位编号，无法办理同一点位交接')
  }

  const pick = (field: string): string => (context[field] ?? String(row[field] ?? '')).trim()
  if (action === '接领出库' && !pick('接领人')) {
    return fail(vouchers, lights, patrols, '接领出库必须登记接领人，并核实出库联')
  }
  if (action === '安装签认' && !pick('安装接电人')) {
    return fail(vouchers, lights, patrols, '安装签认必须登记接电人，试亮合格不能替代安装签认')
  }
  if (action === '交班核验' && !pick('交班核验人')) {
    return fail(vouchers, lights, patrols, '交班核验必须登记核验人')
  }

  // 借调占用校验：同一替件未收回/未核验前，不能被第二张凭证重新领用。
  if (action === '接领出库') {
    const busy = vouchers.some(
      (other) =>
        Number(other.id) !== Number(row.id) &&
        String(other['替件编号']) === String(row['替件编号']) &&
        [...FROZEN_STATUSES, ...BORROWED_OCCUPIED_STATUSES].includes(String(other.status)),
    )
    if (busy) {
      return fail(
        vouchers,
        lights,
        patrols,
        `替件 ${row['替件编号']} 已在借用流程中，未收回或交班核验前不能重新领用`,
      )
    }
  }

  const now = context['时间'] ?? ''
  const updated: EntryRow = {
    ...row,
    status: target,
    pending: !TERMINAL_STATUSES.includes(target),
    abnormal: action === '撤回记录',
  }
  if (action === '接领出库') {
    updated['接领人'] = pick('接领人')
    updated['接领时间'] = now
    updated['出库联编号'] = pick('出库联编号') || String(row['出库联编号'] ?? '')
    updated['处置去向'] = '待安装'
  }
  if (action === '点亮试亮') {
    updated['试亮结果'] = context['试亮结果']?.trim() || `试亮合格（${now}）`
  }
  if (action === '安装签认') {
    updated['安装接电人'] = pick('安装接电人')
    updated['安装签认时间'] = now
    updated['处置去向'] = '已安装'
  }
  if (action === '收回备件') {
    updated['处置去向'] = '收回回库'
  }
  if (action === '转值守备用') {
    updated['处置去向'] = '值守备用'
  }
  if (action === '交班核验') {
    updated['交班核验人'] = pick('交班核验人')
    updated['核验时间'] = now
  }

  const nextVouchers = [...vouchers]
  nextVouchers[index] = updated

  // 联动一：替件接领出库顶岗，原灯停用并进入维修交接。
  let nextLights = lights
  if (action === '接领出库') {
    nextLights = lights.map((lightRow) =>
      String(lightRow['设备编号']) === String(row['原灯设备编号'])
        ? {
            ...lightRow,
            status: '维修交接中',
            abnormal: true,
            备注: `${lightRow['备注'] ? String(lightRow['备注']) + '；' : ''}停用后进入维修交接，顶岗替件 ${row['替件编号']}（凭证 ${row['凭证编号']}）`,
          }
        : lightRow,
    )
  }

  // 联动二：已安装凭证通过交班核验，关闭原设备在同一点位的巡检缺项。
  let nextPatrols = patrols
  let gapClosed = false
  if (action === '交班核验' && isInstalled(updated)) {
    nextPatrols = patrols.map((patrolRow) => {
      const matched =
        String(patrolRow['点位编号']) === String(row['点位编号']) &&
        patrolRow.abnormal &&
        !String(patrolRow['闭环凭证'] ?? '').trim()
      if (!matched) return patrolRow
      gapClosed = true
      return {
        ...patrolRow,
        abnormal: false,
        闭环凭证: String(row['凭证编号']),
        备注: `${patrolRow['备注'] ? String(patrolRow['备注']) + '；' : ''}照明缺项已由换灯交接凭证 ${row['凭证编号']} 闭环`,
      }
    })
  }

  return {
    ok: true,
    message: `凭证${action}完成，当前状态「${target}」`,
    vouchers: nextVouchers,
    lights: nextLights,
    patrols: nextPatrols,
    stockDelta: stockDeltaOf(action),
    gapClosed,
  }
}

export type ReopenCheck = {
  key: string
  替件编号: string
  点位编号: string
  voucherIds: number[]
  firstId: number
  responsible: string[]
  /** 同一替件在同一点位被接领多次。 */
  duplicate: boolean
  /** 同一替件在多个点位各被接领一次，实物位置冲突。 */
  crossPointConflict: boolean
  finding: string
}

/**
 * 手机重开/离线恢复后的接领核实：按「替件」核对实物与责任人，
 * 识别重复接领与跨点位冲突，每个替件一条核实结论，首笔接领为准。
 */
export function reconcileReopen(rows: EntryRow[]): ReopenCheck[] {
  const active = rows.filter((item) =>
    ['已接领', '已试亮', '已安装', '值守备用', '交班已核验', '已收回'].includes(String(item.status)),
  )
  const groups = new Map<string, EntryRow[]>()
  for (const item of active) {
    const part = String(item['替件编号'])
    groups.set(part, [...(groups.get(part) ?? []), item])
  }

  return [...groups.entries()].map(([part, group]) => {
    const ordered = [...group].sort((a, b) => Number(a.id) - Number(b.id))
    const points = [...new Set(ordered.map((item) => String(item['点位编号'])))]
    // 同替件同点位出现多笔，即重复接领。
    const partPointCount = new Map<string, number>()
    for (const item of ordered) {
      const point = String(item['点位编号'])
      partPointCount.set(point, (partPointCount.get(point) ?? 0) + 1)
    }
    const duplicate = [...partPointCount.values()].some((count) => count > 1)
    const crossPointConflict = points.length > 1
    let finding: string
    if (duplicate && crossPointConflict) {
      finding = '同一点位重复接领且替件跨点位出现，需现场核实实物位置与责任人'
    } else if (duplicate) {
      finding = '同一点位重复接领，以首笔为准核实实物与责任人'
    } else if (crossPointConflict) {
      finding = '同一替件在多个点位接领，实物存在冲突，需现场核实在位情况'
    } else {
      finding = '单笔接领，核实实物在位与责任人'
    }
    return {
      key: part,
      替件编号: part,
      点位编号: points.join('、'),
      voucherIds: ordered.map((item) => Number(item.id)),
      firstId: Number(ordered[0].id),
      responsible: [...new Set(ordered.map((item) => String(item['接领人'] ?? '')).filter(Boolean))],
      duplicate,
      crossPointConflict,
      finding,
    }
  })
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}台账`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    totalStock: TOTAL_REPLACEMENT_STOCK,
    available: availableReplacementStock(TOTAL_REPLACEMENT_STOCK, rows),
    occupied: rows.filter((row) =>
      [...FROZEN_STATUSES, ...BORROWED_OCCUPIED_STATUSES].includes(String(row.status)),
    ).length,
    installed: rows.filter((row) => isInstalled(row)).length,
    closed: rows.filter((row) => String(row.status) === '交班已核验').length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}
