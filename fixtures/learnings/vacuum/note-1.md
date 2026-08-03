# 负压吸引设备维保经验(脱敏样例 note)

> **note_id**: `<EXAMPLE_NOTE_VAC_001>`
> **site**: `vacuum`
> **修订人**: `<EXAMPLE_FOREMAN>`
> **修订日期**: `<EXAMPLE_DATE>`

## 1. 典型故障与首检路径

1. **报警 / 负压不足**:
   - `read_equipment` 取 `safety_class` 与 `last_maintenance_date`;
   - `list_history` 拉近 90 天密封圈 / 泵头相关告警;
   - 急诊区设备若当前报警 → 默认 B 类,但**与急救流程联动**时升级 A 类(`request_confirmation` 必须);
2. **泵头异响**:泵轴承 → 真空表校验;
3. **密封圈老化**:典型高消耗备件,接近 `safety_stock` 时同步 `WOH_PARTS_LOW`。

## 2. 必备工具调用序列

```
read_equipment → list_history → check_parts → load_sop → (A 类联动) request_confirmation → complete
```

## 3. 安全与合规边界

- 涉及急救链路的负压设备,即使原 B 类也按 A 类处理;
- 备件消耗走 `part_usages`,触发安全库存时 outbox 通知备件岗;
- 不出具临床诊断,不替代急救流程决策。

## 4. 反拟真纪律

- 真实急诊区分区 / 床位号一律不得出现;
- 备件编号使用 `<EXAMPLE_PART_…>` 占位。
