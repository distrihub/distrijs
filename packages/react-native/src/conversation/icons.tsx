// The icons the pieces need: one line each on a 24 grid, round ends.
import Svg, { Path } from 'react-native-svg';
import { useLook } from './host';

const PATHS = {
  chat: 'M4 5h16v11H9l-5 4z',
  play: 'M7 5l12 7-12 7z',
  term: 'm5 8 4 4-4 4M12 16h7',
  flow: 'M5 5h5v5H5zM14 14h5v5h-5zM10 7h4a3 3 0 0 1 3 3v4',
  file: 'M6 3h9l4 4v14H6zM9 12h7M9 16h7M9 8h3',
  cpu: 'M7 7h10v10H7zM10 10h4v4h-4zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  back: 'M15 5l-7 7 7 7',
  x: 'M6 6l12 12M18 6 6 18',
  box: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  boxed: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, color, stroke = 1.7 }: { name: IconName; size?: number; color?: string; stroke?: number }) {
  const { c } = useLook();
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d={PATHS[name]}
        stroke={color ?? c.muted}
        strokeWidth={name === 'more' ? stroke * 1.6 : stroke}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </Svg>
  );
}

/** The dashed ring of what runs. */
export function RunningMark({ size = 13, color }: { size?: number; color?: string }) {
  const { c } = useLook();
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12 21.5a9.5 9.5 0 1 0 0-19 9.5 9.5 0 0 0 0 19z"
        stroke={color ?? c.accentInk}
        strokeWidth={1.9}
        strokeDasharray="2.6 1.7"
        fill="none"
      />
    </Svg>
  );
}
