import React, { useRef, useEffect, useCallback, useState, useMemo } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extensions';
import { Send, Square, X, Mic, Globe, Plus, Braces, Headphones, Zap } from 'lucide-react';

import { DistriPart, TurnCapabilities } from '@distri/core';
import { VoiceInput } from './VoiceInput';
import { cn } from '../lib/utils';
import { SlashCommandExtension } from '../extensions/SlashCommandExtension';
import { CommandPalette } from './CommandPalette';
import { ChatCommand, ChatCommandEvent } from '@/types';

export interface AttachedImage {
  id: string;
  file: File;
  preview: string;
  name: string;
}

export interface ChatInputProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (content: string | DistriPart[]) => void;
  /** Interrupt the active turn and immediately send the drafted message (`⌘↵` / `⚡`). */
  onSendNow?: (content: string | DistriPart[]) => void;
  onStop?: () => void;
  /** Clean mid-turn interrupt handler (defaults to `onStop` when omitted). */
  onInterrupt?: () => void;
  browserEnabled?: boolean;
  browserHasSession?: boolean;
  onToggleBrowser?: (enabled: boolean) => void;
  placeholder?: string;
  disabled?: boolean;
  isStreaming?: boolean;
  /** True while the active turn is interrupting. */
  isInterrupting?: boolean;
  /** Explicit interrupt / send-now capabilities. */
  capabilities?: TurnCapabilities;
  className?: string;
  attachedImages?: AttachedImage[];
  onRemoveImage?: (id: string) => void;
  onAddImages?: (files: FileList | File[]) => void;
  voiceEnabled?: boolean;
  onVoiceRecord?: (audioBlob: Blob) => void;
  useSpeechRecognition?: boolean;
  onSpeechTranscript?: (text: string) => void;
  handsfree?: boolean;
  onToggleHandsfree?: () => void;
  verbose?: boolean;
  onToggleVerbose?: () => void;
  developerModeControl?: React.ReactNode;
  developerModeStatus?: React.ReactNode;
  /** Hide the attach-image button. */
  hideAttach?: boolean;
  variant?: 'default' | 'hero';
  theme?: 'light' | 'dark' | 'auto';
  allowCommands?: boolean;
  commands?: ChatCommand[];
  onCommand?: (event: ChatCommandEvent) => void;
}

