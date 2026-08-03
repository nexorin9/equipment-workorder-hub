import { createBrowserRouter, Navigate } from 'react-router-dom';
import { Layout } from './pages/Layout';
import { InboxPage } from './pages/Inbox';
import { SpacesPage } from './pages/Spaces';
import { SpaceDetailPage } from './pages/SpaceDetail';
import { LearningsPage } from './pages/Learnings';

// 工作台路由表:
// - /inbox   工单事件收件箱(新单 / 待派)
// - /spaces  在途空间(并行空间 + 状态徽章)
// - /spaces/:id  单空间详情(claim/complete/handOff + 步骤栈)
// - /learnings SOP/经验(版本化 + 采纳)
// 后续 task 27/28 会填充页面实现;此处先占位以便 router.tsx 编译通过 + build 不报错
export const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <Navigate to="/inbox" replace /> },
      { path: 'inbox', element: <InboxPage /> },
      { path: 'spaces', element: <SpacesPage /> },
      { path: 'spaces/:id', element: <SpaceDetailPage /> },
      { path: 'learnings', element: <LearningsPage /> },
    ],
  },
]);