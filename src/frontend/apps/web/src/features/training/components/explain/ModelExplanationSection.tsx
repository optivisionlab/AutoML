"use client";

import React, { useEffect, useMemo, useState } from "react";
import { AlertCircle, ArrowRight, FlaskConical, Lightbulb, Loader2, Sparkles } from "lucide-react";
import type {
  ExplainFeature,
  ExplainOutput,
  ExplainParams,
  ExplainPredictResponseData,
  ExplanationItem,
  PipelineBaseNode,
} from "@automl/domain";
import { Badge } from "@/shared/components/ui/badge";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { useExplainPredictionsMutation } from "@/core/api/inferenceApi";
import { useGetDatasetDataPreviewQuery } from "@/core/api/datasetApi";
import { getApiErrorMessage } from "@/core/api/baseApi";
import { readDatasetPreview } from "@/features/agent/lib/datasetPreview";
import { CounterfactualPanel } from "./CounterfactualPanel";
import { ErrorAnalysis } from "./ErrorAnalysis";
import { FeatureEffects } from "./FeatureEffects";
import { formatNumber, formatPercent } from "./format";
import { Intro, ResultHint } from "./Intro";
import {
  XAI_MOCK_ENABLED,
  mockExplainNode,
  mockExplainRecord,
  mockExplainResponse,
} from "@/features/training/constants/explainFixtures";

/**
 * "Giải thích mô hình" section of the job detail page (anchor #giai-thich, linked from the agent chat).
 * - Global: feature importance from the pipeline's `explain` node, with a plain-language summary.
 * - Local: contributions of each column to one prediction (POST /inference/models/{id}/explain),
 *   prefilled with a real row of the job's dataset.
 * - What-if: the same API on the row and a copy with one column changed.
 * - Feature effects (direction of each important column) and error analysis ("Mô hình hay sai ở đâu"), stored in the
 *   `explain` node; counterfactuals ("Cần đổi gì", POST /inference/models/{id}/counterfactual) on the explained row.
 *
 * MOCK: when the job has no `explain` node and XAI_MOCK_ENABLED is on, sample data is shown with a "Dữ liệu mẫu" badge.
 * TODO(frontend): polish layout / charts; turn the mock off (NEXT_PUBLIC_XAI_MOCK=false) when the backend is deployed.
 */

type ExplainNode = PipelineBaseNode<ExplainParams, ExplainOutput>;
type Row = Record<string, unknown>;

interface ModelExplanationSectionProps {
  jobId: string | null;
  datasetId?: string | null;
  explainNode?: ExplainNode;
  featureNames: string[];
  /** Target column (config.target), used in the explanatory sentences */
  targetName?: string | null;
  /** false: never show sample data, whatever NEXT_PUBLIC_XAI_MOCK says */
  allowMock?: boolean;
}

const DEFAULT_VISIBLE_FEATURES = 10;
const NEGLIGIBLE_SHARE = 0.02;
// Rows of the dataset preview: the first ones are offered as real rows, all of them give the choices of each column
const PREVIEW_ROWS = 50;
const SAMPLE_ROWS = 5;
const MAX_CHOICES = 30;
const MOCK_COLUMNS = Object.keys(mockExplainRecord);

const nodeErrorMessage = (error: unknown): string | null => {
  if (!error) return null;
  if (typeof error === "string") return error;
  if (typeof error === "object" && "message" in error) return String((error as { message?: unknown }).message ?? "");
  return null;
};

const dataSourceLabel = (data?: string | null) =>
  data === "holdout" ? "tập holdout" : data === "train_sample" ? "mẫu của tập train" : data || "—";

type FieldKind = "number" | "text";
interface FieldSpec {
  name: string;
  kind: FieldKind;
  /** Values seen in the dataset preview (text columns), shown as a select */
  choices: string[];
}

