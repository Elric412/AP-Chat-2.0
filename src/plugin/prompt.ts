/**
 * Prompt projection for installed plugins.
 *
 * Kept out of the static prompt so a workspace with no plugins pays nothing:
 * the extension contract and the authoring instructions appear only when they
 * describe something real or the run can act on them.
 */

import { pluginPromptFragments, pluginToolRefs } from './runtime';

export function pluginContextBlock(options: { agentMode?: boolean } = {}): string {
  // Skills are already in the run's skill catalog; repeating them here would
  // pay twice for the same names.
  const fragments = pluginPromptFragments(options.agentMode ? 'agent' : 'chat');
  const tools = pluginToolRefs();
  const hasPlugins = fragments.length > 0 || tools.length > 0;

  if (!hasPlugins && !options.agentMode) return '';

  const sections: string[] = [];

  if (hasPlugins) {
    sections.push('## Workspace plugins');
    if (tools.length > 0) {
      sections.push(
        `Plugin tools: ${tools.map((ref) => ref.tool.name).join(', ')}. Call them like any other tool; their schemas are in your tool list.`,
      );
    }
    if (fragments.length > 0) sections.push(fragments.join('\n'));
  }

  if (options.agentMode) {
    sections.push(
      [
        '## Extending this workspace',
        'You can add declarative plugins to the user\'s workspace with create_plugin: it takes one manifest',
        '({ id, name, description, contributions: { tools, skills, commands, panels, prompt } }) and installs it.',
        'Tools are either composite (steps that call existing tools, with {{input.x}} / {{steps.N.output}} templates)',
        'or http (one HTTPS GET/POST). Never claim a plugin is installed without calling the tool and reporting its result.',
        'Use manage_plugins to list, install from the catalog, enable, disable or remove plugins.',
      ].join('\n'),
    );
  }

  return `\n\n${sections.join('\n\n')}`;
}
