# 中央空调设备维保经验(脱敏样例 note)

> **note_id**: `<EXAMPLE_NOTE_AC_001>`
> **site**: `ac`
> **修订人**: `<EXAMPLE_FOREMAN>`
> **修订日期**: `<EXAMPLE_DATE>`

## 1. 典型故障与首检路径

1. **风量偏低**:首先确认表冷器滤网堵塞 → 风机皮带老化;
   - 读 `read_equipment` 取 `location`(`<EXAMPLE_楼层>`)与 `last_maintenance_date`;
   - `list_history` 拉近 90 天同楼层同设备 `kind = fault` 记录;
   - 命中 B 类,可直接编排至 `complete`,无需 `request_confirmation`;
2. **冷凝水外溢**:排水管 U 型弯 → 冷凝水泵;
3. **异响 / 振动**:风机轴承 → 电机地脚螺栓;若位于手术区,自动升 A 类(影响手术环境)。

## 2. 必备工具调用序列

```
read_equipment → list_history → check_parts → load_sop → complete
```

若风量恢复后仍有告警,转 `awaiting_human` 升级为 A 类。

## 3. 安全与合规边界

- 手术区 / ICU 区设备升级 A 类,需班组长接管;
- 备件消耗仅与本工程单 `workorder_id` 挂钩,不跨单重扣;
- 不出具诊断,不替代维保厂家结论。

## 4. 反拟真纪律

- 真实楼层编号、设备编号一律不得出现在本笔记;
- 仅使用 `<EXAMPLE_…>` 占位。
