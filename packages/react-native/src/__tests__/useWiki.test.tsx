/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  DistriWikiClient,
  WikiClientProvider,
  createInMemoryDistriWikiStub,
  useDistriAnalytics,
  useDistriDocument,
  useDistriExport,
  useDistriWiki,
} from '../index';

vi.mock('react-native', async () => import('./react-native.mock'));

describe('@distri/react-native headless wiki, document, export & analytics SDK parity', () => {
  it('exposes the exact same platform-agnostic client and hooks as @distri/react', async () => {
    const stub = createInMemoryDistriWikiStub();
    const client = new DistriWikiClient({
      baseUrl: 'https://api-dev.distri.dev/v1',
      accessToken: 'tok_mobile',
      workspaceId: 'ws_mobile',
      endUserKey: 'usr_teacher_mobile',
      fetchImpl: stub.fetch,
    });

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
        path: 'mobile/fractions-card',
        title: 'Mobile Fractions Lesson',
        doc_form: 'page',
        format: 'doc/markdown@v1',
        status: 'draft',
        visibility: 'private',
        body_markdown: '# Mobile Draft',
      });
      docId = created.doc_id;
    });

    const { result: doc } = renderHook(() => useDistriDocument({ docId }), { wrapper });
    await waitFor(() => {
      expect(doc.current.document?.title).toBe('Mobile Fractions Lesson');
    });

    const { result: exp } = renderHook(() => useDistriExport(), { wrapper });
    await act(async () => {
      const res = await exp.current.exportDocument(docId, 'markdown');
      expect(res.mime).toBe('text/markdown');
    });

    const { result: analytics } = renderHook(() => useDistriAnalytics(), { wrapper });
    await act(async () => {
      const q = await analytics.current.query({
        query: { cube: 'mastery', measures: ['count'] },
      });
      expect(q.row_count).toBe(1);
    });
  });
});
