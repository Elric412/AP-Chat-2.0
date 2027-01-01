import type { ReactNode } from 'react';
import { motion, useIsPresent, type Variants } from 'framer-motion';

interface TabSlidePanelProps {
  direction: 1 | -1;
  variants: Variants;
  className?: string;
  children: ReactNode;
}

export function TabSlidePanel({
  direction,
  variants,
  className,
  children,
}: TabSlidePanelProps): JSX.Element {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};

  return (
    <motion.div
      custom={direction}
      variants={variants}
      initial="initial"
      animate="animate"
      exit="exit"
      className={className}
      aria-hidden={!isPresent || undefined}
      style={{
        pointerEvents: isPresent ? 'auto' : 'none',
        zIndex: isPresent ? 1 : 0,
      }}
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
}
