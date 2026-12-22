"use client";

import React, { useState } from "react";
import type { ExplainEffectFeature, ExplainEffects } from "@automl/domain";
import { formatNumber, formatPercent, formatValue } from "./format";
import { Intro } from "./Intro";

/**
 * Feature effects (partial dependence) from the `explain` node: how the model's average output moves when one column
 * takes each value. The direction (trend) is computed by the backend; this component only draws it.
 * TODO(frontend): polish the chart (axes, hover) if needed.
 */

const TREND_TEXT: Record<string, string> = {
  increasing: "tăng dần",
  decreasing: "giảm dần",
  mixed: "lên xuống không đều",
  flat: "gần như không đổi",
};

const CHART_WIDTH = 360;
const CHART_HEIGHT = 150;
const PAD = { left: 44, right: 10, top: 10, bottom: 26 };

function EffectLine({ feature, show }: { feature: ExplainEffectFeature; show: (v: number) => string }) {
  const points = feature.points;
  const averages = points.map((p) => p.average);
  const low = Math.min(...averages);
  const high = Math.max(...averages);
  const margin = (high - low) * 0.1 || Math.abs(high) * 0.05 || 0.01;
  const yMin = low - margin;
  const yMax = high + margin;
  const innerW = CHART_WIDTH - PAD.left - PAD.right;
  const innerH = CHART_HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * innerH;
  const ticks = Array.from(new Set([0, Math.floor((points.length - 1) / 2), points.length - 1]));

  return (
    <svg
      viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
      className="w-full max-w-[420px] text-[var(--automl-data-muted)]"
      role="img"
      aria-label={`Ảnh hưởng của ${feature.name}`}
    >
      <line x1={PAD.left} x2={PAD.left} y1={PAD.top} y2={PAD.top + innerH} stroke="currentColor" strokeOpacity={0.3} />
      <line
        x1={PAD.left}
        x2={PAD.left + innerW}
        y1={PAD.top + innerH}
        y2={PAD.top + innerH}
        stroke="currentColor"
        strokeOpacity={0.3}
      />
      {[low, high].map((v, i) => (
        <text key={i} x={PAD.left - 4} y={y(v) + 3} textAnchor="end" fontSize={9} fill="currentColor">
          {show(v)}
        </text>
      ))}
      {ticks.map((i) => (
        <text key={i} x={x(i)} y={CHART_HEIGHT - 8} textAnchor="middle" fontSize={9} fill="currentColor">
          {formatValue(points[i].value)}
        </text>
      ))}
      <polyline
        fill="none"
        className="stroke-automl-blue"
        strokeWidth={2}
        points={points.map((p, i) => `${x(i)},${y(p.average)}`).join(" ")}
      />
      {points.map((p, i) => (
        <circle key={i} cx={x(i)} cy={y(p.average)} r={2.5} className="fill-automl-blue">
          <title>{`${feature.name} = ${formatValue(p.value)} → ${show(p.average)}`}</title>
        </circle>
      ))}
    </svg>
  );
}

function EffectBars({ feature, show }: { feature: ExplainEffectFeature; show: (v: number) => string }) {
  const points = [...feature.points].sort((a, b) => b.average - a.average);
  const max = Math.max(...points.map((p) => Math.abs(p.average)), 0.0001);
  return (
    <div className="space-y-1.5">
      {points.map((p) => (
        <div key={String(p.value)} className="grid grid-cols-[110px_1fr_64px] items-center gap-3 text-xs">
          <span className="truncate font-semibold text-[var(--automl-data-text)]" title={formatValue(p.value)}>
            {formatValue(p.value)}
            {typeof p.share === "number" && (
              <span className="font-normal text-[var(--automl-data-muted)]"> · {formatPercent(p.share)}</span>
            )}
          </span>
          <div className="h-3 rounded-full bg-[var(--automl-table-header-bg)]">
            <div className="h-3 rounded-full bg-automl-blue" style={{ width: `${(Math.abs(p.average) / max) * 100}%` }} />
          </div>
          <span className="text-right font-semibold text-[var(--automl-data-muted)]">{show(p.average)}</span>
        </div>
      ))}
    </div>
  );
}

function effectSentence(feature: ExplainEffectFeature, outputLabel: string, show: (v: number) => string) {
  if (feature.trend === "flat") return `${feature.name} gần như không làm đổi ${outputLabel}.`;
  const byValue = new Map(feature.points.map((p) => [String(p.value), p.average]));
  const at = (value: unknown) => byValue.get(String(value));
  if (feature.kind === "numeric") {
    const first = feature.points[0];
    const last = feature.points[feature.points.length - 1];
    const trend = feature.trend ? ` (${TREND_TEXT[feature.trend] ?? feature.trend})` : "";
    return `Khi ${feature.name} tăng từ ${formatValue(first.value)} lên ${formatValue(last.value)}, ${outputLabel} đi từ ${show(first.average)} đến ${show(last.average)}${trend}.`;
  }
  const high = at(feature.max_at);
  const low = at(feature.min_at);
  return `${outputLabel[0].toUpperCase()}${outputLabel.slice(1)} cao nhất khi ${feature.name} = ${formatValue(feature.max_at)}${
    high !== undefined ? ` (${show(high)})` : ""
  }, thấp nhất khi ${feature.name} = ${formatValue(feature.min_at)}${low !== undefined ? ` (${show(low)})` : ""}.`;
}

export function FeatureEffects({ effects, target = "kết quả" }: { effects: ExplainEffects; target?: string }) {
  const [selected, setSelected] = useState(effects.features[0]?.name);
  const feature = effects.features.find((f) => f.name === selected) ?? effects.features[0];
  if (!feature) return null;

  const asPercent = effects.explained.type !== "prediction";
  const show = (v: number) => (asPercent ? formatPercent(v) : formatNumber(v));
  const outputLabel = asPercent ? `xác suất dự đoán “${effects.explained.class}”` : "giá trị dự đoán trung bình";

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-extrabold text-[var(--automl-data-text)]">
        Giá trị của cột thay đổi thì dự đoán đổi ra sao?
      </h3>
      <Intro>
        Chọn một cột: đồ thị cho thấy khi cột đó lấy từng giá trị, {outputLabel} (trung bình trên nhiều dòng) là bao nhiêu.
        Dùng để xem mô hình hiểu cột đó theo hướng nào (càng lớn càng dễ ra {target} nào) và có hợp lý với hiểu biết thực
        tế không.
      </Intro>
      <div className="flex flex-wrap gap-1.5">
        {effects.features.map((f) => (
          <button
            key={f.name}
            type="button"
            onClick={() => setSelected(f.name)}
            className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              f.name === feature.name
                ? "border-automl-blue bg-automl-blue text-white"
                : "border-[var(--automl-data-card-border)] text-[var(--automl-data-text)] hover:border-automl-blue"
            }`}
          >
            {f.name}
          </button>
        ))}
      </div>
      {feature.kind === "numeric" ? <EffectLine feature={feature} show={show} /> : <EffectBars feature={feature} show={show} />}
      <p className="text-xs leading-relaxed text-[var(--automl-data-text)]">{effectSentence(feature, outputLabel, show)}</p>
      <p className="text-[11px] leading-relaxed text-[var(--automl-data-muted)]">
        Mỗi điểm: {outputLabel} trung bình khi gán cùng một giá trị cho cột này ở cả {effects.n_rows} dòng mẫu
        {feature.kind === "numeric" ? " (trục ngang là các mốc phân vị, không cách đều)" : ""}. Đây là phản ứng của mô
        hình, không phải quan hệ nhân quả.
      </p>
    </div>
  );
}

export default FeatureEffects;