export const ChatInput: React.FC<ChatInputProps> = ({
  value,
  onChange,
  onSend,
  onSendNow,
  onStop,
  onInterrupt,
  placeholder = 'Type your message…',
  disabled = false,
  isStreaming = false,
  isInterrupting = false,
  capabilities,
  browserEnabled = false,
  browserHasSession = false,
  onToggleBrowser,
  className = '',
  attachedImages,
  onRemoveImage,
  onAddImages,
  voiceEnabled = false,
  onVoiceRecord,
  useSpeechRecognition = false,
  onSpeechTranscript,
  handsfree = false,
  onToggleHandsfree,
  verbose = false,
  onToggleVerbose,
  developerModeControl,
  developerModeStatus,
  hideAttach = false,
  variant = 'default',
  theme = 'auto',
  allowCommands = false,
  commands,
  onCommand,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [commandFilter, setCommandFilter] = useState('');
  const [recordingTime, setRecordingTime] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const imageAttachments = useMemo(() => attachedImages ?? [], [attachedImages]);
  const onChangeRef = useRef(onChange);
  const handleSendRef = useRef<() => void>(() => {});
  const handleSendNowRef = useRef<() => void>(() => {});

  const isDarkMode = theme === 'dark';

  // TipTap draws the placeholder as a decoration that is only recomputed on an
  // editor transaction. Read it from a ref, and redraw when it changes below —
  // otherwise "Message will be queued…" sticks after a run ends.
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: false,
        bulletList: false,
        orderedList: false,
        blockquote: false,
        codeBlock: false,
        horizontalRule: false,
      }),
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
        emptyEditorClass: 'is-editor-empty',
      }),
      SlashCommandExtension.configure({}),
    ],
    content: value,
    editable: !disabled,
    onUpdate: ({ editor }) => {
      const text = editor.getText();
      onChangeRef.current(text);
      if (text.startsWith('/') && allowCommands) {
        setCommandFilter(text);
        setPaletteOpen(true);
      } else if (paletteOpen) {
        setPaletteOpen(false);
        setCommandFilter('');
      }
    },
    editorProps: {
      attributes: {
        class: 'distri-editor-content outline-none h-full',
      },
      handleKeyDown: (_view, event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          handleSendNowRef.current();
          return true;
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          handleSendRef.current();
          return true;
        }
        return false;
      },
    },
  });

  // Sync editable state when disabled prop changes
  useEffect(() => {
    if (editor && !editor.isDestroyed) {
      editor.view.dispatch(editor.state.tr.setMeta('distri:placeholder', placeholder));
    }
  }, [editor, placeholder]);

  useEffect(() => {
    if (editor) {
      editor.setEditable(!disabled);
    }
  }, [editor, disabled]);

  // Sync value changes from parent
  useEffect(() => {
    if (editor && editor.getText() !== value) {
      editor.commands.setContent(value || '');
    }
  }, [value, editor]);

  // Update refs
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const convertFileToBase64 = useCallback((file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          const base64Data = reader.result.split(',')[1];
          resolve(base64Data);
        } else {
          reject(new Error('Failed to read file as base64'));
        }
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }, []);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0 && onAddImages) {
      onAddImages(files);
    }
    e.target.value = '';
  }, [onAddImages]);

  const startRecording = useCallback(async () => {
    try {
      setRecordedBlob(null);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
      const chunks: BlobPart[] = [];

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          chunks.push(e.data);
        }
      };

      mediaRecorder.onstop = () => {
        const audioBlob = new Blob(chunks, { type: 'audio/webm' });
        stream.getTracks().forEach(track => track.stop());

        if (handsfree && onVoiceRecord) {
          // In handsfree mode, send immediately
          onVoiceRecord(audioBlob);
        } else {
          // Normal mode: hold the blob for user review
          setRecordedBlob(audioBlob);
        }
      };

      mediaRecorderRef.current = mediaRecorder;
      mediaRecorder.start();
      setIsRecording(true);
      setRecordingTime(0);

      const timer = setInterval(() => {
        setRecordingTime(prev => prev + 1);
      }, 1000);

      (mediaRecorder as any)._timer = timer;
    } catch (error) {
      console.error('Error starting recording:', error);
    }
  }, [onVoiceRecord, handsfree]);

  const stopRecording = useCallback(() => {
    if (mediaRecorderRef.current && isRecording) {
      if ((mediaRecorderRef.current as any)._timer) {
        clearInterval((mediaRecorderRef.current as any)._timer);
      }
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
      setIsRecording(false);
    }
  }, [isRecording]);

  const discardRecording = useCallback(() => {
    setRecordedBlob(null);
    setRecordingTime(0);
  }, []);

  const sendRecording = useCallback(() => {
    if (recordedBlob && onVoiceRecord) {
      setIsTranscribing(true);
      onVoiceRecord(recordedBlob);
      setRecordedBlob(null);
      setRecordingTime(0);
      // isTranscribing will be reset when the parent finishes transcription
      // and either fills input or sends — we use a timeout as fallback
      setTimeout(() => setIsTranscribing(false), 15000);
    }
  }, [recordedBlob, onVoiceRecord]);

  // Reset transcribing state when input changes (parent filled it after transcription)
  useEffect(() => {
    if (isTranscribing && value) {
      setIsTranscribing(false);
    }
  }, [value, isTranscribing]);


  const handleBrowserToggle = useCallback(() => {
    if (onToggleBrowser) {
      onToggleBrowser(!browserEnabled);
    }
  }, [onToggleBrowser, browserEnabled]);

  const handleSpeechTranscript = useCallback((transcript: string) => {
    onChangeRef.current(transcript);
    onSpeechTranscript?.(transcript);
  }, [onSpeechTranscript]);

  const buildPayload = useCallback(async (): Promise<string | DistriPart[] | null> => {
    if (!value.trim() && imageAttachments.length === 0) return null;
    if (imageAttachments.length > 0) {
      const parts: DistriPart[] = [];
      if (value.trim()) {
        parts.push({ part_type: 'text', data: value.trim() });
      }
      for (const image of imageAttachments) {
        const base64Data = await convertFileToBase64(image.file);
        parts.push({
          part_type: 'image',
          data: {
            type: 'bytes',
            mime_type: image.file.type,
            bytes: base64Data,
            name: image.name,
          },
        });
      }
      return parts;
    }
    return value;
  }, [value, imageAttachments, convertFileToBase64]);

  const handleSend = useCallback(async () => {
    if ((!value.trim() && imageAttachments.length === 0) || disabled) {
      return;
    }
    try {
      const payload = await buildPayload();
      if (!payload) return;
      onSend(payload);
      onChange('');
      editor?.commands.clearContent();
    } catch (error) {
      console.error('Error processing images:', error);
    }
  }, [value, imageAttachments, disabled, buildPayload, onSend, onChange, editor]);

  const handleSendNow = useCallback(async () => {
    if ((!value.trim() && imageAttachments.length === 0) || disabled || isInterrupting) {
      return;
    }
    try {
      const payload = await buildPayload();
      if (!payload) return;
      if (isStreaming && onSendNow && capabilities?.sendNow !== false) {
        onSendNow(payload);
      } else {
        onSend(payload);
      }
      onChange('');
      editor?.commands.clearContent();
    } catch (error) {
      console.error('Error processing images:', error);
    }
  }, [value, imageAttachments, disabled, isInterrupting, isStreaming, capabilities?.sendNow, buildPayload, onSendNow, onSend, onChange, editor]);

  const handleStop = () => {
    if (!isStreaming || isInterrupting) return;
    if (onInterrupt) {
      onInterrupt();
    } else if (onStop) {
      onStop();
    }
  };

  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  useEffect(() => {
    handleSendNowRef.current = handleSendNow;
  }, [handleSendNow]);

  const hasContent = value.trim().length > 0 || imageAttachments.length > 0;
  const isDisabled = disabled;

  const isHero = variant === 'hero';
  const editorHeight = isHero ? 'min-h-[180px]' : 'min-h-[100px]';

  const toolbarButton = cn(
    'flex h-10 w-10 items-center justify-center rounded-full transition-colors',
    isDarkMode
      ? 'bg-white/10 text-white/70 hover:bg-white/20 hover:text-white'
      : 'bg-black/5 text-black/60 hover:bg-black/10 hover:text-black'
  );
  const toolbarButtonActive = isDarkMode
    ? 'bg-[var(--distri-accent,#3b82f6)]/30 text-[var(--distri-accent,#3b82f6)]'
    : 'bg-[var(--distri-accent,#3b82f6)]/20 text-[var(--distri-accent,#3b82f6)]';

  return (
    <div className={cn('relative w-full', className)}>
      <div className="flex flex-col w-full">
        {/* Image previews */}
        {imageAttachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2 mx-1">
            {imageAttachments.map((image) => (
              <div key={image.id} className="relative group">
                <img
                  src={image.preview}
                  alt={image.name}
                  className={cn(
                    'w-16 h-16 object-cover rounded-lg border',
                    isDarkMode ? 'border-white/20' : 'border-black/10'
                  )}
                />
                <button
                  type="button"
                  onClick={() => onRemoveImage?.(image.id)}
                  className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 hover:bg-red-600 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Main input container with gradient border */}
        <div
          className={cn(
            'distri-chat-input-wrapper rounded-2xl',
            isDarkMode
              ? 'p-[1px] bg-gradient-to-r from-[var(--distri-accent,#3b82f6)]/60 via-[var(--distri-accent,#3b82f6)]/30 to-[var(--distri-accent,#3b82f6)]/60'
              : 'border border-gray-200 shadow-sm'
          )}
        >
          <div
            className={cn(
              'distri-chat-input rounded-2xl flex flex-col',
              isDarkMode ? 'bg-[#0d0d0d]' : 'bg-white'
            )}
          >
            {/* Editor area */}
            <div className={cn('px-4 pt-4 pb-2 flex flex-col', editorHeight)}>
              <div className="relative flex-1">
                {paletteOpen && allowCommands && commands && commands.length > 0 && (
                  <CommandPalette
                    commands={commands}
                    filter={commandFilter}
                    onSelect={(event) => {
                      onCommand?.(event);
                      editor?.commands.setContent('');
                      onChangeRef.current('');
                      setPaletteOpen(false);
                      setCommandFilter('');
                    }}
                    onClose={() => { setPaletteOpen(false); setCommandFilter(''); }}
                  />
                )}
                <EditorContent
                  editor={editor}
                  className={cn(
                    'distri-editor w-full flex-1 flex flex-col [&>div]:flex-1',
                    isDarkMode ? 'text-white/90' : 'text-gray-900',
                    '[&_.is-editor-empty:first-child::before]:content-[attr(data-placeholder)]',
                    '[&_.is-editor-empty:first-child::before]:float-left',
                    '[&_.is-editor-empty:first-child::before]:h-0',
                    '[&_.is-editor-empty:first-child::before]:pointer-events-none',
                    isDarkMode
                      ? '[&_.is-editor-empty:first-child::before]:text-white/40'
                      : '[&_.is-editor-empty:first-child::before]:text-gray-400',
                    '[&_.ProseMirror]:outline-none',
                    '[&_.ProseMirror]:h-full',
                    isHero ? 'text-base' : 'text-sm'
                  )}
                />
              </div>
              {developerModeStatus ? (
                <div className="mt-2">
                  {developerModeStatus}
                </div>
              ) : null}
            </div>

            {/* Recording bar — shown when recording or when a recorded clip is ready */}
            {(isRecording || recordedBlob || isTranscribing) && (
              <div className={cn(
                'flex items-center gap-2 px-3 py-2 mx-3 mb-2 rounded-lg',
                isDarkMode ? 'bg-white/5' : 'bg-black/5'
              )}>
                {isRecording && (
                  <>
                    <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                    <span className="text-xs font-mono text-muted-foreground flex-1">
                      Recording… {Math.floor(recordingTime / 60)}:{String(recordingTime % 60).padStart(2, '0')}
                    </span>
                    <button
                      type="button"
                      onClick={stopRecording}
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-red-500 text-white hover:bg-red-600 transition"
                      title="Stop recording"
                    >
                      <Square className="h-3 w-3 fill-current" />
                    </button>
                  </>
                )}
                {!isRecording && recordedBlob && !isTranscribing && (
                  <>
                    <Mic className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="text-xs text-muted-foreground flex-1">
                      Voice clip ({recordingTime}s) — review and send
                    </span>
                    <button
                      type="button"
                      onClick={discardRecording}
                      className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition"
                      title="Discard recording"
                    >
                      <X className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={sendRecording}
                      className="flex h-7 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition"
                      title="Transcribe and send"
                    >
                      <Send className="h-3 w-3" />
                      Send
                    </button>
                  </>
                )}
                {isTranscribing && (
                  <>
                    <span className="w-4 h-4 border-2 border-primary/30 border-t-primary rounded-full animate-spin shrink-0" />
                    <span className="text-xs text-muted-foreground flex-1">Transcribing…</span>
                  </>
                )}
              </div>
            )}

            {/* Toolbar */}
            <div className={cn(
              'flex items-center justify-between px-3 pb-3',
              isDarkMode ? 'border-white/5' : 'border-black/5'
            )}>
              <div className="flex items-center gap-1">
                {/* Add/Plus button */}
                {!hideAttach && <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={toolbarButton}
                  disabled={disabled}
                  title="Attach image"
                >
                  <Plus className="h-5 w-5" />
                </button>}

                {onToggleBrowser && (
                  <button
                    type="button"
                    onClick={handleBrowserToggle}
                    className={cn(toolbarButton, browserEnabled && browserHasSession && toolbarButtonActive)}
                    disabled={disabled}
                    title={browserEnabled ? (browserHasSession ? 'Browser session active' : 'Browser enabled') : 'Enable browser'}
                  >
                    <Globe className="h-4 w-4" />
                  </button>
                )}

                {voiceEnabled && !useSpeechRecognition && !isRecording && !recordedBlob && !isTranscribing && (
                  <button
                    type="button"
                    onClick={startRecording}
                    className={toolbarButton}
                    title="Record voice message"
                    disabled={isStreaming || disabled}
                  >
                    <Mic className="h-4 w-4" />
                  </button>
                )}

                {voiceEnabled && onToggleHandsfree && (
                  <button
                    type="button"
                    onClick={onToggleHandsfree}
                    className={cn(toolbarButton, handsfree && toolbarButtonActive)}
                    title={handsfree ? 'Handsfree mode on (auto-send & auto-play)' : 'Enable handsfree mode'}
                    disabled={disabled}
                  >
                    <Headphones className="h-4 w-4" />
                  </button>
                )}

                {useSpeechRecognition && (
                  <VoiceInput
                    onTranscript={handleSpeechTranscript}
                    disabled={isDisabled || isStreaming}
                    onError={(error) => console.error('Voice input error:', error)}
                    useBrowserSpeechRecognition={true}
                    language="en-US"
                    interimResults={true}
                  />
                )}

                {developerModeControl ?? (onToggleVerbose && (
                  <button
                    type="button"
                    onClick={onToggleVerbose}
                    className={cn(toolbarButton, verbose && toolbarButtonActive)}
                    disabled={disabled}
                    title={verbose ? 'Hide tool details' : 'Show tool details'}
                  >
                    <Braces className="h-4 w-4" />
                  </button>
                ))}
              </div>

              {/* Send / Queue / Send Now / Interrupt controls */}
              <div className="flex items-center gap-1.5">
                {isStreaming && hasContent && onSendNow && capabilities?.sendNow !== false && (
                  <button
                    type="button"
                    onClick={() => void handleSendNow()}
                    disabled={isDisabled || isInterrupting}
                    className={cn(
                      'flex h-10 items-center gap-1 rounded-full px-3 text-xs font-medium transition-colors',
                      isDarkMode
                        ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                        : 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/25',
                      (isDisabled || isInterrupting) && 'opacity-50 cursor-not-allowed',
                    )}
                    title="Send immediately (⌘↵)"
                    data-testid="distri-send-now-button"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    Send now
                  </button>
                )}

                {isStreaming && hasContent && (
                  <button
                    type="button"
                    onClick={() => void handleSend()}
                    disabled={isDisabled}
                    className={cn(
                      'flex h-10 w-10 items-center justify-center rounded-full transition-colors',
                      isDarkMode
                        ? 'bg-white/15 text-white hover:bg-white/25'
                        : 'bg-black/10 text-black hover:bg-black/15',
                    )}
                    title="Queue message (Enter)"
                    data-testid="distri-queue-send-button"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                )}

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    disabled={isInterrupting || capabilities?.interrupt === false}
                    className={cn(
                      'flex h-10 w-10 items-center justify-center rounded-full transition-colors',
                      isInterrupting || capabilities?.interrupt === false
                        ? 'bg-amber-500/40 text-white/70 cursor-not-allowed'
                        : 'bg-amber-500 text-white hover:bg-amber-400',
                    )}
                    title={isInterrupting ? 'Interrupting…' : 'Interrupt'}
                    data-testid="distri-stop-button"
                  >
                    <Square className="h-4 w-4" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleSend()}
                    disabled={!hasContent || isDisabled}
                    className={cn(
                      'flex h-10 w-10 items-center justify-center rounded-full transition-colors',
                      hasContent
                        ? isDarkMode
                          ? 'bg-white text-black hover:bg-white/90'
                          : 'bg-[var(--distri-accent,#3b82f6)] text-white hover:bg-[var(--distri-accent,#3b82f6)]/90'
                        : isDarkMode
                          ? 'bg-white/10 text-white/30'
                          : 'bg-black/5 text-black/30'
                    )}
                    title="Send"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={handleFileSelect}
        />
      </div>
    </div>
  );
};
