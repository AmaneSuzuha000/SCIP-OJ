import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import type { CellResult } from '@/features/notebook/kernel-protocol';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAssignment: vi.fn(),
  loadKernel: vi.fn(),
  interruptKernel: vi.fn(),
  runCell: vi.fn(),
  listAssignments: vi.fn(),
  listAssignmentSubmissions: vi.fn(),
  listMySubmissions: vi.fn(),
  getSubmissionDetail: vi.fn(),
  latestGrading: vi.fn(),
  submitCode: vi.fn(),
  listCourseLeaderboard: vi.fn(),
  listMyCourses: vi.fn(),
  getInviteCode: vi.fn(),
  listTeacherAssignmentSubmissions: vi.fn(),
  getTeacherGradebook: vi.fn(),
}));

vi.mock('@/features/grading/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/grading/api')>();
  return {
    ...actual,
    getAssignment: mocks.getAssignment,
    listAssignments: mocks.listAssignments,
    listAssignmentSubmissions: mocks.listAssignmentSubmissions,
    listMySubmissions: mocks.listMySubmissions,
    getSubmissionDetail: mocks.getSubmissionDetail,
    latestGrading: mocks.latestGrading,
    submitCode: mocks.submitCode,
    listCourseLeaderboard: mocks.listCourseLeaderboard,
  };
});

vi.mock('@/features/courses/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/courses/api')>();
  return {
    ...actual,
    listMyCourses: mocks.listMyCourses,
  };
});

vi.mock('@/features/teacher/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/teacher/api')>();
  return {
    ...actual,
    getInviteCode: mocks.getInviteCode,
    listTeacherAssignmentSubmissions: mocks.listTeacherAssignmentSubmissions,
    getTeacherGradebook: mocks.getTeacherGradebook,
  };
});

vi.mock('@/features/notebook/kernel', () => ({
  loadKernel: mocks.loadKernel,
  interruptKernel: mocks.interruptKernel,
  runCell: mocks.runCell,
  resetKernelNamespace: vi.fn().mockResolvedValue(undefined),
  prewarmKernel: () => () => {},
}));

