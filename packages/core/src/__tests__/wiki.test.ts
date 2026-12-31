import { describe, expect, it } from 'vitest';
import {
  DistriClient,
  DistriWikiClient,
  computeEditDiff,
  createInMemoryDistriWikiStub,
  type ReflectionSignal,
} from '../index';

describe('DistriWikiClient (#70345 / T856 wire contract)', () => {
  it('sends tenancy headers on every RPC, blob, task, and reflection call', async () => {
    const stub = createInMemoryDistriWikiStub({
      initialTasks: [
        {
          task_id: 'tsk_1',
          title: 'Build Primary 5 Fractions lesson',
          status: 'active',
          space_id: 'teacher-drafts',
          updated_at: '2026-12-30T20:00:00Z',
        },
      ],
    });
    const client = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_teacher_1',
      workspaceId: 'ws_demo',
      endUserKey: 'usr_teacher_1',
      readScope: 'own_only',
      fetchImpl: stub.fetch,
    });

    const start = await client.start({ space_id: 'teacher-drafts' });
    expect(start.context_bytes).toBeLessThanOrEqual(3072);
    expect(start.spaces.length).toBeGreaterThanOrEqual(1);

    const tasks = await client.queryTasks({ space_id: 'teacher-drafts' });
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0].task_id).toBe('tsk_1');

    const put = await client.putBlob('teacher-drafts', 'hello-shell', 'text/html');
    expect(put.blob_key).toBe(`workspaces/ws_demo/wiki/teacher-drafts/${put.sha256}`);
    const blob = await client.getBlob('teacher-drafts', put.sha256);
    expect(new TextDecoder().decode(blob)).toBe('hello-shell');

    for (const req of stub.requests) {
      expect(req.headers['authorization']).toBe('Bearer tok_teacher_1');
      expect(req.headers['x-workspace-id']).toBe('ws_demo');
      expect(req.headers['x-end-user-key']).toBe('usr_teacher_1');
    }
  });

  it('preserves draft-until-saved invariant across new -> edit -> publish -> archive -> restore with stable doc_id', async () => {
    const stub = createInMemoryDistriWikiStub();
    const teacher1 = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_t1',
      workspaceId: 'ws_demo',
      endUserKey: 'usr_teacher_1',
      fetchImpl: stub.fetch,
    });
    const teacher2 = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_t2',
      workspaceId: 'ws_demo',
      endUserKey: 'usr_teacher_2',
      fetchImpl: stub.fetch,
    });

    const draft = await teacher1.create({
      space_id: 'classroom-shared',
      path: 'maths/p5-fractions-bar-model',
      title: 'P5 Fractions & Ratio Bar Models',
      doc_form: 'page',
      format: 'doc/markdown@v1',
      status: 'draft',
      visibility: 'private',
      body_markdown: '# Fractions\nLine 1\nLine 2',
      envelope_meta: { subject: 'maths', level: 'p5' },
    });

    expect(draft.status).toBe('draft');
    expect(draft.visibility).toBe('private');
    expect(draft.rev).toBe(1);

    await expect(teacher2.show({ doc_id: draft.doc_id })).rejects.toThrow(/Draft is visible only/);

    const edited = await teacher1.edit({
      doc_id: draft.doc_id,
      base_rev: 1,
      body_markdown: '# Fractions\nLine 1\nLine 2 revised\nLine 3',
      summary: 'Clarified worked example',
    });
    expect(edited.doc_id).toBe(draft.doc_id);
    expect(edited.status).toBe('draft');
    expect(edited.rev).toBe(2);

    const published = await teacher1.publish({
      doc_id: draft.doc_id,
      visibility: 'workspace',
    });
    expect(published.doc_id).toBe(draft.doc_id);
    expect(published.status).toBe('published');
    expect(published.visibility).toBe('workspace');
    expect(published.rev).toBe(3);

    const viewed = await teacher2.show({ doc_id: draft.doc_id });
    expect(viewed.doc_id).toBe(draft.doc_id);
    expect(viewed.status).toBe('published');

    const archived = await teacher1.archive(draft.doc_id, 'End of term');
    expect(archived.doc_id).toBe(draft.doc_id);
    expect(archived.status).toBe('archived');
    expect(archived.rev).toBe(4);

    const restored = await teacher1.restore(draft.doc_id, 'draft', 'Re-opened');
    expect(restored.doc_id).toBe(draft.doc_id);
    expect(restored.status).toBe('draft');
    expect(restored.rev).toBe(5);

    expect(stub.revisions.get(draft.doc_id)).toHaveLength(5);
  });

  it('supports document export and Spyglass analytics cubes, query, reports, export, and refresh', async () => {
    const stub = createInMemoryDistriWikiStub();
    const client = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_t1',
      workspaceId: 'ws_demo',
      endUserKey: 'usr_teacher_1',
      fetchImpl: stub.fetch,
    });

    // Register cube by slug, list, and delete
    const cube = await client.upsertAnalyticsCubeBySlug('student-mastery', {
      description: 'Student mastery metrics',
      query_endpoint_url: 'https://zippy.example/api/spyglass/query',
      cube_schema_yaml: 'cubes: []',
    });
    expect(cube.name).toBe('student-mastery');

    const cubes = await client.listAnalyticsCubes();
    expect(cubes).toHaveLength(1);

    // Execute Spyglass query
    const queryRes = await client.queryAnalytics({
      cube_config_name: 'student-mastery',
      query: { cube: 'mastery', measures: ['avg_score'], dimensions: ['topic'] },
      execution_mode: 'live',
    });
    expect(queryRes.row_count).toBe(1);
    expect(queryRes.rows[0].value).toBe(42);

    // Create analytics report (doc/report@v1), list, get, export, refresh
    const report = await client.createAnalyticsReport({
      space_id: 'teacher-drafts',
      path: 'reports/fractions-comparison',
      title: 'Fractions Comparison',
      body_markdown: '# Fractions Comparison\nSummary',
      status: 'draft',
      visibility: 'private',
    });
    expect(report.format).toBe('doc/report@v1');

    const listed = await client.listAnalyticsReports({ space_id: 'teacher-drafts' });
    expect(listed).toHaveLength(1);

    const fetched = await client.getAnalyticsReport(report.doc_id);
    expect(fetched.title).toBe('Fractions Comparison');

    const reportExport = await client.exportAnalyticsReport(report.doc_id, { target: 'pdf' });
    expect(reportExport.target).toBe('pdf');
    expect(reportExport.page_id).toBe(report.doc_id);

    const refreshed = await client.refreshAnalyticsReport(report.doc_id);
    expect(refreshed.export.rev).toBe(2);

    // Export via POST /v1/wiki/export
    const wikiExport = await client.exportDocument(report.doc_id, 'docx');
    expect(wikiExport.mime).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(wikiExport.artifact_url).toContain('/v1/wiki/blobs/');

    const deleted = await client.deleteAnalyticsCube(cube.id);
    expect(deleted.deleted).toBe(true);
  });

  it('computes edit diffs and emits all 4 Level 2 reflection telemetry signals', async () => {
    const stub = createInMemoryDistriWikiStub();
    const observed: ReflectionSignal[] = [];
    const client = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_t1',
      workspaceId: 'ws_demo',
      endUserKey: 'usr_teacher_1',
      fetchImpl: stub.fetch,
      onReflectionSignal: (s) => observed.push(s),
    });

    const diff = computeEditDiff('A\nB\nC', 'A\nB updated\nC\nD');
    expect(diff.lines_added).toBe(2);
    expect(diff.lines_removed).toBe(1);

    const now = '2026-12-30T20:15:00Z';
    const signals: ReflectionSignal[] = [
      {
        kind: 'artifact_edited',
        doc_id: 'pg1',
        space_id: 'teacher-drafts',
        format: 'doc/markdown@v1',
        rev_from: 1,
        rev_to: 3,
        diff,
        emitted_at: now,
      },
      {
        kind: 'needs_fix_retry',
        doc_id: 'pg1',
        space_id: 'teacher-drafts',
        format: 'doc/markdown@v1',
        attempt: 2,
        reason: 'Missing worked example step',
        emitted_at: now,
      },
      {
        kind: 'shell_verdict',
        doc_id: 'pg1',
        shell_id: 'fraction-lab@1',
        stage: 'verifier',
        passed: true,
        score: 3,
        max_score: 3,
        fixtures_passed: 3,
        fixtures_total: 3,
        emitted_at: now,
      },
      {
        kind: 'user_rating_conversion',
        doc_id: 'pg1',
        space_id: 'teacher-drafts',
        format: 'doc/markdown@v1',
        rev: 3,
        action: 'save',
        thumb: 'up',
        visibility: 'workspace',
        emitted_at: now,
      },
    ];

    for (const signal of signals) {
      const ack = await client.emitReflectionSignal(signal);
      expect(ack.accepted).toBe(true);
    }

    expect(observed).toHaveLength(4);
    expect(stub.signals.map((s) => s.kind)).toEqual([
      'artifact_edited',
      'needs_fix_retry',
      'shell_verdict',
      'user_rating_conversion',
    ]);
  });

  it('negotiates REST fallback for propose preserving surrounding paragraphs, rejects stale base_rev, and distinguishes 404 unavailable tasks from real empty list', async () => {
    const calls: string[] = [];
    let capturedProposedBody = '';
    let tasksReturn404 = true;
    const multiParagraphBody =
      'Paragraph 1: Intro\n\nParagraph 2: Old detail\n\nParagraph 3: Conclusion';
    const restFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);

      if (url.endsWith('/wiki/rpc')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/wiki/spaces') && method === 'GET') {
        return new Response(JSON.stringify({ spaces: [] }), { status: 200 });
      }
      if (url.endsWith('/wiki/context') && method === 'GET') {
        return new Response(JSON.stringify({ byte_len: 12, memory_summary: [] }), { status: 200 });
      }
      if (url.endsWith('/wiki/pages/doc-123') && method === 'GET') {
        return new Response(
          JSON.stringify({
            page: {
              id: 'doc-123',
              space_id: 'sp-1',
              path: 'lessons/multi',
              title: 'Multi Paragraph',
              doc_form: 'page',
              format: 'doc/markdown@v1',
              status: 'draft',
              visibility: 'private',
              head_rev: 2,
            },
            revision: {
              rev: 2,
              body_markdown: multiParagraphBody,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/wiki/pages/doc-123/proposals') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { proposed_body: string; why: string };
        capturedProposedBody = body.proposed_body;
        return new Response(
          JSON.stringify({
            id: 'wp_rest_1',
            page_id: 'doc-123',
            base_rev: 2,
            why: body.why,
            status: 'open',
            created_at: '2026-12-31T04:20:00Z',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/tasks/query') && method === 'POST') {
        if (tasksReturn404) return new Response('Not Found', { status: 404 });
        return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
      }
      return new Response('Unhandled', { status: 500 });
    };

    const client = new DistriWikiClient({
      baseUrl: 'http://127.0.0.1:1341/v1',
      accessToken: 'tok_rest',
      workspaceId: 'ws_rest',
      endUserKey: 'usr_1',
      fetchImpl: restFetch,
    });

    await client.start();

    await expect(
      client.propose({
        doc_id: 'doc-123',
        base_rev: 1,
        old_text: 'Paragraph 2: Old detail',
        new_text: 'Paragraph 2: Updated detail',
        why: 'Stale edit',
      }),
    ).rejects.toThrow(/Stale base revision/);

    const prop = await client.propose({
      doc_id: 'doc-123',
      base_rev: 2,
      old_text: 'Paragraph 2: Old detail',
      new_text: 'Paragraph 2: Updated detail',
      why: 'Improve clarity',
    });
    expect(prop.proposal_id).toBe('wp_rest_1');
    expect(prop.doc_id).toBe('doc-123');
    expect(capturedProposedBody).toBe(
      'Paragraph 1: Intro\n\nParagraph 2: Updated detail\n\nParagraph 3: Conclusion',
    );
    expect(calls).toContain('POST http://127.0.0.1:1341/v1/wiki/pages/doc-123/proposals');

    const unavail = await client.queryTasks();
    expect(unavail.tasks).toEqual([]);
    expect(unavail.unavailable).toBe(true);

    tasksReturn404 = false;
    const empty = await client.queryTasks();
    expect(empty.tasks).toEqual([]);
    expect(empty.unavailable).toBe(false);
  });

  it('creates a configured DistriWikiClient via DistriClient.createWikiClient()', async () => {
    const stub = createInMemoryDistriWikiStub();
    const coreClient = new DistriClient({
      baseUrl: 'https://api-dev.distri.dev',
      accessToken: 'tok_core',
      workspaceId: 'ws_core',
      fetchImpl: stub.fetch,
    });

    const wiki = coreClient.createWikiClient({ endUserKey: 'usr_core' });
    const start = await wiki.start();
    expect(start.spaces.length).toBeGreaterThanOrEqual(1);
    expect(stub.requests[0].url).toBe('https://api-dev.distri.dev/v1/wiki/rpc');
    expect(stub.requests[0].headers['authorization']).toBe('Bearer tok_core');
    expect(stub.requests[0].headers['x-workspace-id']).toBe('ws_core');
    expect(stub.requests[0].headers['x-end-user-key']).toBe('usr_core');
  });
});
