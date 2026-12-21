declare module 'react-test-renderer' {
  import type { ReactElement } from 'react';
  export interface ReactTestInstance {
    type: unknown;
    props: Record<string, any>;
    children: (ReactTestInstance | string)[];
    parent: ReactTestInstance | null;
    findAll(matches: (node: ReactTestInstance) => boolean): ReactTestInstance[];
  }
  export interface ReactTestRenderer {
    root: ReactTestInstance;
    unmount(): void;
    update(element: ReactElement): void;
  }
  export function create(element: ReactElement): ReactTestRenderer;
  export function act(work: () => Promise<void>): Promise<void>;
}
