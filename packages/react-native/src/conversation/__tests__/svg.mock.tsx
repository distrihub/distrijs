import type { ReactNode } from 'react';

const Svg = ({ children, width, height }: { children?: ReactNode; width?: number; height?: number }) => <svg width={width} height={height}>{children}</svg>;
export const Path = ({ d }: { d?: string }) => <path d={d} />;
export default Svg;
