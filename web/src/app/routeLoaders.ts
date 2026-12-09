import { matchPath } from 'react-router-dom';

// Route-level splitting keeps first paint free of the editor and anything a
// given visitor never opens.
export const routeLoaders = {
  '/': () => import('@/routes/HomePage').then((m) => ({ default: m.HomePage })),
  '/course/:courseId': () => import('@/routes/CoursePage').then((m) => ({ default: m.CoursePage })),
  '/workbench/:assignmentId': () => import('@/routes/WorkbenchPage').then((m) => ({ default: m.WorkbenchPage })),
  '/learn': () => import('@/routes/LearnPage').then((m) => ({ default: m.LearnPage })),
  '/docs': () => import('@/routes/DocsPage').then((m) => ({ default: m.DocsPage })),
  '/docs/:docId': () => import('@/routes/DocPage').then((m) => ({ default: m.DocPage })),
  '/learn/:lessonId': () => import('@/routes/LessonPage').then((m) => ({ default: m.LessonPage })),
  '/submissions': () => import('@/routes/SubmissionsPage').then((m) => ({ default: m.SubmissionsPage })),
  '/teacher': () => import('@/routes/TeacherPage').then((m) => ({ default: m.TeacherPage })),
  '/login': () => import('@/routes/LoginPage').then((m) => ({ default: m.LoginPage })),
  '/auth/callback': () => import('@/routes/AuthCallbackPage').then((m) => ({ default: m.AuthCallbackPage })),
  '*': () => import('@/routes/NotFoundPage').then((m) => ({ default: m.NotFoundPage })),
};

const prefetched = new Set<keyof typeof routeLoaders>();

export function prefetchRoute(path: string, isStaff?: boolean): void {
  if (typeof navigator === 'undefined') return;
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  if (connection?.saveData) return;

  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  const route = (Object.keys(routeLoaders) as Array<keyof typeof routeLoaders>).find(
    (pattern) => pattern !== '*' && matchPath(pattern, pathname),
  );
  if (!route || (route === '/teacher' && isStaff !== true) || prefetched.has(route)) return;
  prefetched.add(route);
  void routeLoaders[route]().catch(() => { prefetched.delete(route); });
}