/** Column kinds and choices from the preview rows: a column is numeric when its seen values are numbers. */
function fieldSpecs(columns: string[], rows: Row[]): FieldSpec[] {
  return columns.map((name) => {
    const seen = rows.map((row) => row[name]).filter((v) => v !== null && v !== undefined && v !== "");
    const kind: FieldKind = seen.length > 0 && seen.every((v) => typeof v === "number") ? "number" : "text";
    const choices = kind === "text" ? Array.from(new Set(seen.map(String))).sort().slice(0, MAX_CHOICES) : [];
    return { name, kind, choices };
  });
}

const toForm = (row: Row, columns: string[]) =>
  Object.fromEntries(columns.map((name) => [name, row[name] === null || row[name] === undefined ? "" : String(row[name])]));

/** Form values -> one row for the API; null with the list of empty fields when something is missing. */
function formToRow(values: Record<string, string>, specs: FieldSpec[]): { row?: Row; blanks: string[] } {
  const blanks = specs.filter((spec) => (values[spec.name] ?? "").trim() === "").map((spec) => spec.name);
  if (blanks.length > 0) return { blanks };
  const invalid = specs.filter((spec) => spec.kind === "number" && Number.isNaN(Number(values[spec.name])));
  if (invalid.length > 0) return { blanks: invalid.map((spec) => spec.name) };
  return {
    blanks: [],
    row: Object.fromEntries(
      specs.map((spec) => [spec.name, spec.kind === "number" ? Number(values[spec.name]) : values[spec.name]]),
    ),
  };
}

/** Rule-based reading of the importance list: no LLM, only the stored numbers. */
function importanceSummary(features: ExplainFeature[]) {
  const top = features.slice(0, 3);
  const topShare = top.reduce((sum, f) => sum + f.share, 0);
  const negligible = features.filter((f) => f.share < NEGLIGIBLE_SHARE).map((f) => f.name);
  const noisy = features.slice(0, 5).filter((f) => f.importance > 0 && f.std >= f.importance).map((f) => f.name);
  return { top, topShare, negligible, noisy };
}

function GlobalImportance({ node }: { node: ExplainNode }) {
  const [showAll, setShowAll] = useState(false);
  const features = node.output?.features ?? [];
  const visible = showAll ? features : features.slice(0, DEFAULT_VISIBLE_FEATURES);
  const maxShare = Math.max(...features.map((f) => f.share), 0.0001);
  const params = node.params ?? {};
  const summary = importanceSummary(features);

  return (
    <div className="space-y-4">
      {summary.top.length > 0 && (
        <ul className="space-y-1.5 rounded-[14px] border border-[var(--automl-data-card-border)] bg-[var(--automl-table-header-bg)] p-4 text-xs leading-relaxed text-[var(--automl-data-text)]">
          <li>
            Mô hình dựa chủ yếu vào{" "}
            <b>{summary.top.map((f) => `${f.name} (${formatPercent(f.share)})`).join(", ")}</b>, chiếm{" "}
            {formatPercent(summary.topShare)} tổng mức ảnh hưởng.
          </li>
          {summary.negligible.length > 0 && (
            <li>
              {summary.negligible.length} cột gần như không ảnh hưởng (dưới {formatPercent(NEGLIGIBLE_SHARE)}):{" "}
              {summary.negligible.join(", ")}. Có thể cân nhắc bỏ để mô hình gọn hơn.
            </li>
          )}
          {summary.noisy.length > 0 && (
            <li>Thứ hạng của {summary.noisy.join(", ")} chưa chắc chắn (dao động lớn giữa các lần đo).</li>
          )}
          <li className="text-[var(--automl-data-muted)]">
            Hãy kiểm tra: các cột quan trọng nhất có biết được <b>trước</b> thời điểm cần dự đoán không? Nếu chỉ biết
            sau đó (ví dụ thời lượng cuộc gọi), mô hình đang dùng thông tin “tương lai” — dấu hiệu rò rỉ dữ liệu.
          </li>
        </ul>
      )}

      <div className="space-y-2">
        {visible.map((feature) => (
          <div key={feature.name} className="grid grid-cols-[120px_1fr_64px] items-center gap-3 text-xs">
            <span className="truncate font-bold text-[var(--automl-data-text)]" title={feature.name}>
              {feature.name}
            </span>
            <div className="h-3 rounded-full bg-[var(--automl-table-header-bg)]">
              <div
                className="h-3 rounded-full bg-automl-blue"
                style={{ width: `${Math.max((feature.share / maxShare) * 100, feature.share > 0 ? 2 : 0)}%` }}
                title={`importance ${formatNumber(feature.importance)} ± ${formatNumber(feature.std)}`}
              />
            </div>
            <span className="text-right font-semibold text-[var(--automl-data-muted)]">
              {formatPercent(feature.share)}
            </span>
          </div>
        ))}
      </div>

      {features.length > DEFAULT_VISIBLE_FEATURES && (
        <Button size="sm" variant="ghost" className="h-8 rounded-lg text-xs" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Thu gọn" : `Xem tất cả ${features.length} cột`}
        </Button>
      )}

      <p className="text-[11px] leading-relaxed text-[var(--automl-data-muted)]">
        Mức ảnh hưởng = điểm <b>{params.scoring || "—"}</b> giảm bao nhiêu khi xáo trộn ngẫu nhiên cột đó (tính trên{" "}
        {params.n_rows ?? "—"} dòng, {dataSourceLabel(params.data)}, lặp {params.n_repeats ?? "—"} lần). Điểm gốc:{" "}
        {node.output?.baseline_score ?? "—"}. Đây là cách mô hình dựa vào dữ liệu, không phải quan hệ nhân quả.
      </p>
    </div>
  );
}

