// 任务 27 — Inbox + Spaces 页面 RTL 集成测试
// 覆盖:
//  - Inbox 初始列表渲染 + 行数;新建表单打开 → 校验必填;提交成功(POST /workorders)→ 列表刷新
//  - Spaces 初始列表渲染;EventSource 推送 space_state 后列表自动刷新
//
// 实现要点:
//  - 通过 vi.mock 替换 src/api 中的 api 实例,直接控制 listWorkorders/createWorkorder/listSpaces 返回值
//  - 通过 vi.stubGlobal 替换 EventSource,允许测试代码主动派发 space_state 事件
//  - localStorage 用内存版 stub(jsdom 默认不带 localStorage)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Space, WorkorderEvent } from '../../src/api';

// 替身对象(每个 test 通过 listWorkordersMock 等 setter 覆盖)
// 用 vi.hoisted 提升到顶层,避免 vi.mock 工厂捕获未初始化的变量
const { apiMock } = vi.hoisted(() => {
  const mockFns: Record<string, ReturnType<typeof vi.fn>> = {
    listWorkorders: vi.fn(),
    createWorkorder: vi.fn(),
    listSpaces: vi.fn(),
    getSpace: vi.fn(),
    getWorkorder: vi.fn(),
    claimSpace: vi.fn(),
    completeSpace: vi.fn(),
    handOffSpace: vi.fn(),
    replaySpace: vi.fn(),
    listLearnings: vi.fn(),
    uploadLearning: vi.fn(),
    approveLearning: vi.fn(),
    getAudit: vi.fn(),
    exportAudit: vi.fn(),
    health: vi.fn(),
    ready: vi.fn(),
  };
  return { apiMock: mockFns };
});

vi.mock('../../src/api', async () => {
  const actual = await vi.importActual<typeof import('../../src/api')>('../../src/api');
  return {
    ...actual,
    api: apiMock,
  };
});

import { InboxPage } from '../../src/pages/Inbox';
import { SpacesPage } from '../../src/pages/Spaces';
import { setApiKey } from '../../src/api';

// ---------- EventSource mock ----------
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private listeners = new Map<string, Array<(e: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (e: Event) => void) {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      arr.filter((f) => f !== fn),
    );
  }

  dispatch(type: string) {
    const ev = new Event(type);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    /* noop */
  }
}

