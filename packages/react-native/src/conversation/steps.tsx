// What an agent did between its words: a run of calls folded into one line, one call with its diff or its output, an agent it started,
// a line of what it did.
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { Chip, Face, Time, type Hover } from './bits';
import { took, tally, type SubAgent, type ToolCall } from './calls';
import { useHost, useLook, Words } from './host';
import { Icon, RunningMark, type IconName } from './icons';
import type { ActivityRow } from './rows';
import { Pressable, slop, Text } from './text';
import type { At } from './time';

/** One line of what was done, in a thin box. A press may open what is under it. */
export function ActivityLine({
  icon,
  lead,
  children,
  at,
  end,
  open,
  onPress,
  whole,
  testID,
}: {
  icon?: IconName;
  /** In place of the icon. */ lead?: ReactNode;
  children: ReactNode;
  at?: At;
  end?: string | null;
  open?: boolean;
  onPress?(): void;
  /** Never cut short. */ whole?: boolean;
  testID?: string;
}) {
  const { c } = useLook();
  const { touch } = useHost();
  // canopy's height on a phone too. Lines stand 4 apart, one under another: each reaches 2 past its edges, so that two never take the
  // same touch (a reach of 40 would make a taller line).
  const finger = touch && !!onPress;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : 'text'}
      aria-expanded={onPress && open !== undefined ? open : undefined}
      testID={testID}
      hitSlop={finger ? slop(touch, 36) : undefined}
      style={({ pressed, hovered }: Hover) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingVertical: 5,
          paddingHorizontal: 9,
          marginTop: 4,
          borderWidth: 1,
          borderColor: c.hair,
          borderRadius: 7,
          backgroundColor: c.surface,
        },
        (pressed || hovered) && !!onPress && { borderColor: c.faint },
      ]}
    >
      {lead ?? (icon ? <Icon name={icon} size={13} /> : null)}
      <Words numberOfLines={whole ? undefined : 2} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: c.body }}>
        {children}
      </Words>
      {end ? <Words style={{ fontSize: 12, color: c.muted }}>{end}</Words> : null}
      {at ? <Time at={at} size={10.5} /> : null}
    </Pressable>
  );
}

export function Activity({ row: r }: { row: ActivityRow }) {
  const { c, sans } = useLook();
  const id = useHost().testID;
  if (r.bare)
    return (
      <Words style={{ fontSize: 12, color: c.muted }} testID={id('activity-bare')}>
        {r.text}
      </Words>
    );
  return (
    <ActivityLine icon={r.icon} at={r.timed ? r.at : undefined} end={r.end} onPress={r.onPress} whole={r.whole} testID={id('activity')}>
      {r.lead ? <Text style={{ ...sans('600'), color: c.text }}>{r.lead}</Text> : null}
      {r.text}
    </ActivityLine>
  );
}

/** Calls folded into one line: how many, which tools, how long or when; a press opens them under it. `thin`: under a name, in a
 *  conversation; else on its own, in a transcript. */
export function ToolCalls({ calls, at, thin }: { calls: readonly ToolCall[]; at: At; thin?: boolean }) {
  const { c, mono, sans } = useLook();
  const { words, testID: id, touch } = useHost();
  const [open, setOpen] = useState(false);
  const failed = calls.some((x) => x.state === 'failed'),
    running = calls.find((x) => x.state === 'running');
  const sign = running ? <RunningMark /> : <Words style={{ fontSize: 13, color: failed ? c.red : c.green }}>{failed ? '✕' : '✓'}</Words>;
  const what = running ? `${running.name} ${running.about}` : tally(calls);
  const list = open ? (
    <View
      style={{
        borderWidth: 1,
        borderTopWidth: 0,
        borderColor: c.hair,
        borderBottomLeftRadius: 8,
        borderBottomRightRadius: 8,
        backgroundColor: c.bg,
      }}
    >
      {calls.map((x) => (
        <Call key={x.key} call={x} />
      ))}
    </View>
  ) : null;
  const turn = () => setOpen(!open);
  if (thin) {
    return (
      <View>
        <ActivityLine lead={sign} end={running ? words.running : took(calls)} open={open} onPress={turn} testID={id('tools')}>
          <Text style={{ ...sans('600'), color: c.text }}>{words.calls(calls.length)}</Text>
          <Text style={{ fontFamily: mono, fontSize: 11.5, color: c.muted }}>{`  ${what}`}</Text>
        </ActivityLine>
        {list}
      </View>
    );
  }
  return (
    <View testID={id('tools-box')}>
      <Pressable
        onPress={turn}
        accessibilityRole="button"
        aria-expanded={open}
        testID={id('tools')}
        // canopy's height. A transcript's lines stand about 10 apart: it reaches 5 past them, and not into the first call under it once it
        // is open.
        hitSlop={touch ? { top: 5, bottom: open ? 0 : 5, left: 0, right: 0 } : undefined}
        style={({ hovered }: Hover) => [
          {
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingVertical: 6,
            paddingHorizontal: 10,
            borderWidth: 1,
            borderColor: c.hair,
            borderRadius: 8,
            backgroundColor: c.surface,
          },
          open && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
          hovered && { borderColor: c.faint },
        ]}
      >
        {sign}
        <Text style={{ ...sans('700'), fontSize: 12, color: c.body }}>{words.calls(calls.length)}</Text>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: mono, fontSize: 11.5, color: c.muted }}>
          {what}
        </Text>
        <Time at={at} size={10.5} />
      </Pressable>
      {list}
    </View>
  );
}

