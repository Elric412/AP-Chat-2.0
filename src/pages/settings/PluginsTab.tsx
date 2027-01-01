import React from 'react';
import { PluginCenter } from '../../components/plugins/PluginCenter';
import { ApxFabric } from '../../components/plugins/ApxFabric';
import styles from '../SettingsPage.module.css';

export function PluginsTab() {
  return (
    <div className={styles.section}>
      <PluginCenter initialTab="installed" />
      <ApxFabric />
    </div>
  );
}
