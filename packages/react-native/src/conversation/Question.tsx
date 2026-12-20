// What a question put to me is answered with, wherever it stands: yes or no with a word why, one of its options, its fields, or words.
// The app sends the answer; answered, the question leaves the rows by itself.
import { useEffect, useState } from 'react';
import { askTakesAnswer, type AskView } from '@distri/protocol';
import { Pressable, Text, TextInput, View } from 'react-native';
import { contentOf, readAsk, type AskAnswer } from './asks';
import { Button } from './bits';
import { useHost, useLook, Words } from './host';
import type { AskField, OpenAsk } from './rows';
import { useDistriTheme } from '../theme';

export interface QuestionProps {
  ask: OpenAsk;
  /** Sends the answer. `false`: it was not sent after all (a "sure?" that was answered no), so it can be given again; what it throws is
   *  said under the question. */
  onAnswer(answer: AskAnswer): Promise<unknown>;
  /** Put it aside, unanswered. Without it there is no such button. */
  onPutAside?(): void;
  /** In a list, away from its conversation: leads to it, where a form is filled and words are written. */
  onOpen?(): void;
  /** At a row's right end. */
  right?: boolean;
}

export function Question({ ask: a, onAnswer, onPutAside, onOpen, right }: QuestionProps) {
  const { c, sans } = useLook();
  const { words: w, testID: id } = useHost();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState<'decline' | 'words' | null>(null);
  const [words, setWords] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const { kind, options, fields } = readAsk(a),
    key = a.ask.key;
  const input = useInput();
  const over = useOver(a.ask);
  const t = (name: string, part?: string) => id(`ask-${name}-${key}${part === undefined ? '' : `-${part}`}`);
  if (a.aside) {
    const { words: said, back } = a.aside;
    return (
      <View
        style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: right ? 'flex-end' : 'flex-start', gap: 10 }}
        testID={t('put-aside')}
      >
        <Words style={{ flexShrink: 1, fontSize: 12.5, lineHeight: 17, color: c.muted }}>{said}</Words>
        {back ? <Button label={w.bringBack} onPress={back} testID={t('back')} /> : null}
      </View>
    );
  }
  if (over) {
    return (
      <Words style={{ fontSize: 12.5, color: c.muted }} testID={t('expired')}>
        {w.expired}
      </Words>
    );
  }
  const send = async (x: AskAnswer) => {
    setBusy(true);
    setError(null);
    // Sent, it stays busy until the question leaves: a second press would answer twice.
    try {
      if ((await onAnswer(x)) === false) setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const filled = Object.fromEntries(fields.map((f) => [f.key, values[f.key] ?? f.value ?? '']));
  const aside =
    onPutAside && a.canPutAside !== false ? (
      <Button
        label={w.putAside}
        disabled={busy}
        onPress={() => {
          setError(null);
          onPutAside();
        }}
        testID={t('aside')}
      />
    ) : null;
  const why = error ?? a.refused;
  return (
    <View style={[{ gap: 6 }, right && { alignItems: 'flex-end' }, busy && { opacity: 0.6 }]} testID={id(`ask-${key}`)}>
      {writing ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, width: right ? 360 : undefined, maxWidth: 520 }}>
          <TextInput
            autoFocus
            value={words}
            onChangeText={setWords}
            editable={!busy}
            placeholder={writing === 'decline' ? w.whyNotHint : w.yourAnswer}
            placeholderTextColor={c.faint}
            accessibilityLabel={writing === 'decline' ? w.whyNot : w.yourAnswer}
            testID={t('words')}
            onSubmitEditing={() =>
              writing === 'decline' ? void send({ kind: 'decline', words }) : words.trim() ? void send({ kind: 'words', words }) : undefined
            }
            style={[input, { flex: 1, minWidth: 0 }]}
          />
          {writing === 'decline' ? (
            <Button
              label={w.decline}
              amber
              disabled={busy}
              onPress={() => void send({ kind: 'decline', words })}
              testID={t('decline-send')}
            />
          ) : (
            <Button
              label={w.send}
              primary
              disabled={busy || !words.trim()}
              onPress={() => void send({ kind: 'words', words })}
              testID={t('words-send')}
            />
          )}
          <Button
            label={w.cancel}
            disabled={busy}
            onPress={() => {
              setWriting(null);
              setWords('');
            }}
            testID={t('cancel')}
          />
        </View>
      ) : kind === 'form' && !onOpen ? (
        <View style={{ gap: 6, maxWidth: 520 }} testID={t('form')}>
          {fields.map((f) => (
            <Field
              key={f.key}
              field={f}
              value={filled[f.key]}
              busy={busy}
              onChange={(v) => setValues((was) => ({ ...was, [f.key]: v }))}
              testID={t('field', f.key)}
            />
          ))}
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Button
              label={w.send}
              primary
              disabled={busy || fields.some((f) => f.required && !filled[f.key].trim())}
              onPress={() => void send({ kind: 'fields', values: filled, content: contentOf(a.ask.form, filled) })}
              testID={t('fields-send')}
            />
            {aside}
          </View>
        </View>
      ) : (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            justifyContent: right ? 'flex-end' : 'flex-start',
            maxWidth: right ? 420 : undefined,
          }}
        >
          {kind === 'approval' ? (
            <>
              <Button label={w.approve} primary disabled={busy} onPress={() => void send({ kind: 'approve' })} testID={t('approve')} />
              <Button label={`${w.decline}…`} disabled={busy} onPress={() => setWriting('decline')} testID={t('decline')} />
            </>
          ) : kind === 'form' ? (
            <Button label={w.fill(fields.length)} primary disabled={busy} onPress={() => onOpen?.()} testID={t('fill')} />
          ) : options.length ? (
            options.map((o, i) => (
              <Button
                key={o.id}
                label={o.label}
                primary={i === 0}
                disabled={busy}
                onPress={() => void send({ kind: 'option', id: o.id, label: o.label })}
                testID={t('option', o.id)}
              />
            ))
          ) : (
            <Button label={`${w.send}…`} primary disabled={busy} onPress={() => setWriting('words')} testID={t('answer')} />
          )}
          {onOpen ? <Button label={w.reply} disabled={busy} onPress={onOpen} testID={t('reply')} /> : null}
          {aside}
        </View>
      )}
      {a.notice ? (
        <Text style={{ ...sans('400'), fontSize: 12, color: c.amber }} testID={t('notice')}>
          {a.notice}
        </Text>
      ) : null}
      {why ? (
        <Text accessibilityRole="alert" style={{ ...sans('400'), fontSize: 12, color: c.red }} testID={t('error')}>
          {why}
        </Text>
      ) : null}
    </View>
  );
}

