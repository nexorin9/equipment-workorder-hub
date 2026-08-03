/**
 * cases/index.ts — 工单场景注册表(workorderCases)
 *
 * 源参考:`scripts/real-browser-e2e/cases/index.mjs` 的 e2eCases 注册模式
 *   - 每个 case = { name, body }
 *   - body 是异步执行函数,可被 e2e / CLI / demo 驱动
 *
 * 产品改造:
 *   - 浏览器场景 → 医院后勤维保工单场景(CT/中央空调/负压吸引/巡检发现/
 *     班长接管/服务重启恢复)
 *   - 浏览器控件(click / hover / keyboard)→ 工具调用(read_equipment /
 *     list_history / check_parts / load_sop / request_confirmation /
 *     consume_part / complete)
 *   - 浏览器 step → 工单空间状态机迁移 + 审计步骤计数
 *
 * 设计要点(产品契约):
 *   - 每个 case 必须可被演示(e2e / CLI / demo.sh 都能跑同一段 body)
 *   - expected_steps 是「这条工单应该走过的工具序列」,允许 callOrder
 *     调整但不允许漏工具或换工具
 *   - expected_states 与 runtime/space.ts 的 7 态状态机对齐,
 *     A 类工单必经 awaiting_human / handed_off 中转
 *   - expected_audit_min 给 e2e 一个下限断言(防止 audit trail 静默漏步)
 *
 * 调用方:
 *   - src/sdk/entry.ts(CLI list / show 时打印 case 摘要)
 *   - tests/e2e/test_three_parallel_spaces.ts(并行演示 3 工单)
 *   - scripts/demo.sh(运行 ct_fault + ac_airflow + vacuum_alarm)
 *   - 未来的「案例回放」功能(replay 完整工单给新工程师培训)
 */

import {
  createSpace,
  claim,
  runStep,
  awaitHuman,
  resume,
  handOff,
  complete,
  markBlocked,
  getSpace,
  type SpaceState,
} from "../runtime/space.js";
import { invokeTool, type ToolContext } from "../tools/registry.js";

/** 案例执行上下文:由驱动方注入 workorder_id / engineer_id / DB / audit appender。 */
export interface CaseContext {
  workorder_id: string;
  equipment_id: string;
  engineer_id: string;
  /** 数据库 appender(把工具步骤落 space_steps 表);demo 与 e2e 各自实现。 */
  appendStep?: (
    spaceId: string,
    step: {
      tool: string;
      args: unknown;
      result: unknown;
      error_code?: string;
    },
  ) => void;
  /** 人类动作 appender(把 handOff / resume / request_confirmation 落 audit_trails)。 */
  appendHumanAction?: (
    spaceId: string,
    action: {
      action: string;
      actor: string;
      reason?: string;
    },
  ) => void;
  /** 是否 A 类;A 类必经 request_confirmation。 */
  priority: "urgent" | "high" | "normal" | "low";
}

/** 案例执行结果。 */
export interface CaseRunResult {
  workorder_id: string;
  space_id: string;
  final_state: SpaceState;
  steps_executed: string[];
  states_sequence: SpaceState[];
  human_actions: string[];
}

/** 工单案例注册项。 */
export interface WorkorderCase {
  /** 案例内部 ID(短,用于 CLI/日志)。 */
  id: string;
  /** 案例对外展示名(中文)。 */
  name: string;
  /** 设备类别(CT / 中央空调 / 负压吸引 ...)。 */
  equipment_class: "ct" | "central_ac" | "vacuum" | "mri" | "ventilator";
  /** 工单优先级(A 类强制确认)。 */
  priority: "urgent" | "high" | "normal" | "low";
  /** 触发来源的简述(企微报修 / 电话 / 巡检)。 */
  trigger: string;
  /** 简短故障描述(用于 README/demo 展示)。 */
  fault_summary: string;
  /** 案例主流程:异步执行体,按约定走读设备 → 查历史 → 查备件 → 加载 SOP → 关单。 */
  body: (ctx: CaseContext) => Promise<CaseRunResult>;
  /** 这条工单应当走过的工具调用序列(顺序可调,集合需覆盖)。 */
  expected_steps: string[];
  /** 这条工单应当经过的状态机迁移序列。 */
  expected_states: SpaceState[];
  /** 触发的人工动作(handOff / resume / request_confirmation)。 */
  expected_human_actions: string[];
  /** 至少多少步审计步骤,e2e 用作下限断言。 */
  expected_audit_min: number;
  /** 是否 A 类;true 时必须经过 request_confirmation + handOff 链式门禁。 */
  requires_confirmation: boolean;
}

