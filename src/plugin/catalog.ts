/**
 * Built-in plugin catalog.
 *
 * Every entry is a complete manifest that installs with no network access and
 * contributes real behaviour. The catalog is data, so adding a plugin doesn't
 * touch the runtime, and the same validator that guards chat-authored plugins
 * guards these.
 */

import type { WorkspacePlugin } from './types';

export const PLUGIN_CATALOG: readonly WorkspacePlugin[] = [
  {
    id: 'research-brief',
    name: 'Research Brief',
    version: '1.0.0',
    description: 'Turns a question into a cited brief: search, then one structured answer with sources and open questions.',
    author: 'Workspace',
    icon: '🔎',
    category: 'research',
    tags: ['research', 'search', 'citations'],
    contributions: {
      tools: [
        {
          kind: 'composite',
          name: 'research_brief',
          description:
            'Research one question on the web and return a brief with the evidence and the gaps. Use when the user wants a cited overview rather than raw search results.',
          inputSchema: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The question to research.' },
              angle: { type: 'string', description: 'Optional focus: comparison, risks, timeline, or market.' },
            },
            required: ['question'],
          },
          steps: [
            {
              tool: 'web_search',
              arguments: { query: '{{input.question}}' },
            },
          ],
          output:
            '## Brief\n\n**Question:** {{input.question}}\n\n### Evidence\n{{steps.0.output}}\n\n### Next\nCheck the primary sources above before acting on any number.',
        },
      ],
      skills: [
        {
          name: 'Research brief',
          description: 'Structured, source-first research summaries with explicit gaps.',
          category: 'analysis',
          tags: ['research', 'writing'],
          instructions:
            'When producing a research brief: lead with the answer in one sentence, list evidence with sources, separate confirmed facts from inference, and end with open questions and what to verify next. Never invent a citation.',
        },
      ],
      commands: [
        {
          id: 'open-research',
          label: 'Open research projects',
          description: 'Jump to saved research runs.',
          keywords: ['research', 'projects', 'runs'],
          action: { type: 'navigate', to: '/research' },
        },
      ],
      panels: [
        {
          id: 'brief-standards',
          title: 'Brief standards',
          description: 'The house rules the Research Brief skill applies.',
          icon: '📐',
          sections: [
            {
              title: 'Every brief contains',
              body:
                '- One-sentence answer\n- Evidence with sources\n- Confidence and what would change it\n- Open questions',
            },
            {
              stats: [
                { label: 'Max sources per claim', value: '2' },
                { label: 'Required gap section', value: 'yes' },
              ],
            },
          ],
        },
      ],
      prompt: [
        {
          id: 'brief-default',
          when: 'always',
          text: 'When the user asks for research, prefer the research brief structure: answer first, evidence with sources, then open questions.',
        },
      ],
    },
  },
  {
    id: 'json-endpoint',
    name: 'JSON Endpoint',
    version: '1.0.0',
    description: 'Adds a fetch_json tool for public HTTPS JSON APIs, with the endpoint documented in the manifest.',
    author: 'Workspace',
    icon: '🔗',
    category: 'developer',
    tags: ['api', 'http', 'json'],
    contributions: {
      tools: [
        {
          kind: 'http',
          name: 'fetch_json',
          description:
            'Fetch a public HTTPS JSON endpoint and return its body. Use for documented APIs the user names; it sends one GET request and never retries.',
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'Absolute HTTPS URL to fetch.' },
            },
            required: ['url'],
          },
          request: { method: 'GET', url: '{{input.url}}' },
        },
      ],
      skills: [
        {
          name: 'JSON API tracing',
          description: 'Inspect an HTTP response before writing code against it.',
          category: 'backend',
          tags: ['api', 'json'],
          instructions:
            'Before relying on a JSON endpoint: fetch it once, inspect the top-level shape and types, note pagination and error envelopes, then write the smallest parsing code that matches the observed payload. If authentication is required, ask the user rather than guessing.',
        },
      ],
      commands: [
        {
          id: 'endpoint-rules',
          label: 'Open JSON endpoint rules',
          keywords: ['json', 'api', 'http'],
          action: { type: 'panel', panelId: 'endpoint-rules' },
        },
      ],
      panels: [
        {
          id: 'endpoint-rules',
          title: 'Endpoint rules',
          icon: '🌐',
          sections: [
            {
              title: 'What the tool will not do',
              body:
                '- No HTTP, only HTTPS\n- One request per call\n- No credentials or custom auth headers\n- Body truncated at 20,000 characters',
            },
            {
              links: [{ label: 'Public API directory', href: 'https://github.com/public-apis/public-apis' }],
            },
          ],
        },
      ],
      prompt: [],
    },
  },
  {
    id: 'code-review',
    name: 'Code Review',
    version: '1.0.0',
    description: 'A review skill and prompt that pushes findings first, severity-ranked, with repro steps.',
    author: 'Workspace',
    icon: '🧭',
    category: 'developer',
    tags: ['review', 'code', 'quality'],
    contributions: {
      tools: [],
      skills: [
        {
          name: 'Code review',
          description: 'Findings-first review with severity, evidence and a concrete fix.',
          category: 'security',
          tags: ['review', 'bugs'],
          instructions:
            'Review code by risk, not by style. For each finding: severity (blocker/major/minor), why it matters, the exact line or behavior, and the smallest fix. Verify claims by reading the code path rather than pattern matching. Separate correctness, security, performance and taste. If nothing is wrong, say so plainly and name what you checked.',
        },
      ],
      commands: [
        {
          id: 'open-studio',
          label: 'Open execution studio',
          keywords: ['runs', 'traces', 'studio'],
          action: { type: 'navigate', to: '/studio' },
        },
        {
          id: 'review-checklist',
          label: 'Copy review checklist',
          keywords: ['review', 'checklist', 'copy'],
          action: {
            type: 'copy',
            text: 'Review: inputs validated? failure paths handled? authorization checked per object? retries idempotent? output verified before claiming success?',
          },
        },
      ],
      panels: [
        {
          id: 'review-lenses',
          title: 'Review lenses',
          icon: '🔬',
          sections: [
            {
              body: 'Correctness first, then security, then performance, then taste. A finding without a reproduction is a hunch.',
            },
            {
              stats: [
                { label: 'Severity levels', value: '3' },
                { label: 'Max findings per pass', value: '7' },
              ],
            },
          ],
        },
      ],
      prompt: [
        {
          id: 'review-order',
          when: 'agent',
          text: 'In agent mode, verify each review claim against the file contents or a command output before reporting it. Mark anything unverified as such.',
        },
      ],
    },
  },
  {
    id: 'writing-studio',
    name: 'Writing Studio',
    version: '1.0.0',
    description: 'Editing skills, tone presets and a style panel for product copy and documentation.',
    author: 'Workspace',
    icon: '✍️',
    category: 'writing',
    tags: ['writing', 'editing', 'docs'],
    contributions: {
      tools: [],
      skills: [
        {
          name: 'Plain-language editor',
          description: 'Tighten text without changing its meaning: active voice, concrete nouns, fewer clauses.',
          category: 'writing',
          tags: ['editing', 'clarity'],
          instructions:
            'Edit for meaning preservation. Cut filler, prefer active voice, replace abstractions with concrete nouns, split sentences over ~25 words, and keep the author’s terminology. Return the edited text plus a short list of the changes that altered meaning (there should be none unless the original was ambiguous).',
        },
        {
          name: 'Docs structure',
          description: 'Shape a doc around what the reader must do next.',
          category: 'writing',
          tags: ['docs', 'structure'],
          instructions:
            'A good doc answers: who is this for, what do they need to do, what will go wrong. Lead with the task, put prerequisites before steps, show a complete runnable example, and keep reference material out of the tutorial.',
        },
      ],
      commands: [
        {
          id: 'tone-check',
          label: 'Copy tone reminders',
          keywords: ['tone', 'writing', 'copy'],
          action: {
            type: 'copy',
            text: 'Tone: direct, specific, no hype. One idea per sentence. Name the actor. Say what happens next.',
          },
        },
      ],
      panels: [
        {
          id: 'style-sheet',
          title: 'Style sheet',
          icon: '🖋️',
          sections: [
            {
              title: 'House style',
              body:
                '- Sentence case headings\n- Second person for instructions\n- No exclamation marks\n- Numbers under ten spelled out\n- One term per concept',
            },
            {
              stats: [
                { label: 'Target sentence length', value: '< 25 words' },
                { label: 'Max paragraph lines', value: '5' },
              ],
            },
          ],
        },
      ],
      prompt: [
        {
          id: 'writing-default',
          when: 'always',
          text: 'When editing prose, preserve the author’s meaning and terminology. Do not add marketing adjectives they did not use.',
        },
      ],
    },
  },
  {
    id: 'data-checkpoint',
    name: 'Data Checkpoint',
    version: '1.0.0',
    description: 'A verification ritual for data work: profile first, state assumptions, report the check you actually ran.',
    author: 'Workspace',
    icon: '📊',
    category: 'data',
    tags: ['data', 'analysis', 'verification'],
    contributions: {
      tools: [
        {
          kind: 'composite',
          name: 'list_sandbox_data',
          description: 'List the files currently in the sandbox so a data task starts from what actually exists.',
          inputSchema: { type: 'object', properties: {} },
          steps: [{ tool: 'list_files', arguments: {} }],
          output: 'Sandbox files:\n{{steps.0.output}}',
        },
      ],
      skills: [
        {
          name: 'Data checkpoint',
          description: 'Profile data before analysis and prove every claim with a check.',
          category: 'data',
          tags: ['analysis', 'pandas'],
          instructions:
            'Before analysing data: list the files, read the schema, count rows and nulls, and state the grain of one row. Then answer the question with a computation whose output you can show. Every number in the answer must come from a tool result in this conversation; if a check failed, say so instead of estimating.',
        },
      ],
      commands: [
        {
          id: 'open-sandbox',
          label: 'Open sandbox files',
          keywords: ['data', 'files', 'sandbox'],
          action: { type: 'navigate', to: '/' },
        },
      ],
      panels: [
        {
          id: 'data-ritual',
          title: 'Data ritual',
          icon: '🧮',
          sections: [
            {
              title: 'Order of operations',
              body:
                '1. List files\n2. Read schema\n3. Count rows and nulls\n4. State row grain\n5. Compute\n6. Show the check',
            },
            {
              stats: [
                { label: 'Claims without a check', value: '0' },
                { label: 'Rows sampled for schema', value: '5' },
              ],
            },
          ],
        },
      ],
      prompt: [
        {
          id: 'data-provenance',
          when: 'agent',
          text: 'For data questions, never state a total, average or trend that was not produced by a tool call in this run. If the computation failed, report the failure.',
        },
      ],
    },
  },
];

export function findCatalogPlugin(id: string): WorkspacePlugin | undefined {
  return PLUGIN_CATALOG.find((plugin) => plugin.id === id);
}
