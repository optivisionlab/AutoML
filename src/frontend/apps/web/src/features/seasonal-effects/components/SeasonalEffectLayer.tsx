"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useAppSettings } from "@/shared/hooks/useAppSettings";
import { DEFAULT_SNOW_CONFIG } from "../effects/snow/snow.preset";

const SnowEffectCanvas = dynamic(
  () => import("../effects/snow/SnowEffectCanvas"),
  { ssr: false },
);

/**
 * Global snowfall overlay mounted in RootLayout.
 * Skips `/docs` pages, respects the user's personal setting (`disableSeasonalEffects`),
 * and respects OS `prefers-reduced-motion` (handled inside SnowEffectCanvas).
 */
export default function SeasonalEffectLayer() {
  const pathname = usePathname() ?? "";
  const { settings, isLoaded } = useAppSettings();

  if (!isLoaded || pathname.startsWith("/docs") || settings.disableSeasonalEffects) {
    return null;
  }

  return <SnowEffectCanvas config={DEFAULT_SNOW_CONFIG} />;
}