beforeEach(() => {
  // 重置所有 mock 状态
  for (const fn of Object.values(apiMock)) {
    if (typeof fn === 'function' && 'mockReset' in fn) (fn as { mockReset: () => void }).mockReset();
  }
  FakeEventSource.instances = [];
  // @ts-expect-error: assign test double
  globalThis.EventSource = FakeEventSource;
  // jsdom 默认没有 localStorage → 给个最小内存版
  const memStore = new Map<string, string>();
  const stub = {
    getItem: (k: string) => (memStore.has(k) ? memStore.get(k)! : null),
    setItem: (k: string, v: string) => {
      memStore.set(k, v);
    },
    removeItem: (k: string) => {
      memStore.delete(k);
    },
    clear: () => memStore.clear(),
    key: (i: number) => Array.from(memStore.keys())[i] ?? null,
    get length() {
      return memStore.size;
    },
  };
  Object.defineProperty(window, 'localStorage', { value: stub, configurable: true });
  setApiKey('test-key');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------- helpers ----------
function renderInbox() {
  return render(
    <MemoryRouter>
      <InboxPage />
    </MemoryRouter>,
  );
}

function renderSpaces() {
  return render(
    <MemoryRouter>
      <SpacesPage />
    </MemoryRouter>,
  );
}

function makeWorkorder(over: Partial<WorkorderEvent> = {}): WorkorderEvent {
  return {
    event_id: 'evt-1',
    workorder_id: 'WO-A',
    equipment_id: 'CT-001',
    fault_text: '图像有伪影',
    priority: 'urgent',
    reporter_dept: '影像科',
    source: 'wechat',
    created_at: '2025-01-01T10:00:00Z',
    ...over,
  };
}

function makeSpace(over: Partial<Space> = {}): Space {
  return {
    space_id: 'sp-1',
    workorder_id: 'WO-A',
    equipment_id: 'CT-001',
    state: 'in_progress',
    engineer_id: 'eng-1',
    last_step_at: '2025-01-01T10:00:00Z',
    ...over,
  };
}

// ---------- 1. Inbox 列表 + 表单 + 提交 ----------
describe('InboxPage', () => {
  it('渲染工单列表 + 显示行数;新建工单表单提交后列表自动刷新', async () => {
    let listCalls = 0;
    apiMock.listWorkorders.mockImplementation(async () => {
      listCalls += 1;
      if (listCalls === 1) {
        return {
          workorders: [
            makeWorkorder({ event_id: 'evt-1', workorder_id: 'WO-A', priority: 'urgent', created_at: '2025-01-01T10:00:00Z' }),
            makeWorkorder({ event_id: 'evt-2', workorder_id: 'WO-B', priority: 'high', created_at: '2025-01-02T08:00:00Z' }),
          ],
        };
      }
      // 提交后重拉
      return {
        workorders: [
          makeWorkorder({ event_id: 'evt-3', workorder_id: 'WO-C', priority: 'normal', equipment_id: 'VAC-ED', created_at: '2025-01-03T08:00:00Z' }),
          makeWorkorder({ event_id: 'evt-2', workorder_id: 'WO-B', priority: 'high', created_at: '2025-01-02T08:00:00Z' }),
          makeWorkorder({ event_id: 'evt-1', workorder_id: 'WO-A', priority: 'urgent', created_at: '2025-01-01T10:00:00Z' }),
        ],
      };
    });
    apiMock.createWorkorder.mockResolvedValue({ ok: true, space_id: 'sp-new' });

    renderInbox();

    // 第一次 listWorkorders 被调用
    await waitFor(() => expect(apiMock.listWorkorders).toHaveBeenCalled());
    const rows = await screen.findAllByTestId('inbox-row');
    expect(rows.length).toBe(2);
    // 默认时间倒序:WO-B(2025-01-02)在 WO-A(2025-01-01)前
    expect(within(rows[0]).getByText('WO-B')).toBeTruthy();

    // 打开新建表单
    fireEvent.click(screen.getByText('新建工单'));
    fireEvent.input(screen.getByLabelText('工单号 *'), { target: { value: 'WO-C' } });
    fireEvent.input(screen.getByLabelText('设备编号 *'), { target: { value: 'VAC-ED' } });
    fireEvent.input(screen.getByLabelText('故障描述 *'), { target: { value: '负压报警' } });
    fireEvent.click(screen.getByText('提交工单'));

    // 触发 createWorkorder + 触发 listWorkorders 第二次
    await waitFor(() => expect(apiMock.createWorkorder).toHaveBeenCalled());
    expect(apiMock.createWorkorder).toHaveBeenCalledTimes(1);
    const post = apiMock.createWorkorder.mock.calls[0][0];
    expect(post.workorder_id).toBe('WO-C');
    expect(post.equipment_id).toBe('VAC-ED');
    expect(post.fault_text).toBe('负压报警');

    // 列表更新为 3 行
    const updated = await screen.findAllByTestId('inbox-row');
    expect(updated.length).toBe(3);
  });

  it('必填校验:空格工单号 → 显示错误,不发请求', async () => {
    apiMock.listWorkorders.mockResolvedValue({ workorders: [] });
    renderInbox();
    await waitFor(() => expect(apiMock.listWorkorders).toHaveBeenCalled());
    fireEvent.click(screen.getByText('新建工单'));
    // 只填空格 — 通过 native required 但被业务 trim() 拒绝
    fireEvent.input(screen.getByLabelText('工单号 *'), { target: { value: '   ' } });
    fireEvent.input(screen.getByLabelText('设备编号 *'), { target: { value: 'CT-001' } });
    fireEvent.input(screen.getByLabelText('故障描述 *'), { target: { value: '故障' } });
    fireEvent.click(screen.getByText('提交工单'));
    expect(await screen.findByText(/工单号.+设备编号.+故障描述均为必填/)).toBeTruthy();
    expect(apiMock.createWorkorder).not.toHaveBeenCalled();
  });
});

// ---------- 2. Spaces 列表 + SSE 推送 ----------
describe('SpacesPage', () => {
  it('渲染空间列表;EventSource 推送 space_state 后自动重拉并更新列表', async () => {
    let listCalls = 0;
    apiMock.listSpaces.mockImplementation(async () => {
      listCalls += 1;
      if (listCalls === 1) {
        return {
          spaces: [
            makeSpace({ space_id: 'sp-1', state: 'in_progress' }),
          ],
        };
      }
      return {
        spaces: [
          makeSpace({ space_id: 'sp-2', workorder_id: 'WO-C', equipment_id: 'VAC-ED', state: 'awaiting_human', engineer_id: 'eng-2', safety_class: 'A', last_step_at: '2025-01-03T08:00:00Z' }),
          makeSpace({ space_id: 'sp-1', state: 'in_progress' }),
        ],
      };
    });

    renderSpaces();
    await waitFor(() => expect(apiMock.listSpaces).toHaveBeenCalled());
    expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    const es = FakeEventSource.instances[0];
    expect(es.url).toBe('/api/events');

    // 初始 1 张卡片
    await screen.findByText('WO-A');

    // 模拟后端推送 space_state → 自动重拉
    es.dispatch('space_state');

    await waitFor(() => expect(apiMock.listSpaces).toHaveBeenCalledTimes(2));
    // 新卡片 WO-C 出现
    await screen.findByText('WO-C');
    // 状态徽章(待确认 — 同时也是下拉选项文案,所以用 getAllByText 至少 1 个)
    expect(screen.getAllByText('待确认').length).toBeGreaterThan(0);
    // A 类安全等级
    expect(screen.getAllByText('A 类').length).toBeGreaterThan(0);
  });

  it('拉取失败时显示错误条 + 重试按钮', async () => {
    let first = true;
    apiMock.listSpaces.mockImplementation(async () => {
      if (first) {
        first = false;
        const err = new Error('boom') as Error & { isAxiosError?: boolean; response?: { status: number; data: unknown } };
        err.isAxiosError = true;
        err.response = { status: 500, data: { ok: false, error_code: 'WOH_OPERATION_FAILED', error: 'server' } };
        throw err;
      }
      return { spaces: [] };
    });

    renderSpaces();
    expect(await screen.findByText(/加载空间失败/)).toBeTruthy();
    const retryBtn = screen.getByText('重试');
    fireEvent.click(retryBtn);
    await waitFor(() => expect(apiMock.listSpaces).toHaveBeenCalledTimes(2));
    // 重试后错误条消失
    await waitFor(() => {
      expect(screen.queryByText(/加载空间失败/)).toBeNull();
    });
  });
});
