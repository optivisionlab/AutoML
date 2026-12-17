"use client";

import { KeyboardEvent, forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { useTranslations } from "next-intl";
import {
  AlertCircle,
  ArrowUp,
  Database,
  FileSpreadsheet,
  Loader2,
  Paperclip,
  Square,
  UploadCloud,
  X,
} from "lucide-react";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/shared/components/ui/attachment";
import { Button } from "@/shared/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/shared/components/ui/input-group";
import { Marker, MarkerContent, MarkerIcon } from "@/shared/components/ui/marker";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { ACCEPT_ATTR, MAX_UPLOAD_MB, defaultDatasetName, formatSize, validateFile, type FileProblem } from "../lib/agentApi";
import { input } from "../lib/ui";
import { PROBLEM_TYPES, type ActiveDataset, type AgentError, type PendingUpload, type ProblemType } from "../hooks/useAgentSession";
import DatasetPicker from "./DatasetPicker";

export type ComposerError = { kind: "file"; problem: FileProblem } | { kind: "upload"; error: AgentError };

export function pickFile(file: File | undefined): { pending: PendingUpload | null; error: ComposerError | null } {
  if (!file) return { pending: null, error: null };
  const problem = validateFile(file);
  if (problem) return { pending: null, error: { kind: "file", problem } };
  return { pending: { file, name: defaultDatasetName(file.name), dataType: "classification" }, error: null };
}

export interface PromptComposerHandle {
  focus: () => void;
}

interface Props {
  variant: "hero" | "docked";
  busy: boolean;
  sending: boolean;
  /** Câu ngắn "agent đang làm gì" khi đang chạy. */
  activityText?: string | null;
  uploadProgress: number | null;
  pending: PendingUpload | null;
  onPendingChange: (pending: PendingUpload | null) => void;
  onSend: (text: string) => void;
  /** Nút Dừng lượt đang chạy (POST /agent/cancel) - chỉ hiện khi đang gửi. */
  onStop?: () => void;
  stopping?: boolean;
  /**
   * Nội dung đang gõ - giữ ở Workspace chứ không trong composer: màn chào (hero) và
   * khung chat (docked) là hai composer ở hai cây khác nhau, đổi màn là mất bản nháp.
   */
  text: string;
  onTextChange: (text: string) => void;
  onUpload: (pending: PendingUpload) => Promise<AgentError | null>;
  error: ComposerError | null;
  onError: (error: ComposerError | null) => void;
  activeDataset: ActiveDataset | null;
  activeDatasetName?: string;
  onClearDataset: () => void;
  onPickDataset: (dataset: { id: string; name: string }) => void;
}

const PromptComposer = forwardRef<PromptComposerHandle, Props>(function PromptComposer(
  {
    variant,
    busy,
    sending,
    activityText,
    uploadProgress,
    pending,
    onPendingChange,
    onSend,
    onStop,
    stopping = false,
    text,
    onTextChange: setText,
    onUpload,
    error,
    onError,
    activeDataset,
    activeDatasetName,
    onClearDataset,
    onPickDataset,
  },
  ref,
) {
  const t = useTranslations("Agent.composer");
  const tFile = useTranslations("Agent.file");
  const tErrors = useTranslations("Agent.errors");
  const tTypes = useTranslations("Agent.problemTypes");
  const tDataset = useTranslations("Agent.dataset");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploading = uploadProgress !== null;
  const hero = variant === "hero";
  const canSend = !busy && text.trim().length > 0;

  useImperativeHandle(ref, () => ({ focus: () => textareaRef.current?.focus() }), []);

  // Ô nhập tự giãn theo nội dung, có trần để không đẩy hội thoại ra khỏi màn hình.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, hero ? 240 : 180)}px`;
  }, [text, hero]);

  const submit = () => {
    if (!canSend) return;
    onSend(text);
    setText("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter gửi, Shift+Enter xuống dòng. Bỏ qua khi đang gõ tiếng Việt (IME).
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const startUpload = async () => {
    if (!pending) return;
    onError(null);
    const failure = await onUpload(pending);
    if (failure) onError({ kind: "upload", error: failure });
    else onPendingChange(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const errorText = !error
    ? null
    : error.kind === "file"
      ? tFile(error.problem.code, error.problem.values)
      : error.error.code === "server"
        ? error.error.detail
          ? tErrors("server", { detail: error.error.detail })
          : tErrors("serverNoDetail")
        : tErrors(error.error.code);

  const attachmentState = uploading
    ? uploadProgress! < 100
      ? "uploading"
      : "processing"
    : "idle";

  return (
    <div className="w-full">
      {errorText && (
        <div
          role="alert"
          className="mb-2 flex items-start gap-2 rounded-xl border border-agent-error/25 bg-agent-error-soft px-3 py-2 text-xs text-agent-error"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="flex-1 break-words">{errorText}</span>
          <button
            type="button"
            onClick={() => onError(null)}
            aria-label={t("dismiss")}
            className="agent-focus shrink-0 rounded opacity-70 transition-opacity hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {sending && activityText && !hero && (
        <div className="mb-2 px-1">
          <Marker role="status">
            <MarkerIcon>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
            </MarkerIcon>
            <MarkerContent className="truncate font-medium shimmer">{activityText}</MarkerContent>
            <span className="hidden shrink-0 text-[11px] text-muted-foreground/75 sm:inline">
              · {t("busyHint")}
            </span>
          </Marker>
        </div>
      )}

      <InputGroup
        className={cn(
          hero &&
            "shadow-[0_12px_40px_-18px_rgba(15,23,42,0.14)] dark:shadow-[0_12px_40px_-18px_rgba(0,0,0,0.5)]",
        )}
      >
        {pending && (
          <InputGroupAddon align="block-start" className="flex-col items-stretch gap-2.5">
            <div className="w-full rounded-2xl border border-agent-primary/25 bg-agent-primary-soft/45 p-2.5">
              <Attachment
                size="sm"
                state={attachmentState}
                className="w-full border-border/60 bg-background/90"
              >
                <AttachmentMedia className="bg-agent-primary-soft text-agent-primary-strong">
                  <FileSpreadsheet aria-hidden />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle title={pending.file.name}>{pending.file.name}</AttachmentTitle>
                  <AttachmentDescription>{formatSize(pending.file.size)}</AttachmentDescription>
                </AttachmentContent>
                {!uploading && (
                  <AttachmentActions>
                    <AttachmentAction
                      onClick={() => onPendingChange(null)}
                      aria-label={t("removeFile")}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                    </AttachmentAction>
                  </AttachmentActions>
                )}
              </Attachment>

              {uploading ? (
                <div className="mt-2.5 px-0.5" aria-live="polite">
                  <div className="mb-1.5 flex items-center justify-between text-xs text-agent-primary-strong">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden />
                      <span className="shimmer-primary">
                        {uploadProgress! < 100 ? t("uploading") : t("processing")}
                      </span>
                    </span>
                    <span className="font-mono tabular-nums">{uploadProgress}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-background/90">
                    <div
                      className="h-full rounded-full bg-agent-primary transition-all duration-200"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              ) : (
                <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
                  <label className="sr-only" htmlFor={`agent-dataset-name-${variant}`}>
                    {t("datasetName")}
                  </label>
                  <input
                    id={`agent-dataset-name-${variant}`}
                    value={pending.name}
                    onChange={(event) => onPendingChange({ ...pending, name: event.target.value })}
                    placeholder={t("datasetName")}
                    maxLength={100}
                    className={cn(input, "h-8 flex-1 text-xs")}
                  />
                  <label className="sr-only" htmlFor={`agent-dataset-type-${variant}`}>
                    {t("problemType")}
                  </label>
                  <select
                    id={`agent-dataset-type-${variant}`}
                    value={pending.dataType}
                    onChange={(event) =>
                      onPendingChange({ ...pending, dataType: event.target.value as ProblemType })
                    }
                    className={cn(input, "h-8 text-xs")}
                  >
                    {PROBLEM_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {tTypes(type)}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    size="sm"
                    onClick={startUpload}
                    disabled={busy}
                    className="h-8 rounded-xl bg-agent-primary px-3 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90"
                  >
                    <UploadCloud className="h-3.5 w-3.5" aria-hidden />
                    {t("addToStore")}
                  </Button>
                </div>
              )}
            </div>
          </InputGroupAddon>
        )}

        <label htmlFor={`agent-prompt-${variant}`} className="sr-only">
          {t("label")}
        </label>
        <InputGroupTextarea
          id={`agent-prompt-${variant}`}
          ref={textareaRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          rows={hero ? 3 : 1}
          placeholder={hero ? t("placeholderHero") : t("placeholderDocked")}
          aria-describedby={`agent-shortcut-${variant}`}
          className={cn(
            "px-4 text-[14.5px] leading-relaxed text-foreground placeholder:text-muted-foreground/80",
            hero ? "min-h-[88px] pt-4 pb-2" : "min-h-[44px] pt-3 pb-1.5",
          )}
        />

        <InputGroupAddon align="block-end" className="flex-wrap gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPT_ATTR}
              className="hidden"
              onChange={(event) => {
                const picked = pickFile(event.target.files?.[0]);
                onError(picked.error);
                onPendingChange(picked.pending);
              }}
            />
            <Tooltip>
              <TooltipTrigger asChild>
                <InputGroupButton
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy}
                  aria-label={t("datasetHint", { mb: MAX_UPLOAD_MB })}
                  className="border-border/80 bg-background/80 text-muted-foreground hover:border-agent-primary/40 hover:bg-muted/60 hover:text-foreground"
                >
                  <Paperclip aria-hidden />
                  <span>{t("dataset")}</span>
                </InputGroupButton>
              </TooltipTrigger>
              <TooltipContent side="top">{t("datasetHint", { mb: MAX_UPLOAD_MB })}</TooltipContent>
            </Tooltip>

            {activeDataset ? (
              <span className="inline-flex h-8 min-w-0 max-w-[260px] items-center gap-1 rounded-full border border-agent-primary/25 bg-agent-primary-soft/80 pl-2.5 pr-1 text-xs font-medium text-agent-primary-strong">
                <Database className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <DatasetPicker
                  disabled={busy}
                  onPick={onPickDataset}
                  trigger={() => (
                    <button
                      type="button"
                      disabled={busy}
                      title={tDataset("change")}
                      className="agent-focus min-w-0 truncate rounded text-left"
                    >
                      {t("activeDataset", {
                        name: activeDatasetName ?? activeDataset.name ?? activeDataset.id.slice(0, 8),
                      })}
                    </button>
                  )}
                />
                <button
                  type="button"
                  onClick={onClearDataset}
                  aria-label={t("clearDataset")}
                  className="agent-focus shrink-0 rounded-full p-1 transition-colors hover:bg-background/80"
                >
                  <X className="h-3 w-3" aria-hidden />
                </button>
              </span>
            ) : (
              <DatasetPicker
                disabled={busy}
                onPick={onPickDataset}
                trigger={() => (
                  <InputGroupButton
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    className="border-border/80 bg-background/80 text-muted-foreground hover:border-agent-primary/40 hover:bg-muted/60 hover:text-foreground"
                  >
                    <Database aria-hidden />
                    <span>{tDataset("choose")}</span>
                  </InputGroupButton>
                )}
              />
            )}
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span
              id={`agent-shortcut-${variant}`}
              className="hidden text-[11px] text-muted-foreground/75 md:inline"
            >
              {t("shortcut")}
            </span>

            {sending && onStop && (
              <InputGroupButton
                variant="outline"
                size="sm"
                onClick={onStop}
                disabled={stopping}
                className="border-border/80 bg-background text-foreground hover:border-agent-error/40 hover:bg-agent-error-soft/60 hover:text-agent-error"
              >
                <Square className="h-2.5 w-2.5 fill-current" aria-hidden />
                <span>{stopping ? t("stopping") : t("stop")}</span>
              </InputGroupButton>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <InputGroupButton
                  size="icon-sm"
                  variant="default"
                  onClick={submit}
                  disabled={!canSend}
                  aria-label={sending ? t("sending") : t("send")}
                  className="bg-agent-primary text-agent-primary-fg hover:bg-agent-primary/90 disabled:opacity-30"
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
                  ) : (
                    <ArrowUp className="h-4 w-4" aria-hidden />
                  )}
                </InputGroupButton>
              </TooltipTrigger>
              <TooltipContent side="top">{sending ? t("sending") : t("send")}</TooltipContent>
            </Tooltip>
          </div>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
});

export default PromptComposer;