function ContributionChart({ item, outputType }: { item: ExplanationItem; outputType: string }) {
  const rows = [
    ...item.contributions.map((c) => ({ label: c.feature, value: c.value, contribution: c.contribution })),
    ...(Math.abs(item.other_features) > 0
      ? [{ label: "Các cột khác", value: undefined as unknown, contribution: item.other_features }]
      : []),
  ];
  const maxAbs = Math.max(...rows.map((r) => Math.abs(r.contribution)), 0.0001);
  const asPercent = outputType === "probability" || outputType === "label";
  const show = (v: number) => (asPercent ? formatPercent(v) : formatNumber(v));
  const strongest = [...item.contributions].sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))[0];

  return (
    <div className="space-y-3 rounded-[16px] border border-[var(--automl-data-card-border)] bg-[var(--automl-table-header-bg)] p-4">
      <div className="space-y-1 text-xs">
        <p className="font-bold text-[var(--automl-data-text)]">
          Dự đoán: {String(item.prediction)}
          {outputType === "probability" && (
            <span className="font-normal text-[var(--automl-data-muted)]">
              {" "}· xác suất lớp “{item.explained_class}”: {show(item.output_value)} (trung bình {show(item.base_value)})
            </span>
          )}
          {outputType === "prediction" && (
            <span className="font-normal text-[var(--automl-data-muted)]">
              {" "}· trung bình {show(item.base_value)} → {show(item.output_value)}
            </span>
          )}
        </p>
        {strongest && (
          <p className="text-[var(--automl-data-muted)]">
            Yếu tố tác động mạnh nhất: <b>{strongest.feature} = {String(strongest.value)}</b>{" "}
            {strongest.contribution >= 0 ? "kéo kết quả lên" : "kéo kết quả xuống"} {show(Math.abs(strongest.contribution))}.
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        {rows.map((row) => {
          const width = `${(Math.abs(row.contribution) / maxAbs) * 50}%`;
          const positive = row.contribution >= 0;
          return (
            <div key={row.label} className="grid grid-cols-[170px_1fr_72px] items-center gap-3 text-xs">
              <span className="truncate text-[var(--automl-data-text)]" title={`${row.label} = ${String(row.value)}`}>
                <b>{row.label}</b>
                {row.value !== undefined && (
                  <span className="text-[var(--automl-data-muted)]"> = {String(row.value)}</span>
                )}
              </span>
              <div className="relative h-3">
                <div className="absolute left-1/2 top-0 h-3 w-px bg-[var(--automl-data-card-border)]" />
                <div
                  className="absolute top-0 h-3 rounded-sm"
                  style={{
                    width,
                    left: positive ? "50%" : undefined,
                    right: positive ? undefined : "50%",
                    background: positive ? "hsl(var(--agent-success))" : "hsl(var(--agent-error))",
                  }}
                />
              </div>
              <span
                className="text-right font-semibold"
                style={{ color: positive ? "hsl(var(--agent-success))" : "hsl(var(--agent-error))" }}
              >
                {positive ? "+" : ""}
                {show(row.contribution)}
              </span>
            </div>
          );
        })}
      </div>
      <p className="text-[11px] text-[var(--automl-data-muted)]">
        Xanh: cột kéo kết quả lên · Đỏ: cột kéo kết quả xuống. Giá trị trung bình cộng với tổng các đóng góp bằng kết
        quả của dòng.
      </p>
    </div>
  );
}

function WhatIfPanel({
  jobId,
  baseRow,
  featureNames,
  usingMock,
}: {
  jobId: string | null;
  baseRow: Row;
  featureNames: string[];
  usingMock: boolean;
}) {
  const [column, setColumn] = useState(featureNames[0] ?? "");
  const [newValue, setNewValue] = useState("");
  const [result, setResult] = useState<ExplainPredictResponseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [explainPredictions, { isLoading }] = useExplainPredictionsMutation();

  const run = async () => {
    setError(null);
    if (!column || newValue.trim() === "") {
      setError("Chọn cột và nhập giá trị mới.");
      return;
    }
    const original = baseRow[column];
    const typed = typeof original === "number" && newValue.trim() !== "" && !Number.isNaN(Number(newValue))
      ? Number(newValue)
      : newValue;
    const changed = { ...baseRow, [column]: typed };
    if (usingMock) {
      setResult({ ...mockExplainResponse, items: [mockExplainResponse.items[0], mockExplainResponse.items[0]] });
      return;
    }
    if (!jobId) return;
    try {
      const res = await explainPredictions({ jobId, data: [baseRow, changed], top_k: 3 }).unwrap();
      setResult(res.data);
    } catch (err) {
      setResult(null);
      setError(getApiErrorMessage(err, "Không thử được giá trị này."));
    }
  };

  const before = result?.items[0];
  const after = result?.items[1];
  const asPercent = result && ["probability", "label"].includes(result.explained_output.type);
  const show = (v: number) => (asPercent ? formatPercent(v) : formatNumber(v));

  return (
    <div className="space-y-3 rounded-[16px] border border-dashed border-[var(--automl-data-card-border)] p-4">
      <p className="flex items-center gap-2 text-xs font-extrabold text-[var(--automl-data-text)]">
        <FlaskConical className="h-4 w-4 text-automl-blue" /> Nếu đổi giá trị một cột thì sao?
      </p>
      <Intro>
        Đổi một cột của dòng trên (ví dụ tăng tuổi, đổi nghề) và xem mô hình có đoán khác đi không. Dùng để thử độ nhạy của
        mô hình với từng thông tin.
      </Intro>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          value={column}
          onChange={(e) => setColumn(e.target.value)}
          className="h-9 rounded-lg border border-[var(--automl-data-card-border)] bg-transparent px-2"
          aria-label="Cột muốn đổi"
        >
          {featureNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <span className="text-[var(--automl-data-muted)]">
          đang là <b>{String(baseRow[column] ?? "—")}</b>, đổi thành
        </span>
        <Input
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          className="h-9 w-32 text-xs"
          aria-label="Giá trị mới"
        />
        <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={run} disabled={isLoading}>
          {isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Thử"}
        </Button>
      </div>
      {error && <p className="text-xs text-[hsl(var(--agent-error))]">{error}</p>}
      {!before && !error && (
        <p className="text-[11px] text-[var(--automl-data-muted)]">
          Kết quả sẽ hiện dạng “Trước: dự đoán (xác suất) → Sau: dự đoán (xác suất)”.
        </p>
      )}
      {before && after && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="rounded-lg bg-[var(--automl-table-header-bg)] px-3 py-2">
            Trước: <b>{String(before.prediction)}</b> ({show(before.output_value)})
          </span>
          <ArrowRight className="h-4 w-4 text-[var(--automl-data-muted)]" />
          <span className="rounded-lg bg-[var(--automl-table-header-bg)] px-3 py-2">
            Sau: <b>{String(after.prediction)}</b> ({show(after.output_value)})
          </span>
          <span className="text-[var(--automl-data-muted)]">
            {String(before.prediction) === String(after.prediction) ? "Dự đoán không đổi." : "Dự đoán đã đổi."} Đây là
            phản ứng của mô hình, không phải kết quả thật sẽ thay đổi như vậy.
          </span>
        </div>
      )}
    </div>
  );
}

export function ModelExplanationSection({
  jobId,
  datasetId,
  explainNode,
  featureNames,
  targetName,
  allowMock = true,
}: ModelExplanationSectionProps) {
  const usingMock = allowMock && !explainNode && XAI_MOCK_ENABLED;
  const node = explainNode ?? (usingMock ? mockExplainNode : undefined);
  const columns = usingMock ? MOCK_COLUMNS : featureNames;

  // Real rows of the job's dataset, so the user can explain a prediction without typing every column
  const { data: preview } = useGetDatasetDataPreviewQuery(
    { datasetId: datasetId ?? "", numRows: PREVIEW_ROWS },
    { skip: !datasetId || usingMock },
  );
  const previewRows = useMemo<Row[]>(() => {
    if (usingMock) return [mockExplainRecord];
    const records = readDatasetPreview(preview).records;
    return records.map((record) => Object.fromEntries(columns.map((name) => [name, record[name] ?? null])));
  }, [usingMock, preview, columns]);
  const sampleRows = useMemo(() => previewRows.slice(0, SAMPLE_ROWS), [previewRows]);
  const specs = useMemo(() => fieldSpecs(columns, previewRows), [columns, previewRows]);

  const [sampleIndex, setSampleIndex] = useState(0);
  const [formValues, setFormValues] = useState<Record<string, string>>(() =>
    toForm(usingMock ? mockExplainRecord : {}, columns),
  );
  const [edited, setEdited] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [localResult, setLocalResult] = useState<ExplainPredictResponseData | null>(null);
  const [explainedRow, setExplainedRow] = useState<Row | null>(null);
  const [explainPredictions, { isLoading, error: apiError, reset }] = useExplainPredictionsMutation();

  // Fill the form with the first real row once it arrives, unless the user already changed something
  useEffect(() => {
    if (edited || sampleRows.length === 0) return;
    const next = toForm(sampleRows[0], columns);
    setFormValues((prev) => {
      const nextKeys = Object.keys(next);
      if (
        nextKeys.length === Object.keys(prev).length &&
        nextKeys.every((key) => prev[key] === next[key])
      ) {
        return prev;
      }
      return next;
    });
  }, [sampleRows, edited, columns]);

  const useSampleRow = () => {
    if (sampleRows.length === 0) return;
    const next = (sampleIndex + 1) % sampleRows.length;
    setSampleIndex(next);
    setFormValues(toForm(sampleRows[next], columns));
    setEdited(false);
    setInputError(null);
  };

  const setField = (name: string, value: string) => {
    setFormValues((current) => ({ ...current, [name]: value }));
    setEdited(true);
    setInputError(null);
  };

  const { row: formRow, blanks } = formToRow(formValues, specs);

  const handleExplain = async () => {
    setInputError(null);
    reset();
    if (!formRow) {
      setInputError(`Điền giá trị hợp lệ cho: ${blanks.join(", ")}.`);
      return;
    }
    const rows = [formRow];

    if (usingMock) {
      setLocalResult(mockExplainResponse);
      setExplainedRow(rows[0]);
      return;
    }
    if (!jobId) return;
    try {
      const res = await explainPredictions({ jobId, data: rows }).unwrap();
      setLocalResult(res.data);
      setExplainedRow(rows[0]);
    } catch {
      setLocalResult(null);
      setExplainedRow(null);
    }
  };

  // Classes of the model, for "Cần đổi gì để thành …" (from the error analysis; older jobs: typed by the user)
  const classLabels = useMemo(
    () =>
      node?.output?.errors?.confusion?.labels ??
      node?.output?.errors?.classes?.map((c) => c.label) ??
      [],
    [node],
  );

  // Words for the explanatory sentences: the real target column and the class the probabilities are about
  const target = targetName || "kết quả";
  const watchedClass = node?.output?.effects?.explained?.class ?? (classLabels.length === 2 ? classLabels[1] : null);
  const outcome = watchedClass ? `${target} = “${watchedClass}”` : target;

  const apiErrorText = apiError
    ? (apiError as { status?: number }).status === 403
      ? "Mô hình chưa được kích hoạt. Hãy kích hoạt mô hình trước khi giải thích dự đoán."
      : getApiErrorMessage(apiError, "Không giải thích được dự đoán này.")
    : null;

  return (
    <section id="giai-thich" className="automl-data-card scroll-mt-24">
      <div className="automl-data-toolbar">
        <div>
          <h2 className="automl-data-title flex items-center gap-2">
            <Lightbulb className="h-5 w-5 text-automl-blue" />
            Giải thích mô hình
            {usingMock && (
              <Badge variant="secondary" className="rounded-full text-[10px]">
                Dữ liệu mẫu
              </Badge>
            )}
          </h2>
          <p className="automl-data-subtitle">
            Mô hình {node?.output?.model_name || ""} đoán {target}
            {classLabels.length > 0 ? ` (${classLabels.join(" / ")})` : ""}. Các khối dưới đây trả lời: mô hình dựa vào
            thông tin nào, mỗi thông tin đẩy dự đoán theo hướng nào, mô hình hay đoán sai ở đâu, vì sao một dòng được đoán
            như vậy và cần đổi gì để kết quả khác đi. Tất cả mô tả cách mô hình phản ứng, không phải quan hệ nhân quả.
          </p>
        </div>
      </div>

      <div className="grid gap-6 p-5 lg:grid-cols-2 lg:group-data-[narrow]/workspace:grid-cols-1">
        <div className="min-w-0 space-y-3">
          <h3 className="text-sm font-extrabold text-[var(--automl-data-text)]">
            Mô hình dựa vào thông tin nào để đoán {target}?
          </h3>
          <Intro>
            Xáo trộn một cột mà mô hình đoán kém đi nhiều thì mô hình dựa vào cột đó nhiều. Dùng để kiểm tra mô hình có
            dựa vào thông tin không có lúc dự đoán, và bỏ cột thừa.
          </Intro>
          {!node ? (
            <p className="text-xs text-[var(--automl-data-muted)]">
              Job này chưa có lời giải thích (huấn luyện trước khi có tính năng này).
            </p>
          ) : node.status === "succeeded" ? (
            <>
              <GlobalImportance node={node} />
              {node.output?.effects?.features?.length ? (
                <div className="border-t border-[var(--automl-data-card-border)] pt-4">
                  <FeatureEffects effects={node.output.effects} target={target} />
                </div>
              ) : (
                <p className="text-[11px] text-[var(--automl-data-muted)]">
                  Job này huấn luyện trước khi có phần “cột tác động theo hướng nào” và “mô hình hay sai ở đâu”. Huấn
                  luyện lại để xem.
                </p>
              )}
              {(node.output?.warnings ?? []).map((warning) => (
                <p key={warning} className="text-[11px] text-[var(--automl-data-muted)]">
                  {warning}
                </p>
              ))}
            </>
          ) : node.status === "failed" ? (
            <p className="flex items-start gap-2 text-xs text-[hsl(var(--agent-error))]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              Không tính được lời giải thích: {nodeErrorMessage(node.error) || "lỗi không rõ"}
            </p>
          ) : node.status === "skipped" ? (
            <p className="text-xs text-[var(--automl-data-muted)]">
              Không có lời giải thích cho job này (chuỗi thời gian hoặc job cũ).
            </p>
          ) : (
            <p className="flex items-center gap-2 text-xs text-[var(--automl-data-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" /> Đang tính lời giải thích...
            </p>
          )}
        </div>

        <div className="min-w-0 space-y-3">
          <h3 className="text-sm font-extrabold text-[var(--automl-data-text)]">Vì sao dòng này được đoán như vậy?</h3>
          <Intro>
            Chọn một khách hàng / một dòng dữ liệu, mô hình cho biết nó đoán gì và mỗi thông tin kéo {outcome} lên hay
            xuống bao nhiêu. Dùng để giải thích một quyết định cụ thể cho người khác.
            {sampleRows.length > 0 ? " Đã điền sẵn một dòng thật của dataset; sửa ô nào cũng được." : ""}
          </Intro>
          <div className="grid max-h-[340px] grid-cols-2 gap-x-3 gap-y-2 overflow-y-auto rounded-[14px] border border-[var(--automl-data-card-border)] p-3 sm:grid-cols-3">
            {specs.map((spec) => {
              const value = formValues[spec.name] ?? "";
              const empty = value.trim() === "";
              const inputClass = `h-8 w-full rounded-lg border bg-transparent px-2 text-xs ${
                empty ? "border-[hsl(var(--agent-error))]" : "border-[var(--automl-data-card-border)]"
              }`;
              return (
                <label key={spec.name} className="min-w-0 space-y-1 text-[11px]">
                  <span className="block truncate font-semibold text-[var(--automl-data-text)]" title={spec.name}>
                    {spec.name}
                  </span>
                  {spec.kind === "text" && spec.choices.length > 0 ? (
                    <select
                      value={value}
                      onChange={(e) => setField(spec.name, e.target.value)}
                      className={inputClass}
                    >
                      {(empty || !spec.choices.includes(value)) && <option value={value}>{value || "— chọn —"}</option>}
                      {spec.choices.map((choice) => (
                        <option key={choice} value={choice}>
                          {choice}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      type={spec.kind === "number" ? "number" : "text"}
                      value={value}
                      onChange={(e) => setField(spec.name, e.target.value)}
                      className={inputClass}
                    />
                  )}
                </label>
              );
            })}
          </div>
          {inputError && <p className="text-xs text-[hsl(var(--agent-error))]">{inputError}</p>}
          {apiErrorText && <p className="text-xs text-[hsl(var(--agent-error))]">{apiErrorText}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="h-9 rounded-lg" onClick={handleExplain} disabled={isLoading || !formRow}>
              {isLoading ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Sparkles className="mr-1.5 h-4 w-4" />}
              Giải thích dự đoán
            </Button>
            {sampleRows.length > 1 && (
              <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={useSampleRow}>
                Dùng dòng dữ liệu thật khác ({sampleIndex + 1}/{sampleRows.length})
              </Button>
            )}
          </div>

          {!formRow && !inputError && (
            <p className="text-[11px] text-[hsl(var(--agent-error))]">Còn ô trống: {blanks.join(", ")}.</p>
          )}

          {!localResult && (
            <ResultHint>
              Kết quả sẽ hiện ở đây: mô hình đoán gì cho dòng này (kèm xác suất), và một thanh cho mỗi cột: xanh là cột kéo{" "}
              {outcome} lên, đỏ là kéo xuống. Sau đó có thể thử đổi một cột, hoặc hỏi cần đổi gì để kết quả khác đi.
            </ResultHint>
          )}

          {localResult?.items.map((item, index) => (
            <ContributionChart key={index} item={item} outputType={localResult.explained_output.type} />
          ))}

          {explainedRow && (
            <WhatIfPanel jobId={jobId} baseRow={explainedRow} featureNames={columns} usingMock={usingMock} />
          )}

          {explainedRow && localResult && localResult.explained_output.type !== "prediction" && (
            <CounterfactualPanel
              key={JSON.stringify(explainedRow)}
              jobId={jobId}
              baseRow={explainedRow}
              featureNames={columns}
              classes={classLabels}
              currentPrediction={localResult.items[0]?.prediction}
              target={target}
              usingMock={usingMock}
            />
          )}
        </div>
      </div>

      {node?.status === "succeeded" && node.output?.errors && (
        <div className="border-t border-[var(--automl-data-card-border)] p-5">
          <ErrorAnalysis errors={node.output.errors} target={target} />
        </div>
      )}
    </section>
  );
}

export default ModelExplanationSection;
