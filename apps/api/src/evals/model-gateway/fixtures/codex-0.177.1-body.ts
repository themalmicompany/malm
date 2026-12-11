// Captured from the pinned Codex 0.177.1 (apps/evals codexVersion) posting to a
// fake /v1/responses server with the Malm provider config (wire_api responses,
// web_search disabled, OPENAI_API_KEY=sk-fake). Long strings are cut to 160
// characters and the session id is zeroed; keys, types and shapes are as sent.
// It carries the client-executed `tool_search` tool.
export const codex0177FirstBody = {
  model: 'gpt-5.5',
  stream: true,
  input: [
    {
      type: 'message',
      id: 'msg_aead2f68-0fad-560d-82fc-26ae59fa7047',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: 'You are Codex, a coding agent based on GPT-5. You and the user share one workspace, and your job is to collaborate with them until their goal is genuinely handl…',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a26509-a155-7f31-8a26-35b8a06eefe6',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: '<skills_instructions>\n## Skills\nA skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be us…',
        },
        {
          type: 'input_text',
          text: '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `read-only`: The sandbox only permits reading fil…',
        },
        {
          type: 'input_text',
          text: '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n- multi_agent_v1: Tools for spawning and managi…',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a26509-a155-7f31-8a26-35c96a296894',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '<environment_context>\n  <cwd>/private/tmp/p302r2/capture/work-toolsearch</cwd>\n  <shell>zsh</shell>\n  <current_date>2026-12-11</current_date>\n  <timezone>Europe…',
        },
      ],
    },
    {
      type: 'message',
      id: 'msg_01a26509-a166-7261-97dc-eb24bf054048',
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
            description: 'Request login-shell startup. Omit to inherit.',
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
      type: 'custom',
      name: 'apply_patch',
      description:
        'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.',
      format: {
        type: 'grammar',
        syntax: 'lark',
        definition:
          'start: begin_patch hunk+ end_patch\nbegin_patch: "*** Begin Patch" LF\nend_patch: "*** End Patch" LF?\n\nhunk: add_hunk | delete_hunk | update_hunk\nadd_hunk: "*** A…',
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
      name: 'list_agent_models',
      description:
        'List currently available spawn_agent models, descriptions, supported reasoning efforts, defaults, and any selectable service tiers. No arguments.',
      strict: false,
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      type: 'tool_search',
      execution: 'client',
      description:
        '# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nSome of the tools may not have been provid…',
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
    root_turn_id: '01a26509-a0e2-70b3-b4c8-2f220106ba1e',
    'x-codex-installation-id': 'dc17046c-9b5b-4bf4-9a91-c995f140d5d3',
    session_id: '00000000-0000-4000-8000-000000000000',
    'x-codex-turn-metadata':
      '{"installation_id":"dc17046c-9b5b-4bf4-9a91-c995f140d5d3","session_id":"00000000-0000-4000-8000-000000000000","thread_id":"00000000-0000-4000-8000-000000000000"…',
    'x-codex-window-id': '00000000-0000-4000-8000-000000000000:0',
    turn_id: '01a26509-a0e2-70b3-b4c8-2f220106ba1e',
    thread_id: '00000000-0000-4000-8000-000000000000',
  },
};