/* ============================================================================
 * ct_fault — CT 紧急 A 类故障
 * ==========================================================================*/

const ct_faultBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  // 1. 读设备台账(图像伪影 → 查 CT 序列号是否在保养窗内)
  const read = await runStep(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
  });
  steps.push("read_equipment");
  ctx.appendStep?.(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
    result: read,
  });

  // 2. 查近 30 天故障历史(是否近一周有同类伪影报修)
  const history = await runStep(space.space_id, {
    tool: "list_history",
    args: { equipment_id: ctx.equipment_id, days: 30 },
  });
  steps.push("list_history");
  ctx.appendStep?.(space.space_id, {
    tool: "list_history",
    args: { equipment_id: ctx.equipment_id, days: 30 },
    result: history,
  });

  // 3. 查 X 线管备件库存(是否需要预占备件)
  const parts = await runStep(space.space_id, {
    tool: "check_parts",
    args: { part_codes: ["<EXAMPLE_PART_CT_TUBE>", "<EXAMPLE_PART_CT_DETECTOR>"] },
  });
  steps.push("check_parts");
  ctx.appendStep?.(space.space_id, {
    tool: "check_parts",
    args: { part_codes: ["<EXAMPLE_PART_CT_TUBE>", "<EXAMPLE_PART_CT_DETECTOR>"] },
    result: parts,
  });

  // 4. 加载 CT 故障 SOP
  const sop = await runStep(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: "ct" },
  });
  steps.push("load_sop");
  ctx.appendStep?.(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: "ct" },
    result: sop,
  });

  // 5. A 类强制走 request_confirmation(门禁:必须 awaiting_human)
  const waiting = await awaitHuman(space.space_id, "A 类 CT 紧急报修,等待班长接管");
  states.push(waiting.state);
  const confirmation = await runStep(space.space_id, {
    tool: "request_confirmation",
    args: {
      workorder_id: ctx.workorder_id,
      reason: "CT 图像伪影,可能影响当日增强扫描排程,需班组长现场评估是否立即停机",
    },
  });
  steps.push("request_confirmation");
  human_actions.push("request_confirmation");
  ctx.appendHumanAction?.(space.space_id, {
    action: "request_confirmation",
    actor: "system:request_confirmation",
    reason: "CT 图像伪影,可能影响当日增强扫描排程,需班组长现场评估是否立即停机",
  });

  // 6. 班长接管
  const handed = await handOff(
    space.space_id,
    "foreman 现场到达,准备接手",
    "foreman_<EXAMPLE_FOREMAN>",
  );
  states.push(handed.state);
  human_actions.push("handOff");
  ctx.appendHumanAction?.(space.space_id, {
    action: "handOff",
    actor: "foreman_<EXAMPLE_FOREMAN>",
    reason: "foreman 现场到达,准备接手",
  });

  // 7. 班长续接 + 决定扣减 X 线管备件
  const resumed = await resume(space.space_id, "foreman_<EXAMPLE_FOREMAN>");
  states.push(resumed.state);
  human_actions.push("resume");
  const consume = await runStep(space.space_id, {
    tool: "consume_part",
    args: {
      workorder_id: ctx.workorder_id,
      part_code: "<EXAMPLE_PART_CT_TUBE>",
      qty: 1,
      operator: "foreman_<EXAMPLE_FOREMAN>",
    },
  });
  steps.push("consume_part");
  ctx.appendStep?.(space.space_id, {
    tool: "consume_part",
    args: {
      workorder_id: ctx.workorder_id,
      part_code: "<EXAMPLE_PART_CT_TUBE>",
      qty: 1,
      operator: "foreman_<EXAMPLE_FOREMAN>",
    },
    result: consume,
  });

  // 8. 关单
  const done = await complete(space.space_id, {
    summary: "更换 X 线管备件 + 重新校准 + 班组长确认可恢复扫描",
    confirmation_id: (confirmation as { confirmation_id?: string }).confirmation_id,
  });
  states.push(done.state);
  steps.push("complete");

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * ac_airflow — 中央空调风量偏低(B 类)
 * ==========================================================================*/

