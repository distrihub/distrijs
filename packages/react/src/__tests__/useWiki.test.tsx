/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { DistriWikiClient, createInMemoryDistriWikiStub } from '@distri/core';
import {
  WikiClientProvider,
  useDistriWiki,
  useDistriDocument,
  useDistriExport,
  useDistriAnalytics,
} from '../index';

function makeClient() {
  const stub = createInMemoryDistriWikiStub();
  const client = new DistriWikiClient({
    baseUrl: 'https://api-dev.distri.dev/v1',
    accessToken: 'tok_web',
    workspaceId: 'ws_web',
    endUserKey: 'usr_teacher_web',
    fetchImpl: stub.fetch,
  });
  return { stub, client };
}

describe('@distri/react headless wiki, document, export & analytics hooks', () => {
  it('loads spaces via useDistriWiki and creates, edits, publishes, and exports a document', async () => {
    const { client } = makeClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <WikiClientProvider client={client}>{children}</WikiClientProvider>
    );

    const { result: wiki } = renderHook(() => useDistriWiki({ spaceId: 'teacher-drafts' }), {
      wrapper,
    });

    await waitFor(() => {
      expect(wiki.current.spaces.length).toBeGreaterThanOrEqual(2);
    });

    let docId = '';
    await act(async () => {
      const created = await wiki.current.createDocument({
        space_id: 'teacher-drafts',
        path: 'lessons/fractions',
        title: 'Fractions Mini-Lesson',
        doc_form: 'page',
        format: 'doc/markdown@v1',
        status: 'draft',
        visibility: 'private',
        body_markdown: '# Fractions\nInitial draft',
      });
      docId = created.doc_id;
    });

    expect(docId).toBeTruthy();

    const { result: doc } = renderHook(() => useDistriDocument({ docId }), { wrapper });
    await waitFor(() => {
      expect(doc.current.document?.doc_id).toBe(docId);
    });

    await act(async () => {
      await doc.current.edit({
        base_rev: 1,
        body_markdown: '# Fractions\nUpdated draft',
      });
    });
    expect(doc.current.document?.rev).toBe(2);

    await act(async () => {
      await doc.current.publish({ visibility: 'link' });
    });
    expect(doc.current.document?.status).toBe('published');
    expect(doc.current.document?.visibility).toBe('link');

    const { result: exp } = renderHook(() => useDistriExport(), { wrapper });
    await act(async () => {
      const res = await exp.current.exportDocument(docId, 'pdf');
      expect(res.mime).toBe('application/pdf');
    });
    expect(exp.current.lastExport?.artifact_url).toContain('/v1/wiki/blobs/');
  });

  it('queries Spyglass analytics cubes and creates/refreshes reports via useDistriAnalytics', async () => {
    const { client } = makeClient();
    const { result } = renderHook(() => useDistriAnalytics({ client }));

    await act(async () => {
      await result.current.upsertCube('mastery', {
        query_endpoint_url: 'https://zippy.example/api/spyglass/query',
      });
    });
    expect(result.current.cubes).toHaveLength(1);

    await act(async () => {
      const res = await result.current.query({
        cube_config_name: 'mastery',
        query: { cube: 'mastery', measures: ['avg_score'] },
      });
      expect(res.row_count).toBe(1);
    });
    expect(result.current.lastQueryResult?.row_count).toBe(1);

    let reportId = '';
    await act(async () => {
      const created = await result.current.createReport({
        space_id: 'teacher-drafts',
        path: 'reports/p5-mastery',
        title: 'P5 Mastery Report',
        body_markdown: '# Mastery',
      });
      reportId = created.doc_id;
    });
    expect(result.current.reports).toHaveLength(1);

    await act(async () => {
      const refreshed = await result.current.refreshReport(reportId);
      expect(refreshed.export.rev).toBe(2);
    });
  });
});
