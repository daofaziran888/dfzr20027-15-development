/**
 * 换灯交接凭证 — 关键业务逻辑测试
 * 覆盖：试亮与安装的区分、复电回执幂等、库存两种处置口径、
 * 借调占用与重复/跨点接领核实、旧灯维修交接、巡检缺项闭环。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import * as h from '../src/domain/lamphandover'
import * as light from '../src/domain/light'
import { SEED_ROWS } from '../src/data/seed'
import { listRows, resetRows, saveRows } from '../src/data/local-store'
import { createEntry, runAction } from '../src/api/local-service'
import type { EntryRow } from '../src/data/types'

function voucher(partial: Partial<EntryRow> = {}): EntryRow {
  return {
    id: 1,
    status: '草稿',
    pending: true,
    abnormal: false,
    凭证编号: 'HD-T-001',
    原灯设备编号: 'LT-005',
    替件编号: 'LT-R07',
    点位编号: 'PT-BJ-01',
    点位名称: '桥头',
    ...partial,
  }
}

function run(
  rows: EntryRow[],
  row: EntryRow,
  action: string,
  context: Record<string, string> = {},
  lights: EntryRow[] = [],
  patrols: EntryRow[] = [],
) {
  const withRow = rows.some((item) => item.id === row.id) ? rows : [...rows, row]
  return h.transitionHandover(withRow, lights, patrols, row.id, action, context)
}

describe('换灯交接 - 试亮不等于安装', () => {
  it('已试亮但无接电人安装签认时，不算已安装', () => {
    const row = voucher({ status: '已试亮' })
    expect(h.isTrialLitOnly(row)).toBe(true)
    expect(h.isInstalled(row)).toBe(false)
  })

  it('安装签认必须登记接电人，缺接电人时拒绝', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = h.transitionHandover([row], [], [], 1, '安装签认', { 时间: '2026-12-08 20:00' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('接电人')
    expect(result.vouchers[0].status).toBe('已试亮')
  })

  it('有接电人及点位的安装签认才进入已安装', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = h.transitionHandover([row], [], [], 1, '安装签认', {
      安装接电人: '何涛',
      时间: '2026-12-08 20:05',
    })
    expect(result.ok).toBe(true)
    expect(result.vouchers[0].status).toBe('已安装')
    expect(h.isInstalled(result.vouchers[0])).toBe(true)
  })

  it('安装签认也允许从已接领直接办理，不强制先试亮', () => {
    const row = voucher({ id: 1, status: '已接领' })
    const result = h.transitionHandover([row], [], [], 1, '安装签认', { 安装接电人: '何涛' })
    expect(result.ok).toBe(true)
    expect(result.vouchers[0].status).toBe('已安装')
  })
})

describe('换灯交接 - 复电回执', () => {
  it('晚到的复电回执可登记，但不会把未安装的替件推成已安装', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = h.applyPowerReceipt([row], 1, 'FD-801', '2026-12-08 20:10')
    expect(result.ok).toBe(true)
    expect(result.vouchers[0]['复电回执编号']).toBe('FD-801')
    expect(result.vouchers[0].status).toBe('已试亮')
    expect(h.isInstalled(result.vouchers[0])).toBe(false)
  })

  it('重送同一回执按幂等处理，已有的安装签认保留不回滚', () => {
    const row = voucher({
      id: 1,
      status: '已安装',
      安装接电人: '何涛',
      安装签认时间: '2026-12-08 20:05',
      复电回执编号: 'FD-801',
      复电回执时间: '2026-12-08 20:10',
    })
    const first = h.applyPowerReceipt([row], 1, 'FD-801', '2026-12-08 20:10')
    expect(first.ok).toBe(true)
    expect(first.message).toContain('幂等')
    const again = h.applyPowerReceipt(first.vouchers, 1, 'FD-801', '2026-12-08 20:30')
    expect(again.ok).toBe(true)
    expect(again.vouchers[0].status).toBe('已安装')
    expect(again.vouchers[0]['安装接电人']).toBe('何涛')
    expect(again.vouchers[0]['复电回执时间']).toBe('2026-12-08 20:10')
  })

  it('回执编号缺失时拒绝登记', () => {
    const row = voucher({ id: 1, status: '已接领' })
    const result = h.applyPowerReceipt([row], 1, '   ')
    expect(result.ok).toBe(false)
  })
})

describe('换灯交接 - 未安装的两种现场处置与库房可用数', () => {
  const total = h.TOTAL_REPLACEMENT_STOCK

  it('接领出库冻结一个库存，旧灯同步进维修交接', () => {
    const row = voucher({ id: 1, status: '待接领' })
    const lights: EntryRow[] = [
      { id: 9, status: '已确认', pending: false, abnormal: false, 设备编号: 'LT-005' },
    ]
    const before = h.availableReplacementStock(total, [])
    const result = run([], row, '接领出库', { 接领人: '周凯', 时间: 't1' }, lights)
    expect(result.ok).toBe(true)
    expect(result.stockDelta).toBe(-1)
    expect(result.lights[0].status).toBe('维修交接中')
    expect(result.lights[0].abnormal).toBe(true)
    // 接领后替件进入占用，库房下一笔出库可用数减一
    expect(h.availableReplacementStock(total, result.vouchers)).toBe(before - 1)
  })

  it('未安装可收回备件回库，下一笔出库可用数回补', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = run([], row, '收回备件')
    expect(result.ok).toBe(true)
    expect(result.vouchers[0].status).toBe('已收回')
    expect(result.vouchers[0]['处置去向']).toBe('收回回库')
    expect(result.stockDelta).toBe(1)
    // 已收回不再占用库存
    expect(h.availableReplacementStock(total, result.vouchers)).toBe(total)
  })

  it('未安装也可留在桥头值守备用，库存不回补', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = run([], row, '转值守备用')
    expect(result.ok).toBe(true)
    expect(result.vouchers[0].status).toBe('值守备用')
    expect(result.vouchers[0]['处置去向']).toBe('值守备用')
    expect(result.stockDelta).toBe(0)
    expect(h.availableReplacementStock(total, result.vouchers)).toBe(total - 1)
  })

  it('值守备用的借调替件不能回到随意领用状态', () => {
    const standby = voucher({ id: 1, status: '值守备用' })
    const received = voucher({ id: 2, status: '已收回', 凭证编号: 'HD-T-002' })
    expect(h.canBeFreelyIssued(standby)).toBe(false)
    expect(h.canBeFreelyIssued(received)).toBe(true)
  })
})

describe('换灯交接 - 借调占用与重开手机核实', () => {
  it('同一替件未收回前，第二张凭证不能再次接领出库', () => {
    const first = voucher({
      id: 1,
      status: '已接领',
      凭证编号: 'HD-T-001',
      替件编号: 'LT-R07',
      点位编号: 'PT-BJ-01',
    })
    const second = voucher({
      id: 2,
      status: '待接领',
      凭证编号: 'HD-T-002',
      替件编号: 'LT-R07',
      点位编号: 'PT-DH-03',
    })
    const result = h.transitionHandover([first, second], [], [], 2, '接领出库', { 接领人: '马超' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('不能重新领用')
  })

  it('重开手机后从桥头与另一暗点各领一次：识别跨点位冲突并核实实物责任人', () => {
    const rows: EntryRow[] = [
      voucher({
        id: 1,
        status: '已接领',
        凭证编号: 'HD-T-001',
        替件编号: 'LT-R07',
        点位编号: 'PT-BJ-01',
        接领人: '周凯',
      }),
      voucher({
        id: 2,
        status: '已接领',
        凭证编号: 'HD-T-002',
        替件编号: 'LT-R07',
        点位编号: 'PT-DH-03',
        接领人: '马超',
      }),
    ]
    const findings = h.reconcileReopen(rows)
    const conflict = findings.find((item) => item.替件编号 === 'LT-R07' && item.crossPointConflict)
    expect(conflict).toBeTruthy()
    expect(conflict?.responsible).toEqual(['周凯', '马超'])
  })

  it('同一点位重复接领标记 duplicate，以首笔为准且库存只占用一次', () => {
    const rows: EntryRow[] = [
      voucher({ id: 1, status: '已接领', 凭证编号: 'HD-T-001', 接领人: '周凯' }),
      voucher({ id: 2, status: '已接领', 凭证编号: 'HD-T-002', 接领人: '周凯' }),
    ]
    const findings = h.reconcileReopen(rows)
    expect(findings).toHaveLength(1)
    expect(findings[0].duplicate).toBe(true)
    expect(findings[0].firstId).toBe(1)
    expect(h.availableReplacementStock(h.TOTAL_REPLACEMENT_STOCK, rows)).toBe(
      h.TOTAL_REPLACEMENT_STOCK - 2,
    )
  })
})

describe('换灯交接 - 交班核验闭环巡检缺项', () => {
  it('已安装凭证交班核验后关闭同点位异常巡检，其它点位不受影响', () => {
    const row = voucher({
      id: 1,
      status: '已安装',
      安装接电人: '何涛',
    })
    const patrols: EntryRow[] = [
      { id: 10, status: '已确认', pending: false, abnormal: true, 点位编号: 'PT-BJ-01' },
      { id: 11, status: '已确认', pending: false, abnormal: true, 点位编号: 'PT-DH-03' },
    ]
    const result = h.transitionHandover([row], [], patrols, 1, '交班核验', { 交班核验人: '刘建国' })
    expect(result.ok).toBe(true)
    expect(result.gapClosed).toBe(true)
    expect(result.vouchers[0].status).toBe('交班已核验')
    expect(result.vouchers[0].pending).toBe(false)
    expect(result.patrols.find((item) => item.id === 10)?.abnormal).toBe(false)
    expect(result.patrols.find((item) => item.id === 10)?.['闭环凭证']).toBe('HD-T-001')
    expect(result.patrols.find((item) => item.id === 11)?.abnormal).toBe(true)
  })

  it('未安装的凭证不能交班核验', () => {
    const row = voucher({ id: 1, status: '已试亮' })
    const result = h.transitionHandover([row], [], [], 1, '交班核验', { 交班核验人: '刘建国' })
    expect(result.ok).toBe(false)
    expect(result.gapClosed).toBe(false)
  })
})

describe('换灯交接 - 校验与状态机', () => {
  it('缺少原灯、替件或点位编号时校验不通过', () => {
    const missing = h.validate({ 凭证编号: 'HD-X', 原灯设备编号: '', 替件编号: '', 点位编号: '' })
    expect(missing).toContain('原灯设备编号')
    expect(missing).toContain('替件编号')
    expect(missing).toContain('点位编号')
  })

  it('终态凭证不能再执行流转动作', () => {
    const row = voucher({ id: 1, status: '交班已核验' })
    const result = h.transitionHandover([row], [], [], 1, '收回备件')
    expect(result.ok).toBe(false)
  })

  it('未登记动作直接拒绝', () => {
    const row = voucher({ id: 1, status: '待接领' })
    const result = h.transitionHandover([row], [], [], 1, '随便操作')
    expect(result.ok).toBe(false)
  })

  it('照明设备停用与维修交接状态不计入可用灯具', () => {
    expect(light.isUnavailable({ id: 1, status: '维修交接中', pending: true, abnormal: true })).toBe(true)
    expect(light.isUnavailable({ id: 2, status: '已确认', pending: false, abnormal: false })).toBe(false)
  })
})

describe('换灯交接 - local-service 联动落盘', () => {
  beforeEach(() => {
    resetRows('lamphandover')
    resetRows('light')
    resetRows('patrol')
  })

  it('种子数据含 L7 桥头场景：已试亮凭证与在途复电回执', () => {
    const rows = listRows('lamphandover')
    const l7 = rows.find((row) => row['凭证编号'] === 'HD-2026-001')
    expect(l7?.status).toBe('已试亮')
    expect(l7?.['安装接电人']).toBe('')
    expect(l7?.['复电回执编号']).toBe('')
    expect(h.isTrialLitOnly(l7 as EntryRow)).toBe(true)
    const old = listRows('light').find((row) => row['设备编号'] === 'LT-005')
    expect(old?.status).toBe('维修交接中')
  })

  it('完整交接链路：接领→试亮→回执晚到→安装→核验，闭环巡检缺项', () => {
    const created = createEntry('lamphandover', {
      凭证编号: 'HD-IT-001',
      原灯设备编号: 'LT-001',
      替件编号: 'LT-R11',
      点位编号: 'PT-XC-05',
      点位名称: '新城区泵站',
    })
    expect(created.ok).toBe(true)
    const id = listRows('lamphandover').find((row) => row['凭证编号'] === 'HD-IT-001')!.id

    expect(runAction('lamphandover', id, '提交确认').ok).toBe(true)
    expect(runAction('lamphandover', id, '接领出库', { 接领人: '周凯' }).ok).toBe(true)
    expect(runAction('lamphandover', id, '点亮试亮', {}).ok).toBe(true)
    // 原灯复电回执此时才传回来
    const receipt = runAction('lamphandover', id, '登记复电回执', { 复电回执编号: 'FD-902' })
    expect(receipt.ok).toBe(true)
    // 回执没有改变替件状态
    expect(listRows('lamphandover').find((row) => row.id === id)?.status).toBe('已试亮')

    const install = runAction('lamphandover', id, '安装签认', { 安装接电人: '何涛' })
    expect(install.ok).toBe(true)
    // 重送原复电消息：安装保留
    const again = runAction('lamphandover', id, '登记复电回执', { 复电回执编号: 'FD-902' })
    expect(again.ok).toBe(true)
    expect(listRows('lamphandover').find((row) => row.id === id)?.status).toBe('已安装')

    // 该点位的巡检缺项（现场先于换灯完成登记）
    const gapId = Math.max(0, ...listRows('patrol').map((row) => Number(row.id))) + 1
    saveRows('patrol', [
      ...listRows('patrol'),
      {
        id: gapId,
        status: '已确认',
        pending: false,
        abnormal: true,
        点位编号: 'PT-XC-05',
        检查日期: '2026-12-08',
        检查员: '何涛',
      },
    ])

    const verify = runAction('lamphandover', id, '交班核验', { 交班核验人: '刘建国' })
    expect(verify.ok).toBe(true)
    expect(verify.message).toContain('巡检缺项已闭环')
    const done = listRows('lamphandover').find((row) => row.id === id)
    expect(done?.status).toBe('交班已核验')
    expect(done?.pending).toBe(false)
    // 原灯已进维修交接
    expect(listRows('light').find((row) => row['设备编号'] === 'LT-001')?.status).toBe('维修交接中')
  })

  it('未安装收回备件后，替件可发给下个暗点；值守备用则不行', () => {
    const rows = SEED_ROWS.lamphandover.map((row) => ({ ...row }))
    const l7 = rows.find((row) => row['凭证编号'] === 'HD-2026-001')!
    const back = h.transitionHandover(rows, [], [], l7.id, '收回备件')
    expect(back.ok).toBe(true)
    expect(h.canBeFreelyIssued(back.vouchers.find((row) => row.id === l7.id)!)).toBe(true)

    const standby = h.transitionHandover(
      SEED_ROWS.lamphandover.map((row) => ({ ...row })),
      [],
      [],
      l7.id,
      '转值守备用',
    )
    expect(standby.ok).toBe(true)
    expect(h.canBeFreelyIssued(standby.vouchers.find((row) => row.id === l7.id)!)).toBe(false)
  })

  it('领域快照输出库存口径：总数、占用与可用数', () => {
    const snap = h.domainSnapshot(SEED_ROWS.lamphandover)
    expect(snap.totalStock).toBe(h.TOTAL_REPLACEMENT_STOCK)
    // 已试亮、待接领各占用一件；草稿不占用
    expect(snap.occupied).toBe(2)
    expect(snap.available).toBe(h.TOTAL_REPLACEMENT_STOCK - 2)
    expect(snap.byStatus['已试亮']).toBe(1)
  })
})
