# CT 设备维保经验(脱敏样例 note)

> **note_id**: `<EXAMPLE_NOTE_CT_001>`
> **site**: `ct`
> **修订人**: `<EXAMPLE_FOREMAN>`
> **修订日期**: `<EXAMPLE_DATE>`

## 1. 典型故障与首检路径

1. **图像伪影**:首查球管曝光次数 → 探测器通道板。
   - 读 `read_equipment` 获取 `last_maintenance_date` 与 `safety_class`;
   - 调 `list_history` 拉近 60–90 天 `kind = fault` 记录,排查重复出现的伪影类型;
   - 命中 A 类 → 在 `complete` 之前调用 `request_confirmation`,等班组长接管;
2. **球管温度告警**:降功率运行期间备件优先 `check_parts`,典型关注 `球管` + `探测器通道板`;
3. **降功率 / 持续报警**:空间不应直接 `complete`,需进入 `awaiting_human` 等人工续接。

## 2. 必备工具调用序列(供 load_sop 引用)

```
read_equipment → list_history → check_parts → load_sop → (A 类) request_confirmation → complete
```

每一步必须写入 `space_steps` 与 `audit_trails`,便于事后回放。

## 3. 安全与合规边界

- 本工具**不**出具临床诊断,亦**不**代替设备厂商出具校准证书;
- A 类工单在 `request_confirmation` 之前**必须**处于 `awaiting_human`,班组长在场签字后再 `complete`;
- 备件消耗需在 `part_usages` 留痕,触发安全库存告警(`WOH_PARTS_LOW`)时同步推 outbox。

## 4. 反拟真纪律

- 真实序列号、住院号、批次号一律不得出现在本笔记;
- 工程师 / 班组长一律使用 `<EXAMPLE_ENGINEER>` / `<EXAMPLE_FOREMAN>` 占位。
