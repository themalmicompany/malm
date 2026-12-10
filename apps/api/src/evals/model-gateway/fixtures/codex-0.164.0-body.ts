// Captured from the pinned Codex 0.164.0 (apps/evals codexVersion) posting to a
// fake /v1/responses server with the Malm provider config (wire_api responses,
// web_search disabled, OPENAI_API_KEY=sk-fake). Long strings are cut to 160
// characters; keys, types and shapes are as sent. The first request carries the
// client-executed `tool_search` tool the gateway rejected with invalid_union on
// `tools`; the second returns the model's `tool_search_call` and Codex's
// `tool_search_output` (a namespace of function tools).
export const codex0164FirstBody = {
  model: 'gpt-5.5',
  stream: true,
  input: [
    {
      type: 'message',
      id: 'msg_8510945d-fa8f-59ad-a9c0-b5aadb610c18',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: 'You are Codex, a coding agent based on GPT-5. You and the user share one workspace, and your job is to collaborate with them until their goal is genuinely handl\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-0837-7392-91d8-285a3b32ef35',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: '<skills_instructions>\n## Skills\nA skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be us\u2026',
        },
        {
          type: 'input_text',
          text: '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `read-only`: The sandbox only permits reading fil\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-0837-7392-91d8-2868c7e2396d',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '<environment_context>\n  <cwd>/work</cwd>\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-0845-7dd3-9ce6-0630df890229',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: 'say ok',
        },
      ],
    },
  ],
  tools: [
    {
      type: 'function',
      name: 'exec_command',
      description:
        'Runs a command in a PTY, returning output or a session ID for ongoing interaction.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          cmd: {
            type: 'string',
            description: 'Shell command to execute.',
          },
          justification: {
            type: 'string',
            description: 'User-facing approval question for `require_escalated`; omit otherwise.',
          },
          login: {
            type: 'boolean',
            description:
              'True runs the shell with -l/-i semantics; false disables them. Defaults to true.',
          },
          max_output_tokens: {
            type: 'number',
            description:
              'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
          },
          prefix_rule: {
            type: 'array',
            description:
              'Reusable approval prefix for `cmd`, only with `sandbox_permissions: "require_escalated"`; for example ["git", "pull"].',
            items: {
              type: 'string',
            },
          },
          sandbox_permissions: {
            type: 'string',
            description:
              'Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution.',
            enum: ['use_default', 'require_escalated'],
          },
          shell: {
            type: 'string',
            description: "Shell binary to launch. Defaults to the user's default shell.",
          },
          tty: {
            type: 'boolean',
            description: 'True allocates a PTY for the command; false or omitted uses plain pipes.',
          },
          workdir: {
            type: 'string',
            description: 'Working directory for the command. Defaults to the turn cwd.',
          },
          yield_time_ms: {
            type: 'number',
            description:
              'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
          },
        },
        required: ['cmd'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'write_stdin',
      description:
        'Writes characters to an existing unified exec session and returns recent output.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          chars: {
            type: 'string',
            description: 'Bytes to write to stdin. Defaults to empty, which polls without writing.',
          },
          max_output_tokens: {
            type: 'number',
            description:
              'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
          },
          session_id: {
            type: 'number',
            description: 'Identifier of the running unified exec session.',
          },
          yield_time_ms: {
            type: 'number',
            description:
              'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default.',
          },
        },
        required: ['session_id'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'request_user_input',
      description:
        'Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'Questions to show the user. Prefer 1 and do not exceed 3',
            items: {
              type: 'object',
              properties: {
                header: {
                  type: 'string',
                  description: 'Short header label shown in the UI (12 or fewer chars).',
                },
                id: {
                  type: 'string',
                  description: 'Stable identifier for mapping answers (snake_case).',
                },
                options: {
                  type: 'array',
                  description:
                    'Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with "(Recommended)". Do not include an "Other" option in this lis\u2026',
                  items: {
                    type: 'object',
                    properties: {
                      description: {
                        type: 'string',
                        description: 'One short sentence explaining impact/tradeoff if selected.',
                      },
                      label: {
                        type: 'string',
                        description: 'User-facing label (1-5 words).',
                      },
                    },
                    required: ['label', 'description'],
                    additionalProperties: false,
                  },
                },
                question: {
                  type: 'string',
                  description: 'Single-sentence prompt shown to the user.',
                },
              },
              required: ['id', 'header', 'question', 'options'],
              additionalProperties: false,
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      },
    },
    {
      type: 'custom',
      name: 'apply_patch',
      description:
        'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.',
      format: {
        type: 'grammar',
        syntax: 'lark',
        definition:
          'start: begin_patch hunk+ end_patch\nbegin_patch: "*** Begin Patch" LF\nend_patch: "*** End Patch" LF?\n\nhunk: add_hunk | delete_hunk | update_hunk\nadd_hunk: "*** A\u2026',
      },
    },
    {
      type: 'function',
      name: 'view_image',
      description:
        'View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          detail: {
            type: 'string',
            description:
              'Image detail level. Defaults to `high`; use `original` to preserve exact resolution.',
            enum: ['high', 'original'],
          },
          path: {
            type: 'string',
            description: 'Local filesystem path to an image file.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'get_goal',
      description:
        'Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'create_goal',
      description:
        'Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks.\nSet token_budget only when an\u2026',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          objective: {
            type: 'string',
            description:
              'Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.',
          },
          token_budget: {
            type: 'integer',
            description:
              'Positive token budget for the new goal. Omit unless explicitly requested.',
          },
        },
        required: ['objective'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'update_goal',
      description:
        "Update the existing goal.\nSet status to `paused` only at the user's explicit request to pause this goal, never on your own initiative. Ask if unclear; a later r\u2026",
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description:
              'Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only \u2026',
            enum: ['complete', 'blocked', 'paused'],
          },
        },
        required: ['status'],
        additionalProperties: false,
      },
    },
    {
      type: 'tool_search',
      execution: 'client',
      description:
        '# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nYou have access to tools from the followin\u2026',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of tools to return. Defaults to 8.',
          },
          query: {
            type: 'string',
            description: 'Search query for deferred tools.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  ],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  reasoning: {
    effort: 'medium',
  },
  store: false,
  include: ['reasoning.encrypted_content'],
  prompt_cache_key: '00000000-0000-4000-8000-000000000000',
  text: {
    verbosity: 'low',
  },
  client_metadata: {
    'x-codex-turn-metadata':
      '{"installation_id":"95ca5717-5018-40e0-8f27-d1f034a31d42","session_id":"00000000-0000-4000-8000-000000000000","thread_id":"00000000-0000-4000-8000-000000000000"\u2026',
    'x-codex-window-id': '00000000-0000-4000-8000-000000000000:0',
    'x-codex-installation-id': '95ca5717-5018-40e0-8f27-d1f034a31d42',
    session_id: '00000000-0000-4000-8000-000000000000',
    thread_id: '00000000-0000-4000-8000-000000000000',
    turn_id: '01a25039-0803-7cb2-8c1b-794818bab755',
    root_turn_id: '01a25039-0803-7cb2-8c1b-794818bab755',
  },
};

