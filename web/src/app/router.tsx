import { lazy, Suspense, type ReactNode } from 'react';
import { createBrowserRouter } from 'react-router-dom';
import { routeLoaders } from '@/app/routeLoaders';
import { AppShell } from '@/components/AppShell';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { RequireAccess } from '@/components/RequireAccess';
import { Spinner } from '@/components/ui';

const HomePage = lazy(routeLoaders['/']);
const CoursePage = lazy(routeLoaders['/course/:courseId']);
const WorkbenchPage = lazy(routeLoaders['/workbench/:assignmentId']);
const LearnPage = lazy(routeLoaders['/learn']);
const DocsPage = lazy(routeLoaders['/docs']);
const DocPage = lazy(routeLoaders['/docs/:docId']);
const LessonPage = lazy(routeLoaders['/learn/:lessonId']);
const SubmissionsPage = lazy(routeLoaders['/submissions']);
const TeacherPage = lazy(routeLoaders['/teacher']);
const LoginPage = lazy(routeLoaders['/login']);
const AuthCallbackPage = lazy(routeLoaders['/auth/callback']);
const NotFoundPage = lazy(routeLoaders['*']);

/**
 * Every route goes through here, so one boundary covers the whole app: a page
 * that throws during render shows what failed instead of unmounting the shell
 * and leaving a blank document. It sits inside AppShell, so the navigation stays
 * usable and a student can click somewhere else rather than reload.
 */
function defer(node: ReactNode) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<div className="py-10"><Spinner label="加载页面" /></div>}>
        {node}
      </Suspense>
    </ErrorBoundary>
  );
}

function guarded(node: ReactNode, staff = false) {
  return defer(<RequireAccess staff={staff}>{node}</RequireAccess>);
}

/**
 * GitHub Pages serves a project page from /<repo>/, so the browser path carries
 * a prefix the route table must not see. Without a basename the app renders on
 * the root page only and every deep link lands on the catch-all: the address is
 * correct while the page insists it does not exist.
 *
 * Vite inlines BASE_URL at build time, so this is the same prefix the asset
 * URLs and the injected config.js already use -- one source, not two.
 */
export const router = createBrowserRouter(
  [
    {
      path: '/',
      element: <AppShell />,
      children: [
        { index: true, element: defer(<HomePage />) },
        { path: 'login', element: defer(<LoginPage />) },
        { path: 'auth/callback', element: defer(<AuthCallbackPage />) },
        { path: 'course/:courseId', element: guarded(<CoursePage />) },
        { path: 'workbench/:assignmentId', element: guarded(<WorkbenchPage />) },
        { path: 'learn', element: defer(<LearnPage />) },
        { path: 'learn/:lessonId', element: defer(<LessonPage />) },
        { path: 'docs', element: defer(<DocsPage />) },
        { path: 'docs/:docId', element: defer(<DocPage />) },
        { path: 'submissions', element: guarded(<SubmissionsPage />) },
        { path: 'teacher', element: guarded(<TeacherPage />, true) },
        { path: '*', element: defer(<NotFoundPage />) },
      ],
    },
  ],
  { basename: import.meta.env.BASE_URL.replace(/\/$/, '') || '/' },
);
