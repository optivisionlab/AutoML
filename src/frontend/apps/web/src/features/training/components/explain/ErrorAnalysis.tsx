"use client";

import React from "react";
import { AlertTriangle } from "lucide-react";
import type { ExplainErrors } from "@automl/domain";
import { formatNumber, formatPercent } from "./format";
import { Intro } from "./Intro";

/**
 * "Mô hình hay sai ở đâu" from the `explain` node: errors on out-of-fold predictions, per class and per slice of each
 * original column (only slices clearly worse than average are sent by the backend).
 * TODO(frontend): polish the confusion matrix styling if needed.
 */

const sliceText = (feature: string, slice: string) =>
  slice.includes(" – ") ? `${feature} trong khoảng ${slice}` : `${feature} = ${slice}`;

export function ErrorAnalysis({ errors, target = "kết quả" }: { errors: ExplainErrors; target?: string }) {
  const isRate = errors.metric === "error_rate";
  const show = (v: number) => (isRate ? formatPercent(v) : formatNumber(v));
  const metricLabel = isRate ? "Tỉ lệ dự đoán sai" : "Sai số tuyệt đối trung bình (MAE)";
  const confusion = errors.confusion;

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-extrabold text-[var(--automl-data-text)]">Mô hình hay đoán sai ở đâu?</h3>
        <Intro>
          Mô hình được thử trên những dòng nó chưa học, rồi đếm đoán sai {target} theo từng nhóm dữ liệu. Dùng để biết
          nhóm khách hàng / trường hợp nào không nên tin mô hình, và nên bổ sung dữ liệu ở đâu.
        </Intro>
        <p className="mt-1 text-xs text-[var(--automl-data-text)]">
          {metricLabel} chung: <b>{show(errors.overall)}</b>, đo trên {errors.n_rows} dòng
          {errors.source === "out_of_fold"
            ? " mà mô hình không được học (dự đoán ngoài fold, cùng cấu hình mô hình)."
            : "."}
        </p>
        {errors.source === "in_sample" && (
          <p className="mt-1 flex items-start gap-1.5 text-[11px] text-[hsl(var(--agent-error))]">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Đo trên dữ liệu mô hình đã học nên lạc quan hơn thực tế.
          </p>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-2 lg:group-data-[narrow]/workspace:grid-cols-1">
        <div className="min-w-0 space-y-2">
          <p className="text-xs font-bold text-[var(--automl-data-text)]">Nhóm dữ liệu mô hình sai nhiều hơn hẳn</p>
          {errors.slices.length === 0 ? (
            <p className="text-xs text-[var(--automl-data-muted)]">
              Không có nhóm nào sai nhiều hơn rõ rệt so với mức chung.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {errors.slices.map((s) => (
                <li
                  key={`${s.feature}-${s.slice}`}
                  className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-lg bg-[var(--automl-table-header-bg)] px-3 py-2 text-xs"
                >
                  <span className="font-semibold text-[var(--automl-data-text)]">{sliceText(s.feature, s.slice)}</span>
                  <span className="text-[var(--automl-data-muted)]">
                    {s.n} dòng ({formatPercent(s.share)}) · sai <b className="text-[hsl(var(--agent-error))]">{show(s.error)}</b>{" "}
                    · gấp {s.lift.toFixed(1)}× mức chung
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {confusion && (
          <div className="min-w-0 space-y-2">
            <p className="text-xs font-bold text-[var(--automl-data-text)]">Ma trận nhầm lẫn (hàng: thực tế, cột: dự đoán)</p>
            <div className="overflow-x-auto">
              <table className="text-xs">
                <thead>
                  <tr>
                    <th className="px-2 py-1" />
                    {confusion.labels.map((label) => (
                      <th key={label} className="px-2 py-1 font-semibold text-[var(--automl-data-muted)]">
                        {label}
                      </th>
                    ))}
                    {errors.classes && <th className="px-2 py-1 font-semibold text-[var(--automl-data-muted)]">Sai</th>}
                  </tr>
                </thead>
                <tbody>
                  {confusion.matrix.map((row, i) => {
                    const total = row.reduce((a, b) => a + b, 0) || 1;
                    const classError = errors.classes?.find((c) => c.label === confusion.labels[i])?.error;
                    return (
                      <tr key={confusion.labels[i]}>
                        <th className="px-2 py-1 text-left font-semibold text-[var(--automl-data-muted)]">
                          {confusion.labels[i]}
                        </th>
                        {row.map((count, j) => (
                          <td
                            key={j}
                            className="min-w-[48px] px-2 py-1 text-center font-semibold text-[var(--automl-data-text)]"
                            style={{
                              background:
                                i === j
                                  ? `hsl(var(--agent-success) / ${0.1 + 0.4 * (count / total)})`
                                  : count > 0
                                    ? `hsl(var(--agent-error) / ${0.08 + 0.5 * (count / total)})`
                                    : undefined,
                            }}
                          >
                            {count}
                          </td>
                        ))}
                        {errors.classes && (
                          <td className="px-2 py-1 text-right text-[var(--automl-data-muted)]">
                            {typeof classError === "number" ? formatPercent(classError) : "—"}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default ErrorAnalysis;
