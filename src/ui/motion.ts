import type { Transition, Variants } from 'motion/react';

/** Snappy iOS spring for segmented thumbs, switches, and tactile detents */
export const SPRING_SNAPPY: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.9,
};

/** Fluid spring for stage transitions, layout morphs, and progress fills */
export const SPRING_FLUID: Transition = {
  type: 'spring',
  stiffness: 280,
  damping: 28,
  mass: 1.0,
};

/** Magnetic spring for drag-and-drop expansion */
export const SPRING_DROPZONE: Transition = {
  type: 'spring',
  stiffness: 320,
  damping: 24,
  mass: 0.85,
};

/** Stage transition variants (paired with <MotionConfig reducedMotion="user">) */
export const stageVariants: Variants = {
  initial: {
    opacity: 0,
    y: 12,
  },
  animate: {
    opacity: 1,
    y: 0,
    transition: SPRING_FLUID,
  },
  exit: {
    opacity: 0,
    y: -8,
    transition: { duration: 0.16, ease: 'easeOut' },
  },
};

export const modalBackdropVariants: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.18 } },
  exit: { opacity: 0, transition: { duration: 0.14 } },
};

export const modalDialogVariants: Variants = {
  initial: { opacity: 0, scale: 0.97, y: 14 },
  animate: { opacity: 1, scale: 1, y: 0, transition: SPRING_FLUID },
  exit: { opacity: 0, scale: 0.98, y: 8, transition: { duration: 0.14 } },
};