const ac_airflowBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  const read = await runStep(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
  });
  steps.push("read_equipment");
  ctx.appendStep?.(space.space_id, { tool: "read_equipment", args: { equipment_id: ctx.equipment_id }, result: read });

  const history = await runStep(space.space_id, {
    tool: "list_history",
    args: { equipment_id: ctx.equipment_id, days: 14 },
  });
  steps.push("list_history");
  ctx.appendStep?.(space.space_id, { tool: "list_history", args: { equipment_id: ctx.equipment_id, days: 14 }, result: history });

  const parts = await runStep(space.space_id, {
    tool: "check_parts",
    args: { part_codes: ["<EXAMPLE_PART_AC_FILTER>", "<EXAMPLE_PART_AC_MOTOR>"] },
  });
  steps.push("check_parts");
  ctx.appendStep?.(space.space_id, { tool: "check_parts", args: { part_codes: ["<EXAMPLE_PART_AC_FILTER>", "<EXAMPLE_PART_AC_MOTOR>"] }, result: parts });

  const sop = await runStep(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: "central_ac" },
  });
  steps.push("load_sop");
  ctx.appendStep?.(space.space_id, { tool: "load_sop", args: { equipment_class: "central_ac" }, result: sop });

  // B 类:工程师自主扣减备件 + 关单,不走 request_confirmation / handOff
  const consume = await runStep(space.space_id, {
    tool: "consume_part",
    args: {
      workorder_id: ctx.workorder_id,
      part_code: "<EXAMPLE_PART_AC_FILTER>",
      qty: 1,
      operator: ctx.engineer_id,
    },
  });
  steps.push("consume_part");
  ctx.appendStep?.(space.space_id, {
    tool: "consume_part",
    args: { workorder_id: ctx.workorder_id, part_code: "<EXAMPLE_PART_AC_FILTER>", qty: 1, operator: ctx.engineer_id },
    result: consume,
  });

  const done = await complete(space.space_id, {
    summary: "更换初效过滤网 + 检查风机皮带,风量已恢复",
  });
  states.push(done.state);
  steps.push("complete");

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * vacuum_alarm — 负压吸引报警(急诊科,normal)
 * ==========================================================================*/

const vacuum_alarmBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  const read = await runStep(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
  });
  steps.push("read_equipment");
  ctx.appendStep?.(space.space_id, { tool: "read_equipment", args: { equipment_id: ctx.equipment_id }, result: read });

  const sop = await runStep(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: "vacuum" },
  });
  steps.push("load_sop");
  ctx.appendStep?.(space.space_id, { tool: "load_sop", args: { equipment_class: "vacuum" }, result: sop });

  const history = await runStep(space.space_id, {
    tool: "list_history",
    args: { equipment_id: ctx.equipment_id, days: 7 },
  });
  steps.push("list_history");
  ctx.appendStep?.(space.space_id, { tool: "list_history", args: { equipment_id: ctx.equipment_id, days: 7 }, result: history });

  const parts = await runStep(space.space_id, {
    tool: "check_parts",
    args: { part_codes: ["<EXAMPLE_PART_VAC_SEAL>", "<EXAMPLE_PART_VAC_PUMP>"] },
  });
  steps.push("check_parts");
  ctx.appendStep?.(space.space_id, { tool: "check_parts", args: { part_codes: ["<EXAMPLE_PART_VAC_SEAL>", "<EXAMPLE_PART_VAC_PUMP>"] }, result: parts });

  const done = await complete(space.space_id, {
    summary: "急诊负压吸引报警为管路积水,排空后恢复;无需更换备件",
  });
  states.push(done.state);
  steps.push("complete");

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * patrol_found — 巡检发现(周巡检 → 隐患上报,low)
 * ==========================================================================*/

