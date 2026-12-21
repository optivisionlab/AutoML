import type { SnowEffectConfig, SnowFlakeStyle } from "../../types";

export const DEFAULT_SNOW_CONFIG: SnowEffectConfig = {
  density: 68,
  speed: 1.0,
  wind: 0.35,
  opacity: 0.85,
  minSize: 2,
  maxSize: 6.5,
  flakeStyle: "mixed",
  lightColor: "",
  darkColor: "",
};

const VALID_FLAKE_STYLES = new Set<SnowFlakeStyle>([
  "mixed",
  "crystal",
  "soft",
]);

const clamp = (value: unknown, fallback: number, min: number, max: number): number => {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
};

const normalizeHexColor = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed)) {
    return trimmed;
  }
  return "";
};

export function normalizeSnowConfig(
  raw?: Partial<SnowEffectConfig> | null,
): SnowEffectConfig {
  const source = raw ?? {};
  const minSize = clamp(source.minSize, DEFAULT_SNOW_CONFIG.minSize, 1, 8);
  const maxSizeRaw = clamp(source.maxSize, DEFAULT_SNOW_CONFIG.maxSize, 2, 14);
  const maxSize = Math.max(minSize + 0.5, maxSizeRaw);

  const rawStyle = source.flakeStyle as SnowFlakeStyle;
  const flakeStyle: SnowFlakeStyle = VALID_FLAKE_STYLES.has(rawStyle)
    ? rawStyle
    : DEFAULT_SNOW_CONFIG.flakeStyle;

  return {
    density: Math.round(clamp(source.density, DEFAULT_SNOW_CONFIG.density, 15, 180)),
    speed: Number(clamp(source.speed, DEFAULT_SNOW_CONFIG.speed, 0.3, 3.0).toFixed(2)),
    wind: Number(clamp(source.wind, DEFAULT_SNOW_CONFIG.wind, -2.5, 2.5).toFixed(2)),
    opacity: Number(clamp(source.opacity, DEFAULT_SNOW_CONFIG.opacity, 0.15, 1.0).toFixed(2)),
    minSize: Number(minSize.toFixed(1)),
    maxSize: Number(maxSize.toFixed(1)),
    flakeStyle,
    lightColor: normalizeHexColor(source.lightColor),
    darkColor: normalizeHexColor(source.darkColor),
  };
}
