export type SnowFlakeStyle = "mixed" | "crystal" | "soft";

export interface SnowEffectConfig {
  /** Number of flakes (scaled automatically on smaller screens). Recommended: 20 - 160 */
  density: number;
  /** Fall speed multiplier. Recommended: 0.4 - 2.5 */
  speed: number;
  /** Horizontal wind drift strength. Recommended: -2.0 to 2.0 */
  wind: number;
  /** Maximum opacity of snowflakes (0.2 - 1.0) */
  opacity: number;
  /** Minimum snowflake radius in px */
  minSize: number;
  /** Maximum snowflake radius in px */
  maxSize: number;
  /** Snowflake visual style */
  flakeStyle: SnowFlakeStyle;
  /** Optional custom tint override for light mode (hex). Empty = adaptive glacier blue */
  lightColor?: string;
  /** Optional custom tint override for dark mode (hex). Empty = adaptive snow white */
  darkColor?: string;
}
