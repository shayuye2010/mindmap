const groups = [
  ['left', 'OA办公', ['综合费用', '综合事务', '发票管理', '考勤管理']],
  ['left', '生产管理', ['生产指示', '排产计划', '执行跟踪']],
  ['right', '销售管理', ['市场调研', '客户资源池', '销售任务', '合同管理', '开票管理', '回款管理']],
  ['right', '财务管理', ['固定资产管理', '发票管理', '合同管理', '工资管理']],
  ['right', '售后管理', ['售后记录']],
  ['right', '库存管理', ['库存信息', '出入库流水', '盘点']]
]

export const sampleNodes = [
  { id: 'root', parent: null, text: '板材行业管理系统' },
  ...groups.flatMap(([side, text, leaves], index) => {
    const id = 'branch-' + index
    return [
      { id, parent: 'root', text, side },
      ...leaves.map((text, leaf) => ({ id: id + '-' + leaf, parent: id, text }))
    ]
  })
]