/** One call: its tool, what it was run on, what came back in a few words; a press opens its diff, or its input and output. */
export function Call({ call }: { call: ToolCall }) {
  const { c, mono, sans } = useLook();
  const { testID: id } = useHost();
  const [open, setOpen] = useState(false);
  const code = { fontFamily: mono, fontSize: 11, lineHeight: 16 } as const;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: c.hair }} testID={id('call')}>
      <Pressable
        onPress={() => setOpen(!open)}
        accessibilityRole="button"
        aria-expanded={open}
        // Calls stand one on another with no room between: each is pressed in its own height, as in canopy.
        style={({ hovered }: Hover) => [
          { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4, paddingLeft: 30, paddingRight: 10 },
          hovered && { backgroundColor: c.raised },
        ]}
      >
        <Text style={{ ...sans('600'), fontSize: 11.5, color: c.body }}>{call.name}</Text>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, ...code, fontSize: 11.5, color: c.muted }}>
          {call.about}
        </Text>
        <Words style={{ fontSize: 11, color: call.state === 'failed' ? c.red : call.state === 'running' ? c.accentInk : c.muted }}>
          {call.stat}
        </Words>
        <Time at={call.at} size={10.5} />
      </Pressable>
      {open ? (
        <View style={{ backgroundColor: c.log, paddingVertical: 6, paddingHorizontal: 12, gap: 4 }} testID={id('call-open')}>
          {call.diff ? (
            call.diff.map((d, i) => (
              <Text
                key={i}
                selectable
                style={{ ...code, color: d.sign === '-' ? c.red : d.sign === '+' ? c.green : c.muted }}
              >{`${d.sign} ${d.text}`}</Text>
            ))
          ) : (
            <Text selectable style={{ ...code, color: c.body }}>
              {call.input}
            </Text>
          )}
          {call.output ? (
            <Text selectable style={{ ...code, color: call.state === 'failed' ? c.red : c.muted }}>
              {call.output}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** An agent started inside the work: its kind, what it was asked, whether it runs; a press opens the call that started it. */
export function SubAgentLine({ agent: a, thin }: { agent: SubAgent; thin?: boolean }) {
  const { c, sans } = useLook();
  const { words, testID: id, touch } = useHost();
  const [open, setOpen] = useState(false);
  const state =
    a.state === 'done'
      ? `${words.done}${a.took ? ` · ${a.took}` : ''}`
      : a.state === 'failed'
        ? words.failed
        : a.background
          ? words.runningInBackground
          : words.running;
  return (
    <View testID={id('agent')}>
      <Pressable
        onPress={() => setOpen(!open)}
        accessibilityRole="button"
        aria-expanded={open}
        // As a line of what was done (thin), or as the tools of a transcript.
        hitSlop={!touch ? undefined : thin ? slop(touch, 36) : { top: 5, bottom: open ? 0 : 5, left: 0, right: 0 }}
        style={[
          { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 24 },
          thin && {
            paddingHorizontal: 9,
            paddingVertical: 4,
            marginTop: 4,
            borderWidth: 1,
            borderColor: c.hair,
            borderRadius: 7,
            backgroundColor: c.surface,
          },
        ]}
      >
        <Face who={{ id: '', kind: 'agent', name: a.kind }} size={16} />
        <Text style={{ ...sans('700'), fontSize: 12, color: c.body }}>{a.kind}</Text>
        <Words numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: 12, color: c.body }}>
          {a.about}
        </Words>
        <Chip small tone={a.state === 'failed' ? 'red' : a.state === 'done' ? 'green' : 'blue'} words={state} />
      </Pressable>
      {open ? (
        <View style={{ borderWidth: 1, borderColor: c.hair, borderRadius: 8 }}>
          <Call call={a.call} />
        </View>
      ) : null}
    </View>
  );
}