export const codex0164ToolSearchBody = {
  model: 'gpt-5.5',
  stream: true,
  input: [
    {
      type: 'message',
      id: 'msg_5b016ae6-931a-5e4a-8ce0-c7e95af8084b',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: 'You are Codex, a coding agent based on GPT-5. You and the user share one workspace, and your job is to collaborate with them until their goal is genuinely handl\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-ff1b-7503-84c5-9249a5fe1624',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: '<skills_instructions>\n## Skills\nA skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be us\u2026',
        },
        {
          type: 'input_text',
          text: '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `read-only`: The sandbox only permits reading fil\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-ff1b-7503-84c5-92575f735372',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '<environment_context>\n  <cwd>/work</cwd>\u2026',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a25039-ff2a-7421-9d0f-b5e420a3831c',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: 'say ok',
        },
      ],
    },
    {
      type: 'tool_search_call',
      id: 'tsc_01a25039-ff74-7550-bd60-c1e196e99054',
      call_id: 'call_ts1',
      execution: 'client',
      arguments: {
        query: 'spawn agent',
        limit: 2,
      },
    },
    {
      type: 'tool_search_output',
      id: 'tso_01a25039-ff82-78a0-a25a-fb760b268e85',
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
                '\n        \n        Available model overrides (optional; inherited parent model is preferred):\n- `gpt-6.1-sol`: Latest workhorse model for coding and everyday wor\u2026',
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
                            'Path when type is local_image/local_audio/skill, or structured mention target such as app://<connector-id> or plugin://<plugin-name>@<marketplace-name> when typ\u2026',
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
              name: 'resume_agent',
              description:
                'Resume a previously closed agent by id so it can receive send_input and wait_agent calls.',
              strict: false,
              defer_loading: true,
              parameters: {
                type: 'object',
                properties: {
                  id: {
                    type: 'string',
                    description: 'Agent id to resume.',
                  },
                },
                required: ['id'],
                additionalProperties: false,
              },
            },
          ],
        },
      ],
    },
  ],
  tools: [
    {
      type: 'function',
      name: 'exec_command',
      description:
        'Runs a command in a PTY, returning output or a session ID for ongoing interaction.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          cmd: {
            type: 'string',
            description: 'Shell command to execute.',
          },
          justification: {
            type: 'string',
            description: 'User-facing approval question for `require_escalated`; omit otherwise.',
          },
          login: {
            type: 'boolean',
            description:
              'True runs the shell with -l/-i semantics; false disables them. Defaults to true.',
          },
          max_output_tokens: {
            type: 'number',
            description:
              'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
          },
          prefix_rule: {
            type: 'array',
            description:
              'Reusable approval prefix for `cmd`, only with `sandbox_permissions: "require_escalated"`; for example ["git", "pull"].',
            items: {
              type: 'string',
            },
          },
          sandbox_permissions: {
            type: 'string',
            description:
              'Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution.',
            enum: ['use_default', 'require_escalated'],
          },
          shell: {
            type: 'string',
            description: "Shell binary to launch. Defaults to the user's default shell.",
          },
          tty: {
            type: 'boolean',
            description: 'True allocates a PTY for the command; false or omitted uses plain pipes.',
          },
          workdir: {
            type: 'string',
            description: 'Working directory for the command. Defaults to the turn cwd.',
          },
          yield_time_ms: {
            type: 'number',
            description:
              'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
          },
        },
        required: ['cmd'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'write_stdin',
      description:
        'Writes characters to an existing unified exec session and returns recent output.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          chars: {
            type: 'string',
            description: 'Bytes to write to stdin. Defaults to empty, which polls without writing.',
          },
          max_output_tokens: {
            type: 'number',
            description:
              'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
          },
          session_id: {
            type: 'number',
            description: 'Identifier of the running unified exec session.',
          },
          yield_time_ms: {
            type: 'number',
            description:
              'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default.',
          },
        },
        required: ['session_id'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'request_user_input',
      description:
        'Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'Questions to show the user. Prefer 1 and do not exceed 3',
            items: {
              type: 'object',
              properties: {
                header: {
                  type: 'string',
                  description: 'Short header label shown in the UI (12 or fewer chars).',
                },
                id: {
                  type: 'string',
                  description: 'Stable identifier for mapping answers (snake_case).',
                },
                options: {
                  type: 'array',
                  description:
                    'Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with "(Recommended)". Do not include an "Other" option in this lis\u2026',
                  items: {
                    type: 'object',
                    properties: {
                      description: {
                        type: 'string',
                        description: 'One short sentence explaining impact/tradeoff if selected.',
                      },
                      label: {
                        type: 'string',
                        description: 'User-facing label (1-5 words).',
                      },
                    },
                    required: ['label', 'description'],
                    additionalProperties: false,
                  },
                },
                question: {
                  type: 'string',
                  description: 'Single-sentence prompt shown to the user.',
                },
              },
              required: ['id', 'header', 'question', 'options'],
              additionalProperties: false,
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      },
    },
    {
      type: 'custom',
      name: 'apply_patch',
      description:
        'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.',
      format: {
        type: 'grammar',
        syntax: 'lark',
        definition:
          'start: begin_patch hunk+ end_patch\nbegin_patch: "*** Begin Patch" LF\nend_patch: "*** End Patch" LF?\n\nhunk: add_hunk | delete_hunk | update_hunk\nadd_hunk: "*** A\u2026',
      },
    },
    {
      type: 'function',
      name: 'view_image',
      description:
        'View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          detail: {
            type: 'string',
            description:
              'Image detail level. Defaults to `high`; use `original` to preserve exact resolution.',
            enum: ['high', 'original'],
          },
          path: {
            type: 'string',
            description: 'Local filesystem path to an image file.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'get_goal',
      description:
        'Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'create_goal',
      description:
        'Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks.\nSet token_budget only when an\u2026',
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          objective: {
            type: 'string',
            description:
              'Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.',
          },
          token_budget: {
            type: 'integer',
            description:
              'Positive token budget for the new goal. Omit unless explicitly requested.',
          },
        },
        required: ['objective'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'update_goal',
      description:
        "Update the existing goal.\nSet status to `paused` only at the user's explicit request to pause this goal, never on your own initiative. Ask if unclear; a later r\u2026",
      strict: false,
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description:
              'Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only \u2026',
            enum: ['complete', 'blocked', 'paused'],
          },
        },
        required: ['status'],
        additionalProperties: false,
      },
    },
    {
      type: 'tool_search',
      execution: 'client',
      description:
        '# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nYou have access to tools from the followin\u2026',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of tools to return. Defaults to 8.',
          },
          query: {
            type: 'string',
            description: 'Search query for deferred tools.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  ],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  reasoning: {
    effort: 'medium',
  },
  store: false,
  include: ['reasoning.encrypted_content'],
  prompt_cache_key: '00000000-0000-4000-8000-000000000001',
  text: {
    verbosity: 'low',
  },
  client_metadata: {
    'x-codex-turn-metadata':
      '{"installation_id":"95ca5717-5018-40e0-8f27-d1f034a31d42","session_id":"00000000-0000-4000-8000-000000000001","thread_id":"00000000-0000-4000-8000-000000000001"\u2026',
    'x-codex-installation-id': '95ca5717-5018-40e0-8f27-d1f034a31d42',
    turn_id: '01a25039-fe8d-7c51-94f4-0e65f558d105',
    'x-codex-window-id': '00000000-0000-4000-8000-000000000001:0',
    root_turn_id: '01a25039-fe8d-7c51-94f4-0e65f558d105',
    thread_id: '00000000-0000-4000-8000-000000000001',
    session_id: '00000000-0000-4000-8000-000000000001',
  },
};

// Captured from Codex 0.164.0 with `web_search = "live"`: the hosted tool it
// adds to `tools`, and the `web_search_call` item it replays in `input` on the
// next turn.
export const codex0164WebSearchTool = {
  type: 'web_search',
  external_web_access: true,
  search_content_types: ['text', 'image'],
};
export const codex0164WebSearchCall = {
  type: 'web_search_call',
  id: 'ws_1',
  status: 'completed',
  action: { type: 'search', query: 'vitest toStrictEqual' },
};
