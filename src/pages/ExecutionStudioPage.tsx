import { RunsWorkspace } from '../components/studio/RunsWorkspace';
import workspaceStyles from './WorkspacePage.module.css';

export function ExecutionStudioPage(): JSX.Element {
  return (
    <main className={workspaceStyles.page}>
      <div className={workspaceStyles.inner}>
        <RunsWorkspace />
      </div>
    </main>
  );
}

export default ExecutionStudioPage;
