import { useMemo } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, ChevronRight, Menu, Search } from 'lucide-react';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import { EASE_OUT, canHover, getAnimSpeedProfile, tapSubtle } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import { OBSERVATORY_LENSES, resolveLensFromParam } from '../apni/apni-types';
import styles from './WorkspaceHeader.module.css';

interface CrumbMeta {
  destination: string;
  destinationPath: string;
  section?: string;
}

function resolveBreadcrumbs(pathname: string): CrumbMeta {
  if (pathname.startsWith('/studio/projects') || pathname.startsWith('/projects')) {
    return { destination: 'Studio', destinationPath: '/studio/projects', section: 'Projects' };
  }
  if (pathname.startsWith('/studio/runs')) {
    return { destination: 'Studio', destinationPath: '/studio/projects', section: 'Runs' };
  }
  if (pathname.startsWith('/studio/research') || pathname.startsWith('/research')) {
    return { destination: 'Studio', destinationPath: '/studio/projects', section: 'Research' };
  }
  if (pathname.startsWith('/studio/artifacts')) {
    return { destination: 'Studio', destinationPath: '/studio/projects', section: 'Artifacts' };
  }
  if (pathname.startsWith('/studio')) {
    return { destination: 'Studio', destinationPath: '/studio/projects', section: 'Runs' };
  }
  if (pathname.startsWith('/work/jobs') || pathname.startsWith('/jobs')) {
    return { destination: 'Work', destinationPath: '/work', section: 'Jobs' };
  }
  if (pathname.startsWith('/work/commitments') || pathname.startsWith('/commitments')) {
    return { destination: 'Work', destinationPath: '/work', section: 'Commitments' };
  }
  if (pathname.startsWith('/work')) {
    return { destination: 'Work', destinationPath: '/work', section: 'Overview' };
  }
  if (pathname.startsWith('/intelligence')) {
    const segment = pathname.slice('/intelligence'.length).replace(/^\//, '').split('/')[0];
    const sectionMap: Readonly<Record<string, string>> = {
      overview: 'Overview',
      missions: 'Missions',
      environment: 'Environment',
      stewards: 'Environment',
      capabilities: 'Capabilities',
      registry: 'Capabilities',
      evolution: 'Evolution',
      server: 'Overview',
    };
    return {
      destination: 'Intelligence',
      destinationPath: '/intelligence',
      section: sectionMap[segment] ?? 'Overview',
    };
  }
  if (pathname.startsWith('/apni')) {
    const segment = pathname.slice('/apni'.length).replace(/^\//, '').split('/')[0];
    const lens = resolveLensFromParam(segment);
    const meta = OBSERVATORY_LENSES.find((item) => item.id === lens);
    return { destination: 'APNI-X', destinationPath: '/apni', section: meta?.shortLabel ?? 'Overview' };
  }
  if (pathname.startsWith('/extensions/plugins') || pathname.startsWith('/plugins')) {
    return { destination: 'Extensions', destinationPath: '/extensions/skills', section: 'Plugins' };
  }
  return { destination: 'Extensions', destinationPath: '/extensions/skills', section: 'Skills' };
}

interface WorkspaceHeaderProps {
  onOpenCommandPalette?: () => void;
}

export function WorkspaceHeader({ onOpenCommandPalette }: WorkspaceHeaderProps): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const isMobile = useMediaQuery('(max-width: 768px)');
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const swapEnterSec = isInstant ? 0.001 : Math.min(0.18, profile.enterMs / 1000);
  const swapExitSec = isInstant ? 0.001 : Math.min(0.11, profile.exitMs / 1000);
  const hoverCapable = canHover();
  const hoverLift = hoverCapable && !isInstant
    ? { y: -1, transition: { duration: 0.14, ease: EASE_OUT } }
    : undefined;

  const crumb = useMemo(() => resolveBreadcrumbs(location.pathname), [location.pathname]);

  const handleBackToChat = () => {
    soundManager.play('ui.click');
    if (activeConversationId) {
      navigate(`/chat/${activeConversationId}`);
    } else {
      navigate('/');
    }
  };

  return (
    <header className={styles.header} data-glass-surface>
      <div className={styles.leftZone}>
        <AnimatePresence initial={false}>
          {isMobile && !sidebarOpen && (
            <motion.button
              type="button"
              className={`${styles.menuBtn} t-tap`}
              onClick={() => setSidebarOpen(true)}
              aria-label="Open sidebar"
              initial={isInstant ? { opacity: 0 } : { opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1, transition: { duration: swapEnterSec, ease: profile.easeOut } }}
              exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, scale: 0.92, transition: { duration: swapExitSec, ease: profile.easeOut } }}
              whileTap={isInstant ? undefined : tapSubtle}
            >
              <Menu size={18} aria-hidden="true" />
            </motion.button>
          )}
        </AnimatePresence>

        <nav className={styles.breadcrumbs} aria-label="Destination breadcrumb">
          <div className={styles.crumbSlot}>
            <AnimatePresence mode="sync" initial={false}>
              <motion.span
                key={crumb.destination}
                className={styles.crumbSwapLayer}
                initial={isInstant ? { opacity: 1 } : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0, transition: { duration: swapEnterSec, ease: profile.easeOut } }}
                exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, y: -3, transition: { duration: swapExitSec, ease: profile.easeOut } }}
              >
                <Link to={crumb.destinationPath} className={styles.crumbRoot}>
                  {crumb.destination}
                </Link>
              </motion.span>
            </AnimatePresence>
          </div>
          {crumb.section && (
            <>
              <ChevronRight size={13} className={styles.crumbSep} aria-hidden="true" />
              <div className={styles.crumbSlot}>
                <AnimatePresence mode="sync" initial={false}>
                  <motion.span
                    key={`${crumb.destination}:${crumb.section}`}
                    className={`${styles.crumbSwapLayer} ${styles.crumbSection}`}
                    initial={isInstant ? { opacity: 1 } : { opacity: 0, x: 5 }}
                    animate={{ opacity: 1, x: 0, transition: { duration: swapEnterSec, ease: profile.easeOut } }}
                    exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, x: -4, transition: { duration: swapExitSec, ease: profile.easeOut } }}
                  >
                    {crumb.section}
                  </motion.span>
                </AnimatePresence>
              </div>
            </>
          )}
        </nav>
      </div>

      <div className={styles.rightZone}>
        {onOpenCommandPalette && (
          <motion.button
            type="button"
            className={`${styles.searchBtn} t-tap`}
            onClick={() => {
              soundManager.play('ui.click');
              onOpenCommandPalette();
            }}
            aria-label="Search workspace"
            title="Command palette (Cmd+K)"
            whileHover={hoverLift}
            whileTap={isInstant ? undefined : tapSubtle}
          >
            <Search size={14} aria-hidden="true" />
            <span className={styles.searchBtnLabel}>Quick jump</span>
            <kbd className={styles.kbd}>⌘K</kbd>
          </motion.button>
        )}

        <motion.button
          type="button"
          className={`${styles.chatBtn} t-tap`}
          onClick={handleBackToChat}
          whileHover={hoverLift}
          whileTap={isInstant ? undefined : tapSubtle}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Chat</span>
        </motion.button>
      </div>
    </header>
  );
}
