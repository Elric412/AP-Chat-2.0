import type { ReactNode } from 'react';
import styles from './WorkspaceHeader.module.css';

interface WorkspaceHeaderProps {
  title: string;
  description: string;
  navigation?: ReactNode;
  actions?: ReactNode;
  contextBar?: ReactNode;
}

export function WorkspaceHeader({
  title,
  description,
  navigation,
  actions,
  contextBar,
}: WorkspaceHeaderProps): JSX.Element {
  return (
    <header className={styles.header}>
      <div className={styles.topRow}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title}>{title}</h1>
          <p className={styles.description}>{description}</p>
        </div>
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
      {(navigation || contextBar) && (
        <div className={styles.subRow}>
          {navigation && <div className={styles.navSlot}>{navigation}</div>}
          {contextBar && <div className={styles.contextSlot}>{contextBar}</div>}
        </div>
      )}
    </header>
  );
}
