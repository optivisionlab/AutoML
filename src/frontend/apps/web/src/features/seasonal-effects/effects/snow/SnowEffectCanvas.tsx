"use client";

import { useEffect, useRef } from "react";
import { useTheme } from "next-themes";
import type { SnowEffectConfig } from "../../types";
import { normalizeSnowConfig } from "./snow.preset";

type RgbTuple = [number, number, number];

interface SnowParticle {
  x: number;
  y: number;
  radius: number;
  depth: number;
  speedY: number;
  swayAmplitude: number;
  swaySpeed: number;
  swayPhase: number;
  rotation: number;
  rotationSpeed: number;
  isCrystal: boolean;
  paletteIndex: number;
}

const DARK_PALETTE: RgbTuple[] = [
  [255, 255, 255],
  [240, 249, 255],
  [186, 230, 253],
];

const LIGHT_PALETTE: RgbTuple[] = [
  [96, 165, 250], // glacier blue-400
  [56, 189, 248], // icy sky-400
  [147, 197, 253], // frost blue-300
];

function hexToRgb(hex?: string): RgbTuple | null {
  if (!hex) return null;
  const clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)
      ? null
      : [r, g, b];
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)
      ? null
      : [r, g, b];
  }
  return null;
}

function drawCrystalFlake(
  ctx: CanvasRenderingContext2D,
  particle: SnowParticle,
  rgb: RgbTuple,
  alpha: number,
  isDark: boolean,
) {
  const { x, y, radius, rotation } = particle;
  const armLength = radius * 1.45;
  const branchOffset = armLength * 0.56;
  const branchLength = armLength * 0.36;

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.strokeStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  ctx.lineWidth = Math.max(0.85, radius * 0.2);
  ctx.lineCap = "round";

  for (let i = 0; i < 6; i++) {
    ctx.rotate(Math.PI / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -armLength);
    // Delicate V-shaped side crystal branches
    ctx.moveTo(0, -branchOffset);
    ctx.lineTo(-branchLength * 0.7, -(branchOffset + branchLength * 0.7));
    ctx.moveTo(0, -branchOffset);
    ctx.lineTo(branchLength * 0.7, -(branchOffset + branchLength * 0.7));
    ctx.stroke();
  }

  // Subtle icy center sparkle
  ctx.fillStyle = isDark
    ? `rgba(255, 255, 255, ${Math.min(1, alpha * 1.1)})`
    : `rgba(255, 255, 255, ${Math.min(0.95, alpha * 0.9)})`;
  ctx.beginPath();
  ctx.arc(0, 0, Math.max(0.7, radius * 0.24), 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function drawSoftFlake(
  ctx: CanvasRenderingContext2D,
  particle: SnowParticle,
  rgb: RgbTuple,
  alpha: number,
  isDark: boolean,
) {
  const { x, y, radius } = particle;
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius * 1.35);

  if (isDark) {
    gradient.addColorStop(0, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`);
    gradient.addColorStop(
      0.55,
      `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha * 0.55})`,
    );
    gradient.addColorStop(1, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0)`);
  } else {
    // White icy core fading into subtle glacier blue halo so snow pops delicately on white surfaces
    gradient.addColorStop(0, `rgba(255, 255, 255, ${Math.min(0.95, alpha * 1.05)})`);
    gradient.addColorStop(
      0.45,
      `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha * 0.72})`,
    );
    gradient.addColorStop(1, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0)`);
  }

  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.35, 0, Math.PI * 2);
  ctx.fill();
}

export interface SnowEffectCanvasProps {
  config?: Partial<SnowEffectConfig>;
}

export default function SnowEffectCanvas({ config }: SnowEffectCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const normalized = normalizeSnowConfig(config);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Respect OS accessibility preference for reduced motion
    const reducedMotionQuery = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );
    if (reducedMotionQuery.matches) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const customRgb = hexToRgb(
      isDark ? normalized.darkColor : normalized.lightColor,
    );
    const palette: RgbTuple[] = customRgb
      ? [customRgb]
      : isDark
        ? DARK_PALETTE
        : LIGHT_PALETTE;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let particles: SnowParticle[] = [];

    const createParticle = (spawnAtTop = false): SnowParticle => {
      const depth = 0.35 + Math.random() * 0.65; // 0.35 (far) -> 1.0 (near)
      const radius =
        normalized.minSize +
        (normalized.maxSize - normalized.minSize) * Math.pow(depth, 1.15);

      let isCrystal = false;
      if (normalized.flakeStyle === "crystal") {
        isCrystal = depth > 0.45;
      } else if (normalized.flakeStyle === "mixed") {
        isCrystal = depth > 0.72 && Math.random() < 0.55;
      }

      return {
        x: Math.random() * width,
        y: spawnAtTop
          ? -radius * 3 - Math.random() * 40
          : Math.random() * height,
        radius,
        depth,
        speedY: (0.45 + depth * 1.15) * normalized.speed,
        swayAmplitude: (0.2 + depth * 0.65) * (0.6 + Math.random() * 0.7),
        swaySpeed: 0.008 + Math.random() * 0.014,
        swayPhase: Math.random() * Math.PI * 2,
        rotation: Math.random() * Math.PI * 2,
        rotationSpeed: (Math.random() - 0.5) * 0.018,
        isCrystal,
        paletteIndex: Math.floor(Math.random() * palette.length),
      };
    };

    const syncCanvasSize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Scale particle count smoothly on mobile/narrow viewports
      const viewportFactor = Math.min(1, Math.max(0.45, width / 1280));
      const targetCount = Math.max(
        12,
        Math.round(normalized.density * viewportFactor),
      );

      if (particles.length === 0) {
        particles = Array.from({ length: targetCount }, () =>
          createParticle(false),
        );
      } else if (particles.length < targetCount) {
        while (particles.length < targetCount) {
          particles.push(createParticle(false));
        }
      } else if (particles.length > targetCount) {
        particles.length = targetCount;
      }
    };

    syncCanvasSize();

    let animationFrameId = 0;
    let lastTimestamp = performance.now();
    let isPaused = document.hidden;

    const renderFrame = (timestamp: number) => {
      if (isPaused) return;

      // Normalize physics delta against 60 FPS frame (16.67ms)
      const delta = Math.min((timestamp - lastTimestamp) / 16.67, 2.5);
      lastTimestamp = timestamp;

      ctx.clearRect(0, 0, width, height);

      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        p.swayPhase += p.swaySpeed * delta;
        p.rotation += p.rotationSpeed * delta;
        p.y += p.speedY * delta;
        p.x +=
          (normalized.wind * (0.45 + p.depth * 0.7) +
            Math.sin(p.swayPhase) * p.swayAmplitude) *
          delta;

        // Wrap vertically
        if (p.y - p.radius * 2 > height) {
          particles[i] = createParticle(true);
          continue;
        }

        // Wrap horizontally
        if (p.x > width + p.radius * 3) {
          p.x = -p.radius * 3;
        } else if (p.x < -p.radius * 3) {
          p.x = width + p.radius * 3;
        }

        const rgb = palette[p.paletteIndex % palette.length];
        const depthAlpha = (0.38 + p.depth * 0.62) * normalized.opacity;
        const effectiveAlpha = isDark ? depthAlpha : depthAlpha * 0.82;

        if (p.isCrystal) {
          drawCrystalFlake(ctx, p, rgb, effectiveAlpha, isDark);
        } else {
          drawSoftFlake(ctx, p, rgb, effectiveAlpha, isDark);
        }
      }

      animationFrameId = window.requestAnimationFrame(renderFrame);
    };

    const startLoop = () => {
      if (isPaused) return;
      lastTimestamp = performance.now();
      animationFrameId = window.requestAnimationFrame(renderFrame);
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        isPaused = true;
        window.cancelAnimationFrame(animationFrameId);
      } else {
        isPaused = false;
        startLoop();
      }
    };

    const handleMotionChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        isPaused = true;
        window.cancelAnimationFrame(animationFrameId);
        ctx.clearRect(0, 0, width, height);
      } else if (!document.hidden) {
        isPaused = false;
        startLoop();
      }
    };

    window.addEventListener("resize", syncCanvasSize);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    reducedMotionQuery.addEventListener?.("change", handleMotionChange);

    startLoop();

    return () => {
      window.cancelAnimationFrame(animationFrameId);
      window.removeEventListener("resize", syncCanvasSize);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      reducedMotionQuery.removeEventListener?.("change", handleMotionChange);
    };
  }, [
    isDark,
    normalized.density,
    normalized.speed,
    normalized.wind,
    normalized.opacity,
    normalized.minSize,
    normalized.maxSize,
    normalized.flakeStyle,
    normalized.lightColor,
    normalized.darkColor,
  ]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[45] h-full w-full select-none"
    />
  );
}