const { WorkbenchPage } = await import('./WorkbenchPage');
const { CoursePage } = await import('./CoursePage');
const { TeacherPage } = await import('./TeacherPage');
const { LearnPage } = await import('./LearnPage');
const { LessonPage } = await import('./LessonPage');
const { lessons } = await import('@/features/notebook/lessons');
const { SubmissionsPage } = await import('./SubmissionsPage');
const { useSession } = await import('@/store/session');

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('fresh audit route fixes', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((fn) => fn.mockReset());
    try {
      globalThis.localStorage?.clear?.();
    } catch {
      // Ignore in runtimes without backing localStorage storage.
    }
  });

  it('WorkbenchPage loads prior submission verdict and sends reported_policy on submit', async () => {
    mocks.getAssignment.mockResolvedValue({
      id: 'a-exam',
      course_id: 'c-1',
      problem_id: 'P001',
      pass_score: 90,
      n_instances: 3,
      due_at: null,
      score_policy: 'highest_before_due',
      integrity_policy: 'exam_warn',
    });
    mocks.listAssignmentSubmissions.mockResolvedValue([
      {
        id: 'sub-prev',
        assignment_id: 'a-exam',
        attempt_no: 2,
        created_at: '2026-11-16T10:00:00Z',
        public_code: 'SUB-PREV0002',
        metadata: { late: true },
        gradings: [{ id: 'g-prev', submission_id: 'sub-prev', status: 'done', score: 95, passed: true }],
      },
    ]);
    mocks.latestGrading.mockResolvedValue({
      id: 'g-prev',
      submission_id: 'sub-prev',
      status: 'done',
      score: 95,
      passed: true,
      report_json: { messages: ['此前提交已评测通过'] },
      error_message: null,
    });
    mocks.submitCode.mockResolvedValue({
      ok: true,
      submission_id: 'sub-new',
      public_code: 'SUB-NEW00003',
      attempt_no: 3,
      grading_id: 'g-new',
      status: 'queued',
    });

    renderWithQuery(
      <MemoryRouter initialEntries={['/workbench/a-exam']}>
        <Routes>
          <Route path="/workbench/:assignmentId" element={<WorkbenchPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/最近提交：第 2 次 · SUB-PREV0002 · 逾期提交/)).toBeInTheDocument();
    expect(await screen.findByText('95')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    await waitFor(() => expect(mocks.submitCode).toHaveBeenCalledTimes(1));
    expect(mocks.submitCode.mock.calls[0]![0]).toMatchObject({
      assignmentId: 'a-exam',
      clientIntegrity: expect.objectContaining({
        reported_policy: 'exam_warn',
      }),
    });
  });

  it('WorkbenchPage invalidates an immediate verdict once and pulls a teacher regrade', async () => {
    mocks.getAssignment.mockResolvedValue({ problem_id: 'P001', pass_score: 90 });
    mocks.listAssignmentSubmissions.mockResolvedValue([]);
    mocks.submitCode.mockResolvedValue({ submission_id: 'sub-new', grading_id: 'g-new', attempt_no: 1 });
    const verdict = { id: 'g-new', submission_id: 'sub-new', status: 'done', score: 95, passed: true };
    mocks.latestGrading.mockResolvedValue(verdict);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');

    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/workbench/a-exam']}>
          <Routes><Route path="/workbench/:assignmentId" element={<WorkbenchPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('及格线 90');
    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    expect(await screen.findByText('95')).toBeInTheDocument();
    expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual([
      ['my-submissions'], ['assignment-submissions', 'a-exam'],
      ['my-submissions'], ['leaderboard'], ['assignment-submissions', 'a-exam'], ['submission-detail', 'sub-new'],
    ]);

    mocks.latestGrading.mockResolvedValue({ ...verdict, id: 'g-regrade', score: 98 });
    mocks.listAssignmentSubmissions.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '刷新评测' }));
    expect(await screen.findByText('98')).toBeInTheDocument();
    expect(mocks.listAssignmentSubmissions).toHaveBeenCalledWith('a-exam');
    expect(invalidate).toHaveBeenCalledTimes(6);
  });

  it('WorkbenchPage invalidates the originating assignment after navigation and keeps the next assignment clean', async () => {
    mocks.getAssignment.mockImplementation(async (id) => ({ problem_id: 'P001', pass_score: id === 'a-1' ? 81 : 82 }));
    const accepted = { id: 'old-sub', public_code: 'OLD-SUB', attempt_no: 1 };
    let acceptedOnServer = false;
    mocks.listAssignmentSubmissions.mockImplementation(async (id) => id === 'a-1' && acceptedOnServer ? [accepted] : []);
    mocks.latestGrading.mockResolvedValue(null);
    let finishSubmission!: (receipt: object) => void;
    let finishSelfTest!: (result: CellResult) => void;
    mocks.submitCode.mockImplementation(() => new Promise((resolve) => { finishSubmission = resolve; }));
    mocks.runCell.mockImplementation(() => new Promise((resolve) => { finishSelfTest = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    client.setQueryData(['assignment-submissions', 'a-1'], []);
    client.setQueryData(['my-submissions', 'student'], []);

    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/workbench/a-1']}>
          <Link to="/workbench/a-1">上一项作业</Link>
          <Link to="/workbench/b">下一项作业</Link>
          <Routes><Route path="/workbench/:assignmentId" element={<WorkbenchPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('及格线 81');
    fireEvent.click(screen.getByRole('button', { name: '本地自测' }));
    await waitFor(() => expect(mocks.runCell).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    await waitFor(() => expect(mocks.submitCode).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('link', { name: '下一项作业' }));
    await screen.findByText('及格线 82');

    await act(async () => {
      acceptedOnServer = true;
      finishSubmission({ submission_id: 'old-sub', public_code: 'OLD-SUB', grading_id: 'old-grading' });
      finishSelfTest({ ok: false, stdout: '', error: 'old-self-test', errorType: null });
    });
    expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual([
      ['my-submissions'], ['assignment-submissions', 'a-1'],
    ]);
    expect(client.getQueryState(['my-submissions', 'student'])?.isInvalidated).toBe(true);
    expect(mocks.latestGrading).not.toHaveBeenCalled();
    expect(screen.queryByText(/OLD-SUB|old-self-test/)).toBeNull();
    expect(screen.getByRole('button', { name: '本地自测' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '提交作业' })).toBeEnabled();

    fireEvent.click(screen.getByRole('link', { name: '上一项作业' }));
    expect(await screen.findByText(/最近提交：第 1 次 · OLD-SUB/)).toBeInTheDocument();
  });

  it('WorkbenchPage tracks two accepted submissions through both terminal verdicts', async () => {
    mocks.getAssignment.mockResolvedValue({ problem_id: 'P001', pass_score: 90 });
    mocks.listAssignmentSubmissions.mockResolvedValue([]);
    mocks.submitCode
      .mockResolvedValueOnce({ submission_id: 'sub-1', grading_id: 'g-1', attempt_no: 1, public_code: 'SUB-FIRST' })
      .mockResolvedValueOnce({ submission_id: 'sub-2', grading_id: 'g-2', attempt_no: 2, public_code: 'SUB-SECOND' });
    const scores = new Map<string, number>();
    mocks.latestGrading.mockImplementation(async (id: string) => ({
      id: id.replace('sub-', 'g-'),
      submission_id: id,
      status: scores.has(id) ? 'done' : 'queued',
      score: scores.get(id) ?? null,
      passed: scores.has(id),
    }));
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const invalidatedKeys = () => invalidate.mock.calls.map(([filter]) => filter?.queryKey);
    const acceptedKeys = [['my-submissions'], ['assignment-submissions', 'a-1']];

    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/workbench/a-1']}>
          <Routes><Route path="/workbench/:assignmentId" element={<WorkbenchPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('及格线 90');
    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    expect(await screen.findByText(/SUB-FIRST/)).toBeInTheDocument();
    expect(await screen.findByText('评测中')).toBeInTheDocument();
    expect(invalidatedKeys()).toEqual(acceptedKeys);

    fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
    expect(await screen.findByText(/SUB-SECOND/)).toBeInTheDocument();
    await waitFor(() => expect(client.getQueryData(['grading', 'sub-2'])).toMatchObject({ status: 'queued' }));
    expect(invalidatedKeys()).toEqual([...acceptedKeys, ...acceptedKeys]);

    scores.set('sub-2', 97);
    fireEvent.click(screen.getByRole('button', { name: '刷新评测' }));
    expect(await screen.findByText('97')).toBeInTheDocument();
    expect(invalidatedKeys()).toContainEqual(['submission-detail', 'sub-2']);

    scores.set('sub-1', 91);
    await act(async () => {
      await client.refetchQueries({ queryKey: ['grading', 'sub-1'], type: 'active' });
    });
    await waitFor(() => expect(invalidatedKeys()).toContainEqual(['submission-detail', 'sub-1']));
    expect(screen.queryByText('91')).toBeNull();
    expect(screen.getByText('97')).toBeInTheDocument();
    expect(invalidatedKeys().filter((key) => key?.[0] === 'leaderboard')).toHaveLength(2);
    expect(invalidatedKeys().filter((key) => key?.[0] === 'assignment-submissions')).toHaveLength(4);
    expect(invalidatedKeys().filter((key) => key?.[0] === 'my-submissions')).toHaveLength(4);

    scores.delete('sub-2');
    fireEvent.click(screen.getByRole('button', { name: '刷新评测' }));
    expect(await screen.findByText('评测中')).toBeInTheDocument();
    scores.set('sub-2', 97);
    fireEvent.click(screen.getByRole('button', { name: '刷新评测' }));
    expect(await screen.findByText('97')).toBeInTheDocument();
    expect(invalidatedKeys().filter((key) => key?.[0] === 'submission-detail')).toEqual([
      ['submission-detail', 'sub-2'], ['submission-detail', 'sub-1'],
    ]);
  });

  it('WorkbenchPage saves drafts after a debounce and cancels pending saves on template reset', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
    mocks.getAssignment.mockResolvedValue({
      id: 'a-draft',
      course_id: 'c-1',
      problem_id: 'P001',
      pass_score: 90,
      n_instances: 3,
      due_at: null,
      score_policy: 'highest_before_due',
      integrity_policy: 'standard',
    });
    mocks.listAssignmentSubmissions.mockResolvedValue([]);

    try {
      renderWithQuery(
        <MemoryRouter initialEntries={['/workbench/a-draft']}>
          <Routes>
            <Route path="/workbench/:assignmentId" element={<WorkbenchPage />} />
          </Routes>
        </MemoryRouter>,
      );

      await screen.findByText('及格线 90');
      fireEvent.click(screen.getByRole('button', { name: '代码' }));
      const editor = EditorView.findFromDOM(screen.getByRole('textbox', { name: '作业代码编辑器' }))!;
      const template = editor.state.doc.toString();
      const draftKey = 'scip-oj.draft.a-draft';
      const draft = `${template}\n# saved draft`;

      vi.useFakeTimers();
      try {
        act(() => {
          editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: draft } });
          vi.advanceTimersByTime(249);
        });
        expect(localStorage.getItem(draftKey)).toBeNull();
        act(() => vi.advanceTimersByTime(1));
        expect(localStorage.getItem(draftKey)).toBe(draft);

        act(() => {
          editor.dispatch({ changes: { from: editor.state.doc.length, insert: '\n# pending edit' } });
        });
        fireEvent.click(screen.getByRole('button', { name: '恢复模板' }));
        expect(localStorage.getItem(draftKey)).toBeNull();

        act(() => vi.advanceTimersByTime(301));
        expect(localStorage.getItem(draftKey)).toBeNull();
        expect(editor.state.doc.toString()).toBe(template);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('LessonPage interrupts a running lesson and displays the elapsed time for a later cell run', async () => {
    const kernel = {};
    let resolveFirstRun!: (result: CellResult) => void;
    const firstRun = new Promise<CellResult>((resolve) => {
      resolveFirstRun = resolve;
    });
    const result: CellResult = {
      ok: true,
      stdout: 'ok\n',
      error: null,
      errorType: null,
      elapsedMs: 17,
    };
    mocks.loadKernel.mockResolvedValue(kernel);
    mocks.runCell.mockReturnValueOnce(firstRun).mockResolvedValueOnce(result);

    renderWithQuery(
      <MemoryRouter initialEntries={[`/learn/${lessons[0]!.id}`]}>
        <Routes>
          <Route path="/learn/:lessonId" element={<LessonPage />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: '全部运行' }));
    const stopButton = screen.getByRole('button', { name: '停止运行' });
    await waitFor(() => expect(mocks.runCell).toHaveBeenCalledTimes(1));
    fireEvent.click(stopButton);
    expect(mocks.interruptKernel).toHaveBeenCalledTimes(1);
    expect(stopButton).not.toBeInTheDocument();

    await act(async () => {
      resolveFirstRun(result);
    });
    expect(screen.queryByText('17 ms')).not.toBeInTheDocument();
    expect(mocks.runCell).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getAllByRole('button', { name: '运行' })[0]!);
    expect(await screen.findByText('17 ms')).toBeInTheDocument();
    expect(mocks.runCell).toHaveBeenCalledTimes(2);
  });

  it('CoursePage switches leaderboard filter between overall and specific problem_id', async () => {
    mocks.listAssignments.mockResolvedValue([
      {
        id: 'a1',
        course_id: 'c1',
        problem_id: 'P001',
        pass_score: 90,
        n_instances: 3,
        due_at: null,
        score_policy: 'highest_before_due',
        integrity_policy: 'standard',
      },
      {
        id: 'a2',
        course_id: 'c1',
        problem_id: 'P002',
        pass_score: 90,
        n_instances: 3,
        due_at: null,
        score_policy: 'highest_before_due',
        integrity_policy: 'standard',
      },
    ]);
    mocks.listCourseLeaderboard.mockResolvedValue([]);

    renderWithQuery(
      <MemoryRouter initialEntries={['/course/c1']}>
        <Routes>
          <Route path="/course/:courseId" element={<CoursePage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(mocks.listCourseLeaderboard).toHaveBeenCalledWith('c1', undefined));
    fireEvent.click(await screen.findByRole('button', { name: 'P002' }));
    await waitFor(() => expect(mocks.listCourseLeaderboard).toHaveBeenCalledWith('c1', 'P002'));
  });

  it('TeacherPage inspect dialog renders late flag and integrity review counters', async () => {
    mocks.listMyCourses.mockResolvedValue([
      { id: 'c1', name: '运筹学与线性规划', code: 'OR2026', role: 'teacher' },
    ]);
    mocks.listAssignments.mockResolvedValue([
      {
        id: 'a1',
        course_id: 'c1',
        problem_id: 'P001',
        pass_score: 90,
        n_instances: 3,
        due_at: null,
        score_policy: 'highest_before_due',
        integrity_policy: 'exam_warn',
      },
    ]);
    mocks.getInviteCode.mockResolvedValue('OR-2026');
    mocks.getTeacherGradebook.mockResolvedValue([]);
    mocks.listTeacherAssignmentSubmissions.mockResolvedValue([
      {
        id: 's1',
        assignment_id: 'a1',
        attempt_no: 1,
        created_at: '2026-11-16T10:00:00Z',
        public_code: 'SUB-11112222',
        code_text: 'def solve(inst): return {"objective": 0, "solution": []}',
        metadata: {
          late: true,
          integrity: {
            policy: 'exam_warn',
            client_policy_matches: true,
            counters: {
              elapsed_seconds: 88,
              input_events: 42,
              paste_events: 1,
              blocked_pastes: 0,
              hidden_events: 2,
              drop_events: 0,
            },
          },
        },
        gradings: [
          {
            id: 'g1',
            submission_id: 's1',
            status: 'done',
            score: 100,
            passed: true,
            report_json: null,
            error_message: null,
            created_at: '2026-11-16T10:01:00Z',
          },
        ],
      },
    ]);

    renderWithQuery(
      <MemoryRouter>
        <TeacherPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '提交与成绩' }));
    const select = await screen.findByDisplayValue('选择作业');
    fireEvent.change(select, { target: { value: 'a1' } });
    fireEvent.click(await screen.findByRole('button', { name: '查看' }));

    expect(await screen.findByText('逾期提交')).toBeInTheDocument();
    expect(screen.getByText(/用时 88s · 编辑 42 · 粘贴 1 · 拦截粘贴 0 · 切屏 2/)).toBeInTheDocument();
  });

  it('LearnPage filters cases by category tab and search keyword', async () => {
    renderWithQuery(
      <MemoryRouter>
        <LearnPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole('button', { name: '全部 (11)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '正式同款 (2)' }));
    expect(screen.queryByText(/铝材下料/)).toBeNull();
    expect(screen.getByText(/0-1 背包问题/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '专题拓展 (9)' }));
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索建模案例' }), {
      target: { value: '铝材' },
    });
    expect(screen.getByText(/铝材下料/)).toBeInTheDocument();
    expect(screen.queryByText(/设施选址/)).toBeNull();
  });

  it('SubmissionsPage filters by grading status and expands detail view', async () => {
    useSession.setState({
      session: { user: { id: 'u-stu' } } as never,
      access: 'granted',
    });
    mocks.listMySubmissions.mockResolvedValue([
      {
        id: 's-done',
        assignment_id: 'a1',
        attempt_no: 2,
        created_at: '2026-11-16T10:00:00Z',
        public_code: 'SUB-DONE0001',
        metadata: null,
        gradings: [{ id: 'g1', submission_id: 's-done', status: 'done', score: 100, passed: true }],
      },
      {
        id: 's-err',
        assignment_id: 'a1',
        attempt_no: 1,
        created_at: '2026-11-16T09:00:00Z',
        public_code: 'SUB-ERR00001',
        metadata: { late: true },
        gradings: [{ id: 'g0', submission_id: 's-err', status: 'system_error', score: null, passed: null }],
      },
    ]);
    mocks.getSubmissionDetail.mockResolvedValue({
      id: 's-done',
      assignment_id: 'a1',
      attempt_no: 2,
      created_at: '2026-11-16T10:00:00Z',
      public_code: 'SUB-DONE0001',
      metadata: null,
      code_text: 'def solve(inst): return {"objective": 10, "solution": [1]}',
      gradings: [
        {
          id: 'g1',
          submission_id: 's-done',
          status: 'done',
          score: 100,
          passed: true,
          report_json: { messages: ['全部算例通过'] },
          error_message: null,
        },
      ],
    });

    renderWithQuery(
      <MemoryRouter>
        <SubmissionsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('SUB-DONE0001')).toBeInTheDocument();
    expect(screen.getByText('SUB-ERR00001')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '系统异常' }));
    expect(screen.queryByText('SUB-DONE0001')).toBeNull();
    expect(screen.getByText('SUB-ERR00001')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0]!);
    expect(await screen.findByText('全部算例通过')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制代码' })).toBeInTheDocument();
  });
});