/** The longest a timer waits (a larger number fires at once). */
const LONGEST_WAIT_MS = 2 ** 31 - 1;

/** Whether the time to answer is over, also when it ends while the question is on screen: the hub refuses a later answer. */
function useOver(ask: AskView): boolean {
  const { expiresAt } = ask;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const left = expiresAt === undefined ? NaN : Date.parse(expiresAt) - Date.now();
    if (!(left > 0)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(left, LONGEST_WAIT_MS));
    return () => clearTimeout(timer);
  }, [expiresAt, now]);
  return !askTakesAnswer({ open: true, expiresAt }, Math.max(now, 0));
}

function useInput() {
  const { c } = useLook();
  const body = useDistriTheme().fonts.body;
  // The browser's own ring round a field; a phone has none.
  const bare: object = { outlineStyle: 'none' };
  return [
    {
      height: 26,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 7,
      paddingHorizontal: 8,
      paddingVertical: 0,
      color: c.text,
      fontSize: 12.5,
      backgroundColor: c.bg,
      ...(body ? { fontFamily: body } : null),
    },
    bare,
  ];
}

function Field({
  field: f,
  value,
  busy,
  onChange,
  testID,
}: {
  field: AskField;
  value: string;
  busy: boolean;
  onChange(v: string): void;
  testID: string;
}) {
  const { c } = useLook();
  const input = useInput();
  return (
    <View style={{ flexDirection: 'row', alignItems: f.kind === 'long' ? 'flex-start' : 'center', gap: 10 }}>
      <Words style={{ width: 120, flexShrink: 0, fontSize: 12.5, color: c.muted }}>
        {f.label}
        {f.required ? <Text style={{ color: c.amber }}> *</Text> : null}
      </Words>
      {f.fixed ? (
        <Words style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: c.body }} testID={testID}>
          {value}
        </Words>
      ) : f.kind === 'choice' && f.choices?.length ? (
        <View
          style={{
            flexShrink: 1,
            minWidth: 0,
            flexDirection: 'row',
            flexWrap: 'wrap',
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 8,
            overflow: 'hidden',
          }}
          accessibilityRole="radiogroup"
          accessibilityLabel={f.label}
          testID={testID}
        >
          {f.choices.map((x) => (
            <Pressable
              key={x}
              onPress={() => onChange(x)}
              disabled={busy}
              accessibilityRole="radio"
              aria-checked={x === value}
              testID={`${testID}-${x}`}
              style={{
                height: 26,
                paddingHorizontal: 11,
                justifyContent: 'center',
                backgroundColor: x === value ? c.press : 'transparent',
              }}
            >
              <Words style={{ fontSize: 12.5, color: x === value ? c.text : c.muted }}>{x}</Words>
            </Pressable>
          ))}
        </View>
      ) : (
        <TextInput
          value={value}
          onChangeText={onChange}
          editable={!busy}
          multiline={f.kind === 'long'}
          accessibilityLabel={f.label}
          testID={testID}
          style={[input, { flex: 1, minWidth: 0 }, f.kind === 'long' && { height: undefined, minHeight: 62, paddingVertical: 5 }]}
        />
      )}
    </View>
  );
}