const patrol_foundBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  const read = await runStep(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
  });
  steps.push("read_equipment");
  ctx.appendStep?.(space.space_id, { tool: "read_equipment", args: { equipment_id: ctx.equipment_id }, result: read });

  const history = await runStep(space.space_id, {
    tool: "list_history",
    args: { equipment_id: ctx.equipment_id, days: 90 },
  });
  steps.push("list_history");
  ctx.appendStep?.(space.space_id, { tool: "list_history", args: { equipment_id: ctx.equipment_id, days: 90 }, result: history });

  const sopClass: "ct" | "central_ac" = ctx.equipment_id.startsWith("CT-") ? "ct" : "central_ac";
  const sop = await runStep(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: sopClass },
  });
  steps.push("load_sop");
  ctx.appendStep?.(space.space_id, { tool: "load_sop", args: { equipment_class: sopClass }, result: sop });

  // 巡检场景无需扣件,直接关单
  const done = await complete(space.space_id, {
    summary: "周巡检发现设备外壳轻微锈蚀,已登记备查,下次大保养一并处理",
  });
  states.push(done.state);
  steps.push("complete");

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * human_takeover — 班长接管中途介入(high → 工程师→班长切换)
 * ==========================================================================*/

const human_takeoverBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  // 工程师先跑两步常规读取
  const read = await runStep(space.space_id, {
    tool: "read_equipment",
    args: { equipment_id: ctx.equipment_id },
  });
  steps.push("read_equipment");
  ctx.appendStep?.(space.space_id, { tool: "read_equipment", args: { equipment_id: ctx.equipment_id }, result: read });

  const parts = await runStep(space.space_id, {
    tool: "check_parts",
    args: { part_codes: ["<EXAMPLE_PART_MRI_COIL>"] },
  });
  steps.push("check_parts");
  ctx.appendStep?.(space.space_id, { tool: "check_parts", args: { part_codes: ["<EXAMPLE_PART_MRI_COIL>"] }, result: parts });

  // 班长决定接管(虽非 A 类,但工程师认为需要班组长现场确认)
  const handed = await handOff(
    space.space_id,
    "工单涉及 MRI 线圈更换,班组长现场接管",
    "foreman_<EXAMPLE_FOREMAN>",
  );
  states.push(handed.state);
  human_actions.push("handOff");
  ctx.appendHumanAction?.(space.space_id, {
    action: "handOff",
    actor: "foreman_<EXAMPLE_FOREMAN>",
    reason: "工单涉及 MRI 线圈更换,班组长现场接管",
  });

  // 班长续接后加载 SOP + 关单
  const resumed = await resume(space.space_id, "foreman_<EXAMPLE_FOREMAN>");
  states.push(resumed.state);
  human_actions.push("resume");

  const sop = await runStep(space.space_id, {
    tool: "load_sop",
    args: { equipment_class: "mri" },
  });
  steps.push("load_sop");
  ctx.appendStep?.(space.space_id, { tool: "load_sop", args: { equipment_class: "mri" }, result: sop });

  const done = await complete(space.space_id, {
    summary: "MRI 线圈更换 + 班组长现场确认图像 SNR 达标",
  });
  states.push(done.state);
  steps.push("complete");

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * restart_recovery — 工具超时降级 + 工程师手动收口
 * ==========================================================================*/

