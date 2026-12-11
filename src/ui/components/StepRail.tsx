import { motion } from 'motion/react';
import { Check } from 'lucide-react';
import { SPRING_SNAPPY } from '@/ui/motion';

export type AppStage = 'input' | 'calibrate' | 'processing' | 'review';

interface StepDef {
  id: AppStage;
  index: string;
  label: string;
  shortLabel: string;
}

const STEPS: readonly StepDef[] = [
  { id: 'input', index: '01', label: 'INPUT', shortLabel: 'INPUT' },
  { id: 'calibrate', index: '02', label: 'CALIBRATE', shortLabel: 'CALIBRATE' },
  { id: 'processing', index: '03', label: 'PROCESS', shortLabel: 'PROCESS' },
  { id: 'review', index: '04', label: 'VERIFY & EXPORT', shortLabel: 'EXPORT' },
] as const;

const STAGE_ORDER: Record<AppStage, number> = {
  input: 0,
  calibrate: 1,
  processing: 2,
  review: 3,
};

interface StepRailProps {
  currentStage: AppStage;
  onSelectStage?: (stage: AppStage) => void;
}

export function StepRail({ currentStage, onSelectStage }: StepRailProps) {
  const currentIdx = STAGE_ORDER[currentStage];

  return (
    <nav
      aria-label="Anonymization workflow steps"
      className="border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]"
    >
      <div className="mx-auto max-w-[1400px] px-4 sm:px-6 lg:px-8">
        <ol className="grid grid-cols-4 divide-x divide-[var(--border-hairline)] border-x border-[var(--border-hairline)]">
          {STEPS.map((step, idx) => {
            const isActive = step.id === currentStage;
            const isCompleted = idx < currentIdx;
            // Allow jumping back to Input or Calibrate when not actively processing
            const canNavigate =
              Boolean(onSelectStage) &&
              currentStage !== 'processing' &&
              isCompleted &&
              (step.id === 'input' || step.id === 'calibrate');

            return (
              <li key={step.id} className="relative">
                <button
                  type="button"
                  disabled={!canNavigate}
                  onClick={() => {
                    if (canNavigate && onSelectStage) {
                      onSelectStage(step.id);
                    }
                  }}
                  aria-current={isActive ? 'step' : undefined}
                  className={`flex w-full items-center justify-between gap-2 px-2.5 py-2.5 text-left transition-colors sm:px-4 sm:py-3 ${
                    canNavigate
                      ? 'cursor-pointer hover:bg-[var(--bg-subtle)]'
                      : 'cursor-default'
                  }`}
                >
                  <div className="flex items-baseline gap-1.5 overflow-hidden sm:gap-2.5">
                    <span
                      className="font-mono-tech text-[11px] font-bold tracking-[0.06em]"
                      style={{
                        color: isActive
                          ? 'var(--accent-signal)'
                          : isCompleted
                            ? 'var(--accent-ok)'
                            : 'var(--ink-secondary)',
                      }}
                    >
                      {step.index}
                    </span>
                    <span
                      className={`font-mono-tech truncate text-[10px] font-semibold tracking-[0.1em] sm:text-xs ${
                        isActive
                          ? 'text-[var(--ink-primary)]'
                          : isCompleted
                            ? 'text-[var(--ink-primary)] opacity-80'
                            : 'text-[var(--ink-secondary)] opacity-60'
                      }`}
                    >
                      <span className="hidden sm:inline">{step.label}</span>
                      <span className="sm:hidden">{step.shortLabel}</span>
                    </span>
                  </div>

                  {isCompleted && (
                    <span
                      className="hidden h-4 w-4 shrink-0 items-center justify-center rounded-full sm:inline-flex"
                      style={{
                        backgroundColor: 'var(--accent-ok-soft)',
                        color: 'var(--accent-ok)',
                      }}
                      aria-hidden="true"
                    >
                      <Check className="h-2.5 w-2.5 stroke-[3]" />
                    </span>
                  )}
                </button>

                {isActive && (
                  <motion.div
                    layoutId="active-step-bar"
                    transition={SPRING_SNAPPY}
                    className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2.5px]"
                    style={{ backgroundColor: 'var(--accent-signal)' }}
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </nav>
  );
}
