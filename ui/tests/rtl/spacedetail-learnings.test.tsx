import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { LearningRecord, SpaceDetail } from '../../src/api';

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getSpace: vi.fn(),
    claimSpace: vi.fn(),
    completeSpace: vi.fn(),
    handOffSpace: vi.fn(),
    listLearnings: vi.fn(),
    uploadLearning: vi.fn(),
    approveLearning: vi.fn(),
  },
}));

vi.mock('../../src/api', async () => {
  const actual = await vi.importActual<typeof import('../../src/api')>('../../src/api');
  return { ...actual, api: apiMock };
});

import { SpaceDetailPage } from '../../src/pages/SpaceDetail';
import { LearningsPage } from '../../src/pages/Learnings';

function makeSpace(overrides: Partial<SpaceDetail> = {}): SpaceDetail {
  return {
    space_id: 'sp-a',
    workorder_id: 'WO-A',
    equipment_id: '<EXAMPLE_CT>',
    state: 'in_progress',
    engineer_id: 'ENG-01',
    safety_class: 'A',
    priority: 'urgent',
    current_step: 'load_sop',
    last_step_at: '2026-08-04T08:00:00Z',
    steps: [
      {
        seq: 1,
        tool: 'read_equipment',
        args_hash: 'a'.repeat(64),
        result_summary: '已读取脱敏设备台账',
        at: '2026-08-04T08:00:00Z',
        by: 'ENG-01',
        status: 'completed',
      },
    ],
    ...overrides,
  };
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/spaces/sp-a']}>
      <Routes>
        <Route path="/spaces/:id" element={<SpaceDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(apiMock).forEach((mock) => mock.mockReset());
});

afterEach(() => {
  cleanup();
});

describe('SpaceDetailPage', () => {
  it('渲染 A 类确认提示与步骤栈，并提交人工接管', async () => {
    apiMock.getSpace
      .mockResolvedValueOnce({ space: makeSpace({ state: 'awaiting_human' }) })
      .mockResolvedValueOnce({ space: makeSpace({ state: 'handed_off' }) });
    apiMock.handOffSpace.mockResolvedValue({ ok: true });

    renderDetail();

    expect(await screen.findByText('A 类强制确认')).toBeTruthy();
    expect(screen.getByText('read_equipment')).toBeTruthy();
    expect(screen.getByText('已读取脱敏设备台账')).toBeTruthy();
    expect((screen.getByRole('button', { name: '完成并关单' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.input(screen.getByLabelText('接管理由'), { target: { value: '需复核高风险隔离措施' } });
    fireEvent.input(screen.getByLabelText('接管操作人'), { target: { value: 'LEAD-01' } });
    fireEvent.click(screen.getByRole('button', { name: '确认接管' }));

    await waitFor(() => expect(apiMock.handOffSpace).toHaveBeenCalledWith('sp-a', '需复核高风险隔离措施', 'LEAD-01'));
    await waitFor(() => expect(apiMock.getSpace).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('人工确认链已留痕')).toBeTruthy();
  });

  it('认领后刷新状态，并调用关单接口', async () => {
    apiMock.getSpace
      .mockResolvedValueOnce({ space: makeSpace({ state: 'pending', safety_class: 'B', engineer_id: undefined }) })
      .mockResolvedValueOnce({ space: makeSpace({ state: 'in_progress', safety_class: 'B' }) })
      .mockResolvedValueOnce({ space: makeSpace({ state: 'completed', safety_class: 'B' }) });
    apiMock.claimSpace.mockResolvedValue({ ok: true });
    apiMock.completeSpace.mockResolvedValue({ ok: true });

    renderDetail();
    await screen.findByText('待派工');
    fireEvent.input(screen.getByLabelText('工程师工号'), { target: { value: 'ENG-02' } });
    fireEvent.click(screen.getByRole('button', { name: '认领工单' }));

    await waitFor(() => expect(apiMock.claimSpace).toHaveBeenCalledWith('sp-a', 'ENG-02'));
    await screen.findByText('进行中');
    fireEvent.click(screen.getByRole('button', { name: '完成并关单' }));

    await waitFor(() => expect(apiMock.completeSpace).toHaveBeenCalledWith('sp-a'));
    expect(await screen.findByText('已完成')).toBeTruthy();
  });
});

describe('LearningsPage', () => {
  const learning: LearningRecord = {
    id: 1,
    equipment_class: 'ct',
    title: '伪影排查前安全检查',
    version: 1,
    source_sha256: 'b'.repeat(64),
    approved_by: null,
  };

  it('校验并上传经验，随后由班组长采纳', async () => {
    apiMock.listLearnings.mockResolvedValue({ learnings: [learning] });
    apiMock.uploadLearning.mockResolvedValue({ id: 2, approved: false });
    apiMock.approveLearning.mockResolvedValue({ id: '1', approved: true, approved_by: 'LEAD-01' });

    render(<LearningsPage />);
    expect(await screen.findByText('伪影排查前安全检查')).toBeTruthy();

    fireEvent.input(screen.getByLabelText('设备类别'), { target: { value: 'vacuum' } });
    fireEvent.input(screen.getByLabelText('经验标题'), { target: { value: '负压报警复核清单' } });
    fireEvent.input(screen.getByLabelText('经验正文'), { target: { value: '先核对阀位，再记录压力读数。' } });
    fireEvent.input(screen.getByLabelText('来源 SHA-256'), { target: { value: 'c'.repeat(64) } });
    fireEvent.click(screen.getByRole('button', { name: '校验并上传' }));

    await waitFor(() => expect(apiMock.uploadLearning).toHaveBeenCalledWith({
      equipment_class: 'vacuum',
      equipment_id: undefined,
      title: '负压报警复核清单',
      content: '先核对阀位，再记录压力读数。',
      source_sha256: 'c'.repeat(64),
    }));
    expect(await screen.findByText(/校验通过/)).toBeTruthy();

    fireEvent.input(screen.getByLabelText('采纳人'), { target: { value: 'LEAD-01' } });
    fireEvent.click(screen.getByRole('button', { name: '采纳' }));
    await waitFor(() => expect(apiMock.approveLearning).toHaveBeenCalledWith('1', 'LEAD-01'));
    expect(await screen.findByText(/经验 #1 已由 LEAD-01 采纳/)).toBeTruthy();
  });

  it('拒绝非 64 位来源摘要并给出校验反馈', async () => {
    apiMock.listLearnings.mockResolvedValue({ learnings: [] });
    render(<LearningsPage />);
    await screen.findByText('暂无经验版本。');

    fireEvent.input(screen.getByLabelText('设备类别'), { target: { value: 'ct' } });
    fireEvent.input(screen.getByLabelText('经验标题'), { target: { value: '检查清单' } });
    fireEvent.input(screen.getByLabelText('经验正文'), { target: { value: '脱敏内容' } });
    fireEvent.input(screen.getByLabelText('来源 SHA-256'), { target: { value: 'bad-hash' } });
    fireEvent.click(screen.getByRole('button', { name: '校验并上传' }));

    expect(await screen.findByText(/64 位十六进制 SHA-256/)).toBeTruthy();
    expect(apiMock.uploadLearning).not.toHaveBeenCalled();
  });
});
