import { useSearchParams } from 'react-router-dom';
import { PluginCenter } from '../plugins/PluginCenter';
import { ApxFabric } from '../plugins/ApxFabric';
import styles from './PluginsWorkspace.module.css';

export function PluginsWorkspace(): JSX.Element {
  const [searchParams] = useSearchParams();
  const hasPanelParam = searchParams.has('panel');

  return (
    <div className={styles.workspace}>
      <PluginCenter initialTab={hasPanelParam ? 'workspace' : 'discover'} />
      <section className={styles.fabricSection} aria-label="Capability fabric">
        <ApxFabric />
      </section>
    </div>
  );
}
