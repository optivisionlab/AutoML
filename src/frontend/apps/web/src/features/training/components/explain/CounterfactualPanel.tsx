"use client";

import React, { useState } from "react";
import { ArrowRight, Loader2, Route } from "lucide-react";
import type { CounterfactualResponseData } from "@automl/domain";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { useFindCounterfactualsMutation } from "@/core/api/inferenceApi";
import { getApiErrorMessage } from "@/core/api/baseApi";
import { mockCounterfactualResponse } from "@/features/training/constants/explainFixtures";
import { formatPercent, formatValue } from "./format";
import { Intro } from "./Intro";

/**
 * "Cần đổi gì để thành …": POST /inference/models/{id}/counterfactual on the explained row (classification only).
 * The user can lock columns they cannot change (age, …); the backend searches values seen in training.
 * TODO(frontend): polish layout if needed.
 */

interface CounterfactualPanelProps {
  jobId: string | null;
  baseRow: Record<string, unknown>;
  featureNames: string[];
  classes: string[];
  currentPrediction: unknown;
  usingMock: boolean;
  target?: string;
}

export function CounterfactualPanel({
  jobId,
  baseRow,
  featureNames,
  classes,
  currentPrediction,
  usingMock,
  target = "kết quả",
}: CounterfactualPanelProps) {
  const others = classes.filter((c) => c !== String(currentPrediction));
  const [desiredClass, setDesiredClass] = useState(others[0] ?? "");
  const [locked, setLocked] = useState<string[]>([]);
  const [maxChanges, setMaxChanges] = useState(2);
  const [result, setResult] = useState<CounterfactualResponseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [findCounterfactuals, { isLoading }] = useFindCounterfactualsMutation();

  const toggle = (name: string) =>
    setLocked((current) => (current.includes(name) ? current.filter((n) => n !== name) : [...current, name]));

  const run = async () => {
    setError(null);
    if (!desiredClass.trim()) {
      setError("Chọn lớp muốn mô hình dự đoán.");
      return;
    }
    const vary = featureNames.filter((name) => !locked.includes(name));
    if (vary.length === 0) {
      setError("Cần ít nhất một cột được phép đổi.");
      return;
    }
    if (usingMock) {
      setResult(mockCounterfactualResponse);
      return;
    }
    if (!jobId) return;
    try {
      const res = await findCounterfactuals({
        jobId,
        data: baseRow,
        desired_class: desiredClass.trim(),
        features_to_vary: locked.length > 0 ? vary : undefined,
        max_changes: maxChanges,
      }).unwrap();
      setResult(res.data);
    } catch (err) {
      setResult(null);
      setError(getApiErrorMessage(err, "Không tìm được gợi ý cho dòng này."));
    }
  };

  const asPercent = result?.explained !== "prediction";

  return (
    <div className="space-y-3 rounded-[16px] border border-dashed border-[var(--automl-data-card-border)] p-4">
      <p className="flex items-center gap-2 text-xs font-extrabold text-[var(--automl-data-text)]">
        <Route className="h-4 w-4 text-automl-blue" /> Cần đổi gì để {target} thành “{desiredClass || "…"}”?
      </p>
      <Intro>
        Tìm cách đổi ít cột nhất (dùng giá trị có trong dữ liệu) để mô hình đoán thành lớp bạn chọn. Khoá các cột không đổi
        được trong thực tế (tuổi, giới tính…). Dùng để trả lời “khách hàng này cần khác điểm nào thì mô hình sẽ đoán khác”.
      </Intro>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--automl-data-muted)]">Muốn dự đoán thành</span>
        {classes.length > 0 ? (
          <select
            value={desiredClass}
            onChange={(e) => setDesiredClass(e.target.value)}
            className="h-9 rounded-lg border border-[var(--automl-data-card-border)] bg-transparent px-2"
            aria-label="Lớp muốn đạt"
          >
            {others.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        ) : (
          <Input
            value={desiredClass}
            onChange={(e) => setDesiredClass(e.target.value)}
            className="h-9 w-32 text-xs"
            aria-label="Lớp muốn đạt"
          />
        )}
        <span className="text-[var(--automl-data-muted)]">đổi tối đa</span>
        <select
          value={maxChanges}
          onChange={(e) => setMaxChanges(Number(e.target.value))}
          className="h-9 rounded-lg border border-[var(--automl-data-card-border)] bg-transparent px-2"
          aria-label="Số cột đổi tối đa"
        >
          {[1, 2, 3].map((n) => (
            <option key={n} value={n}>
              {n} cột
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={run} disabled={isLoading}>
          {isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Tìm cách đổi"}
        </Button>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] text-[var(--automl-data-muted)]">
          Cột không được đổi (bấm để khoá, vd tuổi, giới tính):
        </p>
        <div className="flex flex-wrap gap-1.5">
          {featureNames.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => toggle(name)}
              className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                locked.includes(name)
                  ? "border-[hsl(var(--agent-error))] bg-[hsl(var(--agent-error)/0.12)] text-[hsl(var(--agent-error))] line-through"
                  : "border-[var(--automl-data-card-border)] text-[var(--automl-data-text)] hover:border-automl-blue"
              }`}
            >
              {name}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-xs text-[hsl(var(--agent-error))]">{error}</p>}

      {!result && !error && (
        <p className="text-[11px] text-[var(--automl-data-muted)]">
          Kết quả sẽ hiện dạng “cột: giá trị cũ → giá trị mới → dự đoán mới (xác suất)”, tối đa 3 cách, ít thay đổi nhất
          trước.
        </p>
      )}

      {result && (
        <div className="space-y-2 text-xs">
          {result.already_satisfied ? (
            <p>Dòng này đã được dự đoán là “{String(result.original.prediction)}”.</p>
          ) : !result.found ? (
            <p className="text-[var(--automl-data-muted)]">
              Không tìm được cách nào đổi tối đa {maxChanges} cột (với giá trị có trong dữ liệu huấn luyện) để mô hình
              dự đoán “{result.target.class}”.
            </p>
          ) : (
            result.counterfactuals.map((suggestion, index) => (
              <div
                key={index}
                className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--automl-table-header-bg)] px-3 py-2"
              >
                {suggestion.changes.map((change) => (
                  <span key={change.feature}>
                    <b>{change.feature}</b>: {formatValue(change.from)} → <b>{formatValue(change.to)}</b>
                  </span>
                ))}
                <ArrowRight className="h-3.5 w-3.5 text-[var(--automl-data-muted)]" />
                <span>
                  dự đoán <b>{String(suggestion.prediction)}</b>
                  {asPercent && ` (${formatPercent(suggestion.score)})`}
                </span>
              </div>
            ))
          )}
          <p className="text-[11px] text-[var(--automl-data-muted)]">
            Gợi ý dựa trên phản ứng của mô hình với các giá trị có trong dữ liệu huấn luyện, không phải lời khuyên hay
            quan hệ nhân quả.
          </p>
        </div>
      )}
    </div>
  );
}

export default CounterfactualPanel;
