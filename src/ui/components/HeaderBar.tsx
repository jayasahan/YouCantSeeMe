import { motion } from 'motion/react';
import { Moon, ShieldCheck, Sun } from 'lucide-react';
import type { InferenceBackend } from '@/engine/types';
import { formatBackendLabel } from '@/ui/format';
import { SPRING_SNAPPY } from '@/ui/motion';

export type ThemeMode = 'light' | 'dark';

interface HeaderBarProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  backend: InferenceBackend | null;
  canResetHome: boolean;
  onResetHome: () => void;
  onOpenPrivacyModal: () => void;
}

export function HeaderBar({
  theme,
  onToggleTheme,
  backend,
  canResetHome,
  onResetHome,
  onOpenPrivacyModal,
}: HeaderBarProps) {
  const isDark = theme === 'dark';

  return (
    <header
      className="sticky top-0 z-40 border-b border-[var(--border-grid)] bg-[var(--glass-bg)] glass-pill"
      role="banner"
    >
      <div className="mx-auto flex h-14 max-w-[1400px] items-center justify-between gap-3 px-4 sm:px-6 lg:px-8">
        {/* Left: Swiss Logotype + Engine Version */}
        <div className="flex items-center gap-3.5">
          <button
            type="button"
            onClick={canResetHome ? onResetHome : undefined}
            disabled={!canResetHome}
            aria-label="YCSM Home — return to video input"
            className="group flex items-baseline gap-0.5 text-left disabled:cursor-default"
          >
            <span className="text-xl font-black tracking-[-0.055em] text-[var(--ink-primary)] transition-opacity group-hover:opacity-80">
              YCSM
            </span>
            <span
              className="text-xl font-black tracking-[-0.055em]"
              style={{ color: 'var(--accent-signal)' }}
              aria-hidden="true"
            >
              .
            </span>
          </button>

          <span
            className="hidden h-4 w-px bg-[var(--border-hairline)] sm:inline-block"
            aria-hidden="true"
          />

          <span className="font-mono-tech hidden text-[11px] font-medium tracking-[0.12em] text-[var(--ink-secondary)] uppercase sm:inline">
            PRIVACY ENGINE v1.0
          </span>
        </div>

        {/* Right: Local Guarantee Status Pill + Ethics Modal + Theme Toggle */}
        <div className="flex items-center gap-2 sm:gap-3">
          {/* 100% Local Status Pill + Backend Badge */}
          <div
            className="flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 md:gap-2 md:px-3"
            role="status"
            aria-live="polite"
          >
            <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
              <span
                className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-55"
                style={{ backgroundColor: 'var(--accent-ok)' }}
              />
              <span
                className="relative inline-flex h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--accent-ok)' }}
              />
            </span>
            <span className="font-mono-tech text-[10px] font-semibold tracking-[0.08em] text-[var(--ink-primary)]">
              <span className="hidden md:inline">100% LOCAL · NO UPLOAD</span>
              <span className="md:hidden">100% LOCAL</span>
            </span>
            <span
              className="hidden h-3 w-px bg-[var(--border-hairline)] md:inline-block"
              aria-hidden="true"
            />
            <span className="font-mono-tech hidden text-[10px] font-medium tracking-[0.06em] text-[var(--ink-secondary)] md:inline">
              {formatBackendLabel(backend)}
            </span>
          </div>

          {/* Ethics & Privacy Button */}
          <button
            type="button"
            onClick={onOpenPrivacyModal}
            className="font-mono-tech inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[10px] font-semibold tracking-[0.08em] text-[var(--ink-primary)] uppercase hover:border-[var(--border-grid)] hover:bg-[var(--bg-subtle)]"
          >
            <ShieldCheck className="pointer-events-none h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="pointer-events-none hidden sm:inline">ETHICS &amp; PRIVACY</span>
            <span className="pointer-events-none sm:hidden">ETHICS</span>
          </button>

          {/* Tactile Light/Dark Theme Switch */}
          <button
            type="button"
            onClick={onToggleTheme}
            role="switch"
            aria-checked={isDark}
            aria-label={isDark ? 'Switch to Paper Light theme' : 'Switch to Obsidian Dark theme'}
            className="relative flex h-8 w-[60px] cursor-pointer items-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5 hover:border-[var(--border-grid)]"
          >
            <span
              className="pointer-events-none relative z-10 flex h-6 w-7 items-center justify-center"
              aria-hidden="true"
            >
              <Sun
                className={`h-3.5 w-3.5 ${
                  !isDark ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-secondary)]'
                }`}
              />
            </span>
            <span
              className="pointer-events-none relative z-10 flex h-6 w-7 items-center justify-center"
              aria-hidden="true"
            >
              <Moon
                className={`h-3.5 w-3.5 ${
                  isDark ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-secondary)]'
                }`}
              />
            </span>
            <motion.span
              aria-hidden="true"
              layout
              transition={SPRING_SNAPPY}
              className="pointer-events-none absolute top-0.5 h-[26px] w-[26px] rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] shadow-sm"
              style={{
                left: isDark ? 'calc(100% - 28px)' : '2px',
              }}
            />
          </button>
        </div>
      </div>
    </header>
  );
}
