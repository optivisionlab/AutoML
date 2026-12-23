"use client";

import { isValidElement, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, Terminal } from "lucide-react";
import { MarkdownImage } from "../lib/markdown";

function extractCodeMeta(children: ReactNode): { code: string; language: string | null } {
  if (isValidElement(children)) {
    const props = children.props as { className?: string; children?: ReactNode };
    const match = /language-([^\s]+)/.exec(props.className ?? "");
    const text =
      typeof props.children === "string"
        ? props.children
        : Array.isArray(props.children)
          ? props.children.join("")
          : "";
    return { code: text.replace(/\n$/, ""), language: match?.[1] ?? null };
  }
  return { code: typeof children === "string" ? children : "", language: null };
}

/** Khối code theo mẫu shadcn CodeBlock: thanh tiêu đề ngôn ngữ + nút sao chép. */
function MarkdownCodeBlock({ children }: { children: ReactNode }) {
  const t = useTranslations("Agent.thread");
  const [copied, setCopied] = useState(false);
  const { code, language } = extractCodeMeta(children);

  const onCopy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Trình duyệt chặn clipboard.
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-slate-800/80 bg-slate-950 text-slate-100 shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-white/[0.03] px-3 py-1.5 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5 font-mono uppercase tracking-wider">
          <Terminal className="h-3 w-3 opacity-70" aria-hidden />
          {language ?? "code"}
        </span>
        {code && (
          <button
            type="button"
            onClick={onCopy}
            className="agent-focus inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
            {copied ? t("copied") : t("copy")}
          </button>
        )}
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed text-slate-100 scrollbar-thin">
        {children}
      </pre>
    </div>
  );
}

/**
 * Markdown của câu trả lời agent. react-markdown không render HTML thô (không
 * bật rehype-raw) và tự lọc URL nguy hiểm (javascript:), nên nội dung từ LLM
 * không chèn được script. Ảnh không được tải (MarkdownImage).
 */
const components: Components = {
  p: ({ children }) => <p className="my-2 leading-[1.7] first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.65]">{children}</li>,
  h1: ({ children }) => <p className="mb-1.5 mt-4 text-base font-bold tracking-tight first:mt-0">{children}</p>,
  h2: ({ children }) => <p className="mb-1.5 mt-3.5 text-[15px] font-bold tracking-tight first:mt-0">{children}</p>,
  h3: ({ children }) => <p className="mb-1 mt-3 text-sm font-semibold first:mt-0">{children}</p>,
  h4: ({ children }) => <p className="mb-1 mt-2.5 text-sm font-semibold first:mt-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  // Màn hình trong ứng dụng mở bằng thẻ cạnh khung chat. Link nội bộ chỉ còn do LLM chép lại từ câu trả lời cũ: ẩn đi.
  a: ({ href, children }) =>
    href?.startsWith("/") ? null : (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="agent-focus rounded font-medium text-agent-primary-strong underline decoration-agent-primary/40 underline-offset-2 transition-colors hover:decoration-agent-primary"
      >
        {children}
      </a>
    ),
  // Không tải ảnh từ host bất kỳ: kênh rò rỉ dữ liệu không cần click.
  img: ({ alt }) => <MarkdownImage alt={alt} />,
  hr: () => <hr className="my-4 border-border/70" />,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-2 border-agent-primary/45 pl-3.5 text-muted-foreground">
      {children}
    </blockquote>
  ),
  pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
  // Khối ``` không ghi ngôn ngữ cũng không có className: nằm trong <pre> thì bỏ kiểu inline.
  code: ({ className, children }) =>
    className ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded-md border border-border/60 bg-muted/70 px-1.5 py-0.5 font-mono text-[12.5px] text-foreground [pre_&]:border-0 [pre_&]:bg-transparent [pre_&]:p-0 [pre_&]:text-[12.5px] [pre_&]:text-inherit">
        {children}
      </code>
    ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-border/80">
      <table className="w-full border-collapse text-left text-[13px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60 text-muted-foreground">{children}</thead>,
  th: ({ children }) => <th className="whitespace-nowrap px-3 py-2 text-xs font-semibold">{children}</th>,
  td: ({ children }) => <td className="border-t border-border/70 px-3 py-2">{children}</td>,
};

export default function AgentMarkdown({ text }: { text: string }) {
  return (
    <div className="break-words text-[14.5px] text-foreground">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
