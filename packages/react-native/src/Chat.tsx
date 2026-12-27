import { ComponentType, ReactNode, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { DistriChatMessage, DistriPart } from '@distri/core';
import { ChatInput, NativeImageAttachment } from './ChatInput';
import { UseChatOptions, useChat } from './useChat';
import { ChatMessageList } from './ChatMessageList';
import { LoadingStrip } from './renderers/LoadingStrip';
import { isAwaitingReply, resolveVisibleMessages } from './messageVisibility';
import { DistriNativeTheme, useDistriTheme } from './theme';
import type { HidePartFn, SummaryFn } from '@distri/state';
import type { NativeToolRendererMap, RenderingMode } from './types';

export interface ChatHeaderHelpers {
  /** Send a message as if the user typed it, e.g. from a suggestion chip. */
  sendMessage: (content: string | DistriPart[]) => void;
  /** True until the transcript has a visible message. */
  isEmpty: boolean;
}

export interface ChatProps extends UseChatOptions {
  renderMessage?: (message: DistriChatMessage) => ReactNode;
  rendering?: RenderingMode;
  toolRenderers?: NativeToolRendererMap;
  placeholder?: string;
  /** Rendered above the transcript: a welcome, suggestions, a date label. */
  renderHeader?: (helpers: ChatHeaderHelpers) => ReactNode;
  /** Cycling words next to the dots while waiting for a reply. */
  loadingWords?: string[];
  onPickImage?: () => Promise<NativeImageAttachment | null | undefined>;
  /** FlatList-compatible list, e.g. `BottomSheetFlatList`. */
  ListComponent?: ComponentType<any>;
  /** TextInput-compatible input, e.g. `BottomSheetTextInput`. */
  InputComponent?: ComponentType<any>;
  sendLabel?: ReactNode;
  errorMessage?: (error: Error) => string;
  /** Hide individual message parts; defaults to parts flagged `developer: true`. */
  hideParts?: HidePartFn;
  /** `'run'` folds consecutive tool calls into one "N steps · …" row. Default `'none'`. */
  groupToolCalls?: 'none' | 'run';
  /** Teacher-facing label per tool name (card title and folded row). */
  toolLabels?: Record<string, string>;
  toolSummaryOverrides?: Record<string, SummaryFn>;
}

export function Chat({
  renderMessage,
  rendering = 'minimal',
  toolRenderers,
  placeholder,
  renderHeader,
  loadingWords,
  onPickImage,
  ListComponent,
  InputComponent,
  sendLabel,
  errorMessage,
  hideParts,
  groupToolCalls,
  toolLabels,
  toolSummaryOverrides,
  ...chatOptions
}: ChatProps) {
  const theme = useDistriTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const chat = useChat(chatOptions);
  const running = chat.isLoading || chat.isStreaming || chat.isWorking;
  const awaiting = isAwaitingReply(chat.messages, running, hideParts);
  const isEmpty = resolveVisibleMessages(chat.messages, hideParts).length === 0;
  const send = (content: string | DistriPart[]) => { void chat.sendMessage(content); };
  const sendNow = (content: string | DistriPart[]) => { void chat.interruptAndSend(content); };
  const interrupt = () => { void chat.interrupt(); };

  return (
    <View style={styles.container}>
      <ChatMessageList
        messages={chat.messages}
        store={chat.store}
        rendering={rendering}
        renderMessage={renderMessage}
        toolRenderers={toolRenderers}
        hideParts={hideParts}
        groupToolCalls={groupToolCalls}
        toolLabels={toolLabels}
        toolSummaryOverrides={toolSummaryOverrides}
        ListComponent={ListComponent}
        ListHeaderComponent={renderHeader ? <View>{renderHeader({ sendMessage: send, isEmpty })}</View> : null}
        ListFooterComponent={
          <View>
            {awaiting && <LoadingStrip words={loadingWords} />}
            {chat.error && <Text accessibilityRole="alert" style={styles.error}>{errorMessage ? errorMessage(chat.error) : chat.error.message}</Text>}
          </View>
        }
      />
      {chat.queuedMessages.length > 0 && (
        <View style={styles.queueBar}>
          {chat.queuedMessages.map((item) => (
            <View key={item.id} style={styles.queueRow}>
              <Text numberOfLines={1} style={styles.queueText}>Queued: {item.displayText}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Send queued message now"
                onPress={() => { void chat.interruptAndSend(item.content, item.options); }}
                style={styles.queueAction}
              >
                <Text style={styles.queueActionText}>⚡ Send now</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Remove queued message"
                onPress={() => chat.removeQueuedMessage(item.id)}
                style={styles.queueRemove}
              >
                <Text style={styles.queueRemoveText}>×</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}
      <ChatInput
        onSend={send}
        onSendNow={sendNow}
        onStop={chat.isStreaming || chat.isWorking ? interrupt : undefined}
        onInterrupt={chat.isStreaming || chat.isWorking ? interrupt : undefined}
        isWorking={chat.isWorking || chat.isStreaming}
        isInterrupting={chat.isInterrupting}
        capabilities={chat.capabilities}
        disabled={!chatOptions.agent}
        placeholder={chat.isWorking ? 'Queue a message or tap ⚡ to send now…' : placeholder}
        onPickImage={onPickImage}
        InputComponent={InputComponent}
        sendLabel={sendLabel}
      />
    </View>
  );
}

function makeStyles(theme: DistriNativeTheme) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    error: { paddingVertical: 8, color: theme.colors.danger, fontSize: theme.fontSizes.small, fontFamily: theme.fonts.body },
    queueBar: { gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
    queueRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    queueText: { flex: 1, color: theme.colors.mutedText, fontSize: theme.fontSizes.small, fontFamily: theme.fonts.body },
    queueAction: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: '#d9770620' },
    queueActionText: { color: '#b45309', fontSize: 12, fontWeight: '600', fontFamily: theme.fonts.body },
    queueRemove: { paddingHorizontal: 6, paddingVertical: 2 },
    queueRemoveText: { color: theme.colors.mutedText, fontSize: 16, fontWeight: '600' },
  });
}
