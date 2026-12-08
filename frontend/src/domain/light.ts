import type { EntryRow } from '@/data/types'

export const MODULE = 'light'
export const ENTITY = '照明设备'
export const NAME = '照明设备'
export const OPERATION_TERM = "提交确认"
export const FIELDS = ["设备编号", "类型", "存放位置", "电量状态", "上次测试", "可用时长", "负责人"]
export const REQUIRED_FIELDS = ["设备编号", "类型", "存放位置"]
// 停用与维修交接状态由换灯交接凭证联动写入：旧灯停用后进维修交接，修好再回到可用。
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已停用", "维修交接中", "已撤回"]
export const ACTION_RULES: Record<string, string> = {
  "提交确认": "待确认",
  "提交照明设备": "已确认",
  "停用设备": "已停用",
  "送修交接": "维修交接中",
  "修复回库": "已确认",
  "撤回记录": "已撤回",
}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

/** 已停用/维修交接中的灯具不再计入可调用照明设备。 */
export function isUnavailable(row: EntryRow): boolean {
  return ["已停用", "维修交接中"].includes(String(row.status))
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    unavailable: rows.filter((row) => isUnavailable(row)).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}
