import { codex0177FirstBody } from './codex-0.177.1-body.ts';

// The next request from the same Codex 0.177.1 run, captured as in
// codex-0.177.1-body.ts: only `input` changes, adding the model's
// `tool_search_call` and Codex's `tool_search_output` (a namespace of function tools).
export const codex0177ToolSearchBody = {
  ...codex0177FirstBody,
  input: [
    ...codex0177FirstBody.input,
    {
      type: 'tool_search_call',
      id: 'tsc_1',
      call_id: 'call_ts1',
      status: 'completed',
      execution: 'client',
      arguments: {
        query: 'spawn agent',
        limit: 2,
      },
    },
    {
      type: 'tool_search_output',
      id: 'tso_01a26509-a194-7f40-a0f0-561ec5ef4d71',
      call_id: 'call_ts1',
      status: 'completed',
      execution: 'client',
      tools: [
        {
          type: 'namespace',
          name: 'multi_agent_v1',
          description: 'Tools for spawning and managing sub-agents.',
          tools: [
            {
              type: 'function',
              name: 'spawn_agent',
              description:
                '\n        \n        Spawn a sub-agent for a well-scoped task. Returns the spawned agent id plus the user-facing nickname when available. Spawned agents inherit yo…',
              strict: false,
              defer_loading: true,
              parameters: {
                type: 'object',
                properties: {
                  fork_context: {
                    type: 'boolean',
                    description:
                      'True forks the current thread history into the new agent; false or omitted starts with only the initial prompt.',
                  },
                  items: {
                    type: 'array',
                    description:
                      'Structured input items. Use this to pass explicit mentions (for example app:// connector paths).',
                    items: {
                      type: 'object',
                      properties: {
                        audio_url: {
                          type: 'string',
                          description: 'Audio data URL when type is audio.',
                        },
                        image_url: {
                          type: 'string',
                          description: 'Image URL when type is image.',
                        },
                        name: {
                          type: 'string',
                          description: 'Display name when type is skill or mention.',
                        },
                        path: {
                          type: 'string',
                          description:
                            'Path when type is local_image/local_audio/skill, or structured mention target such as app://<connector-id> or plugin://<plugin-name>@<marketplace-name> when typ…',
                        },
                        text: {
                          type: 'string',
                          description: 'Text content when type is text.',
                        },
                        type: {
                          type: 'string',
                          description:
                            'Input item type: text, image, local_image, audio, local_audio, skill, or mention.',
                        },
                      },
                      additionalProperties: false,
                    },
                  },
                  message: {
                    type: 'string',
                    description:
                      'Initial plain-text task for the new agent. Use either message or items.',
                  },
                  model: {
                    type: 'string',
                    description:
                      'Model override for the new agent. Omit unless an explicit override is needed.',
                  },
                  reasoning_effort: {
                    type: 'string',
                    description:
                      'Reasoning effort override for the new agent. Omit to inherit the parent effort.',
                  },
                },
                additionalProperties: false,
              },
            },
            {
              type: 'function',
              name: 'close_agent',
              description:
                "Close an agent and any open descendants when they are no longer needed, and return the target agent's previous status before shutdown was requested. Completed a…",
              strict: false,
              defer_loading: true,
              parameters: {
                type: 'object',
                properties: {
                  target: {
                    type: 'string',
                    description: 'Agent id to close (from spawn_agent).',
                  },
                },
                required: ['target'],
                additionalProperties: false,
              },
            },
          ],
        },
      ],
    },
  ],
};