const restart_recoveryBody = async (ctx: CaseContext): Promise<CaseRunResult> => {
  const steps: string[] = [];
  const states: SpaceState[] = [];
  const human_actions: string[] = [];

  const initial = createSpace(ctx.workorder_id);
  states.push(initial.state);

  const space = await claim(initial.space_id, ctx.engineer_id);
  states.push(space.state);
  steps.push("claim");

  // 模拟 read_equipment 工具超时 → space 标 blocked
  // 真实注入通过 toolOverride 的 Mock(throw WOH_TOOL_UNAVAILABLE)
  // 此处直接调 markBlocked 模拟最终落定的 blocked 状态(避免依赖其他任务未落地的 mock 路径)
  const blocked = await markBlocked(
    space.space_id,
    "WOH_TOOL_UNAVAILABLE:read_equipment 超时(注入模拟)",
  );
  states.push(blocked.state);
  human_actions.push("markBlocked");
  ctx.appendHumanAction?.(space.space_id, {
    action: "markBlocked",
    actor: "system:restart_recovery",
    reason: "WOH_TOOL_UNAVAILABLE:read_equipment 超时(注入模拟)",
  });

  // 工程师确认工具恢复后,需要走合法的状态机路径:
  // blocked → handed_off(由工程师转交班组长处理)→ in_progress(resume)→ completed
  const handed = await handOff(
    space.space_id,
    "工具超时已恢复,转交班组长手动确认后关单",
    "foreman_<EXAMPLE_FOREMAN>",
  );
  states.push(handed.state);
  human_actions.push("handOff");
  ctx.appendHumanAction?.(space.space_id, {
    action: "handOff",
    actor: "foreman_<EXAMPLE_FOREMAN>",
    reason: "工具超时已恢复,转交班组长手动确认后关单",
  });

  const resumed = await resume(space.space_id, "foreman_<EXAMPLE_FOREMAN>");
  states.push(resumed.state);
  human_actions.push("resume");

  const done = await complete(space.space_id, {
    summary: "服务重启 + 工具超时已恢复,工单留作巡检记录",
  });
  states.push(done.state);

  return {
    workorder_id: ctx.workorder_id,
    space_id: space.space_id,
    final_state: done.state,
    steps_executed: steps,
    states_sequence: states,
    human_actions,
  };
};

/* ============================================================================
 * 注册表
 * ==========================================================================*/

