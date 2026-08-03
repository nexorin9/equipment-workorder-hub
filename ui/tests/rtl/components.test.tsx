import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ConfirmationBanner, SpaceCard, StepList } from '../../src/components';
import type { Space, SpaceDetail } from '../../src/api';

function makeSpace(overrides: Partial<Space> = {}): Space {
  return {
    space_id: 'sp-component-1',
    workorder_id: 'WO-COMP-1',
    equipment_id: '<EXAMPLE_CT_01>',
    state: 'in_progress',
    engineer_id: 'ENG-77',
    last_step_at: '2026-08-04T08:30:00Z',
    current_step: 'load_sop',
    priority: 'high',
    safety_class: 'A',
    ...overrides,
  };
}

function makeDetail(overrides: Partial<SpaceDetail> = {}): SpaceDetail {
  return {
    ...makeSpace(),
    steps: [
      {
        seq: 1,
        tool: 'read_equipment',
        args_hash: 'd'.repeat(64),
        result_summary: '读取脱敏设备台账',
        at: '2026-08-04T08:25:00Z',
        by: 'ENG-77',
        status: 'completed',
      },
      {
        seq: 2,
        tool: 'check_parts',
        args_hash: 'e'.repeat(64),
        result_summary: '备件充足',
        at: '2026-08-04T08:27:00Z',
        by: 'ENG-77',
        status: 'completed',
      },
    ],
    human_actions: [
      {
        action: 'handOff',
        actor: 'LEAD-01',
        reason: '需复核高风险隔离措施',
        at: '2026-08-04T08:28:00Z',
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  cleanup();
});

describe('SpaceCard', () => {
  it('渲染空间数据 + 状态徽章 + A 类高风险标签', () => {
    const space = makeSpace({ state: 'awaiting_human' });
    render(
      <MemoryRouter>
        <SpaceCard space={space} />
      </MemoryRouter>,
    );

    const card = screen.getByLabelText(`空间 ${space.space_id}`);
    expect(card).toBeTruthy();
    expect(card.dataset.state).toBe('awaiting_human');
    expect(card.querySelector('.woh-badge--warn')?.textContent).toContain('待确认');
    expect(screen.getByText('A 类')).toBeTruthy();
    expect(screen.getByText('WO-COMP-1')).toBeTruthy();
    expect(screen.getByText('ENG-77')).toBeTruthy();
    expect(screen.getByText('load_sop')).toBeTruthy();
  });

  it('B/C 类工单不显示 A 类高风险徽章', () => {
    const space = makeSpace({ safety_class: 'B', state: 'in_progress' });
    render(
      <MemoryRouter>
        <SpaceCard space={space} />
      </MemoryRouter>,
    );

    expect(screen.queryByText('A 类')).toBeNull();
    expect(screen.getByText('进行中')).toBeTruthy();
  });
});

describe('StepList', () => {
  it('步骤为空时显示占位', () => {
    render(<StepList steps={[]} />);
    expect(screen.getByText('尚无工具调用记录。')).toBeTruthy();
  });

  it('渲染工具调用时间线，含状态/错误码/参数摘要', () => {
    const detail = makeDetail({
      steps: [
        {
          seq: 1,
          tool: 'read_equipment',
          args_hash: 'f'.repeat(64),
          result_summary: '读取脱敏台账',
          at: '2026-08-04T08:00:00Z',
          by: 'ENG-77',
          status: 'completed',
        },
        {
          seq: 2,
          tool: 'check_parts',
          args_hash: '0'.repeat(64),
          result_summary: '已扣减备件',
          at: '2026-08-04T08:02:00Z',
          by: 'ENG-77',
          status: 'failed',
          error_code: 'WOH_PARTS_LOW',
        },
      ],
    });

    render(<StepList steps={detail.steps} />);

    const items = screen.getAllByTestId('space-step');
    expect(items.length).toBe(2);
    expect(screen.getByText('read_equipment')).toBeTruthy();
    expect(screen.getByText('check_parts')).toBeTruthy();
    expect(screen.getByText((content) => content.includes('WOH_PARTS_LOW'))).toBeTruthy();
    expect(screen.getAllByText(/参数摘要：/).length).toBe(2);
  });
});

describe('ConfirmationBanner', () => {
  it('非 A 类且非 awaiting_human 不渲染', () => {
    const { container } = render(
      <ConfirmationBanner
        safetyClass="B"
        state="in_progress"
        reason=""
        operator=""
        onReasonChange={() => undefined}
        onOperatorChange={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('A 类 awaiting_human 渲染输入框 + 按钮,缺字段时禁用', () => {
    const onConfirm = vi.fn();
    const onReasonChange = vi.fn();
    const onOperatorChange = vi.fn();

    // 使用受控 wrapper:父级真的更新 reason/operator 后,按钮才会启用
    const Wrapper = () => {
      const [reason, setReason] = useState('');
      const [operator, setOperator] = useState('');
      return (
        <ConfirmationBanner
          safetyClass="A"
          state="awaiting_human"
          reason={reason}
          operator={operator}
          onReasonChange={(value) => {
            onReasonChange(value);
            setReason(value);
          }}
          onOperatorChange={(value) => {
            onOperatorChange(value);
            setOperator(value);
          }}
          onConfirm={onConfirm}
        />
      );
    };

    render(<Wrapper />);

    const button = screen.getByRole('button', { name: '确认接管' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.input(screen.getByLabelText('接管理由'), { target: { value: '需复核' } });
    fireEvent.input(screen.getByLabelText('接管操作人'), { target: { value: 'LEAD-02' } });
    expect(onReasonChange).toHaveBeenCalledWith('需复核');
    expect(onOperatorChange).toHaveBeenCalledWith('LEAD-02');
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('已 handed_off 显示留痕文案,不再渲染表单', () => {
    render(
      <ConfirmationBanner
        safetyClass="A"
        state="handed_off"
        reason="已接管"
        operator="LEAD-01"
        onReasonChange={() => undefined}
        onOperatorChange={() => undefined}
        onConfirm={() => undefined}
      />,
    );

    expect(screen.getByText('人工确认链已留痕')).toBeTruthy();
    expect(screen.queryByLabelText('接管理由')).toBeNull();
  });
});
