// The one bar over the box while an agent works: for how long, the agents it started, what runs now, and the way to interrupt it.
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Button, Chip, WorkingDot } from './bits';
import type { SubAgent } from './calls';
import { useHost, useLook, Words } from './host';
import { Menu, useAnchor } from './menu';
import { Text } from './text';
import { duration, toMs, type At } from './time';

export interface WorkingBarProps {
  /** Whether it works now. With nothing working and no agent running there is no bar. */
  working: boolean;
  /** When the turn that runs began. */
  since?: At | null;
  /** What runs now, one line. */
  now?: string | null;
  agents?: readonly SubAgent[];
  /** What the one whose work it is is called in the list of agents. */
  name?: string;
  onInterrupt?(): void;
  /** On a small screen: without what runs now. */
  compact?: boolean;
  /** False stops the seconds (the page is behind another). Default true. */
  ticking?: boolean;
  /** The room at both sides. */
  pad?: number;
}

export function WorkingBar({ working, since, now, agents = [], name, onInterrupt, compact, ticking = true, pad = 0 }: WorkingBarProps) {
  const { c, sans } = useLook();
  const { words: w, testID: id } = useHost();
  const a = useAnchor();
  const [open, setOpen] = useState(false);
  const on = agents.filter((x) => x.state === 'running');
  if (!working && !on.length) return null;
  const stateOf = (x: SubAgent) => (x.state === 'running' ? w.running : x.state === 'failed' ? w.failed : w.done);
  const items = [
    ...(name ? [{ icon: 'term' as const, label: name, end: working ? w.running : w.idle }] : []),
    ...agents.map((x) => ({ icon: 'cpu' as const, label: x.about || x.kind, end: stateOf(x), testID: id(`agents-${x.key}`) })),
  ];
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 9,
        marginHorizontal: pad,
        marginBottom: 2,
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderColor: c.greenLine,
        backgroundColor: c.greenBg,
        borderRadius: 9,
      }}
      testID={id('working')}
    >
      <WorkingDot />
      <Text style={{ ...sans('700'), fontSize: 12, color: c.text }}>{working ? w.working : w.inBackground}</Text>
      {since != null ? <RunningFor since={since} ticking={ticking} /> : null}
      {agents.length ? (
        <View ref={a.ref} collapsable={false}>
          <Chip
            tone="green"
            words={`${w.agentsRunning(on.length, agents.length)} ⌄`}
            onPress={() => {
              a.measure();
              setOpen(true);
            }}
            testID={id('agents')}
          />
        </View>
      ) : null}
      {open ? <Menu items={items} at={a.at} onClose={() => setOpen(false)} width={300} testID={id('agents')} /> : null}
      <Words numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: c.muted }}>
        {compact ? '' : (now ?? on[0]?.about ?? '')}
      </Words>
      {working && onInterrupt ? <Button label={`■ ${w.interrupt}`} danger onPress={onInterrupt} testID={id('interrupt')} /> : null}
    </View>
  );
}

/** How long something has run, each second; only these words are drawn again. */
export function RunningFor({ since, ticking = true }: { since: At; ticking?: boolean }) {
  const { c } = useLook();
  const id = useHost().testID;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking, since]);
  return (
    <Words style={{ fontSize: 12, color: c.muted }} testID={id('working-for')}>
      {duration(Math.floor(now / 1000) - Math.floor((toMs(since) ?? now) / 1000))}
    </Words>
  );
}