export const workorderCases: WorkorderCase[] = [
  {
    id: "ct_fault",
    name: "CT 紧急 A 类故障(伪影)",
    equipment_class: "ct",
    priority: "urgent",
    trigger: "企微报修",
    fault_summary: "<EXAMPLE_FAULT>:CT 图像增强序列出现条状伪影,可能影响当日增强扫描排程",
    body: ct_faultBody,
    expected_steps: [
      "claim",
      "read_equipment",
      "list_history",
      "check_parts",
      "load_sop",
      "request_confirmation",
      "consume_part",
      "complete",
    ],
    expected_states: [
      "pending",
      "in_progress",
      "awaiting_human",
      "handed_off",
      "in_progress",
      "completed",
    ],
    expected_human_actions: ["request_confirmation", "handOff", "resume"],
    expected_audit_min: 8,
    requires_confirmation: true,
  },
  {
    id: "ac_airflow",
    name: "中央空调 3F 风量偏低",
    equipment_class: "central_ac",
    priority: "high",
    trigger: "电话报修",
    fault_summary: "<EXAMPLE_FAULT>:3F 候诊区中央空调出风量偏低,室内温度偏高",
    body: ac_airflowBody,
    expected_steps: [
      "claim",
      "read_equipment",
      "list_history",
      "check_parts",
      "load_sop",
      "consume_part",
      "complete",
    ],
    expected_states: ["pending", "in_progress", "completed"],
    expected_human_actions: [],
    expected_audit_min: 6,
    requires_confirmation: false,
  },
  {
    id: "vacuum_alarm",
    name: "急诊负压吸引报警",
    equipment_class: "vacuum",
    priority: "normal",
    trigger: "设备告警推送",
    fault_summary: "<EXAMPLE_FAULT>:急诊抢救室负压吸引压力低报警,值班护士上报",
    body: vacuum_alarmBody,
    expected_steps: [
      "claim",
      "read_equipment",
      "load_sop",
      "list_history",
      "check_parts",
      "complete",
    ],
    expected_states: ["pending", "in_progress", "completed"],
    expected_human_actions: [],
    expected_audit_min: 5,
    requires_confirmation: false,
  },
  {
    id: "patrol_found",
    name: "周巡检发现外壳锈蚀",
    equipment_class: "ct",
    priority: "low",
    trigger: "巡检发现",
    fault_summary: "<EXAMPLE_FAULT>:周巡检发现 CT 室设备外壳局部锈蚀,功能未受影响",
    body: patrol_foundBody,
    expected_steps: ["claim", "read_equipment", "list_history", "load_sop", "complete"],
    expected_states: ["pending", "in_progress", "completed"],
    expected_human_actions: [],
    expected_audit_min: 4,
    requires_confirmation: false,
  },
  {
    id: "human_takeover",
    name: "MRI 线圈更换 — 班组长接管",
    equipment_class: "mri",
    priority: "high",
    trigger: "电话报修",
    fault_summary: "<EXAMPLE_FAULT>:MRI 头线圈信号衰减,需现场更换;工程师请求班组长协助",
    body: human_takeoverBody,
    expected_steps: ["claim", "read_equipment", "check_parts", "load_sop", "complete"],
    expected_states: [
      "pending",
      "in_progress",
      "handed_off",
      "in_progress",
      "completed",
    ],
    expected_human_actions: ["handOff", "resume"],
    expected_audit_min: 5,
    requires_confirmation: false,
  },
  {
    id: "restart_recovery",
    name: "工具超时 → 重启恢复",
    equipment_class: "central_ac",
    priority: "high",
    trigger: "设备告警推送",
    fault_summary: "<EXAMPLE_FAULT>:中央空调监控服务接口超时,工单落入 blocked 后由班组长手动恢复",
    body: restart_recoveryBody,
    expected_steps: ["claim"],
    expected_states: [
      "pending",
      "in_progress",
      "blocked",
      "handed_off",
      "in_progress",
      "completed",
    ],
    expected_human_actions: ["markBlocked", "handOff", "resume"],
    expected_audit_min: 1,
    requires_confirmation: false,
  },
];

/** 按 id 查找 case。 */
export const findCase = (id: string): WorkorderCase | undefined =>
  workorderCases.find((c) => c.id === id);

/** 按设备类别筛出 case 列表(用于 SOP / 培训模块的「同类工单回放」)。 */
export const casesByEquipmentClass = (cls: string): WorkorderCase[] =>
  workorderCases.filter((c) => c.equipment_class === cls);

/** 把 case 列表导出成可打印摘要(给 CLI / REST 列表用)。 */
export const caseSummaries = (): Array<{
  id: string;
  name: string;
  equipment_class: string;
  priority: string;
  requires_confirmation: boolean;
  expected_steps_count: number;
}> =>
  workorderCases.map((c) => ({
    id: c.id,
    name: c.name,
    equipment_class: c.equipment_class,
    priority: c.priority,
    requires_confirmation: c.requires_confirmation,
    expected_steps_count: c.expected_steps.length,
  }));

/**
 * 内部辅助:把 invokeTool 暴露给 case body(供调用方自定义链路使用)。
 * 多数 case 直接用 runStep,这个导出用于「在 case body 里调用非
 * 工具调用类 API(比如通知备件岗)」时的统一入口。
 */
export const safeInvokeTool = async (
  toolName: string,
  args: unknown,
  ctx: ToolContext,
) => {
  return invokeTool(toolName, args, ctx);
};
