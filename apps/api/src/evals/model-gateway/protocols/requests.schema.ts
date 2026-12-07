import { z } from 'zod';
const text = z
  .object({
    type: z.enum(['text', 'input_text', 'output_text']),
    text: z.string(),
    annotations: z.array(z.json()).max(0).optional(),
  })
  .strict();
const call = z
  .object({
    id: z.string(),
    type: z.literal('function'),
    function: z.object({ name: z.string(), arguments: z.string() }).strict(),
  })
  .strict();
const fn = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.json()),
    strict: z.boolean().nullish(),
  })
  .strict();
export const chatRequestSchema = z
  .object({
    model: z.string().min(1),
    stream: z.boolean().default(false),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
            content: z
              .union([z.string(), z.array(text)])
              .nullable()
              .optional(),
            name: z.string().optional(),
            tool_call_id: z.string().optional(),
            tool_calls: z.array(call).max(128).optional(),
            reasoning_content: z.string().nullable().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
    max_tokens: z.number().int().min(1).max(65536).optional(),
    max_completion_tokens: z.number().int().min(1).max(65536).optional(),
    tools: z
      .array(z.object({ type: z.literal('function'), function: fn }).strict())
      .max(128)
      .optional(),
    tool_choice: z
      .union([
        z.enum(['auto', 'none', 'required']),
        z
          .object({
            type: z.literal('function'),
            function: z.object({ name: z.string() }).strict(),
          })
          .strict(),
      ])
      .optional(),
    parallel_tool_calls: z.boolean().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stream_options: z.object({ include_usage: z.boolean() }).strict().optional(),
    thinking: z
      .object({ type: z.enum(['enabled', 'disabled']) })
      .strict()
      .optional(),
    reasoning_effort: z
      .enum(['none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'])
      .optional(),
    response_format: z
      .object({ type: z.literal('json_object') })
      .strict()
      .optional(),
    stop: z.union([z.string(), z.array(z.string()).max(16)]).optional(),
    seed: z.number().int().optional(),
    user: z.string().max(512).optional(),
  })
  .strict();
const message = z
  .object({
    type: z.literal('message').optional(),
    role: z.enum(['system', 'developer', 'user', 'assistant']),
    content: z.union([z.string(), z.array(text.extend({ logprobs: z.tuple([]).optional() }))]),
    id: z.string().optional(),
    status: z.string().optional(),
    phase: z.enum(['commentary', 'final_answer']).optional(),
  })
  .strict();
const functionCall = z
  .object({
    type: z.literal('function_call'),
    namespace: z.string().optional(),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
    id: z.string().optional(),
    status: z.string().optional(),
  })
  .strict();
const functionOutput = z
  .object({
    type: z.literal('function_call_output'),
    call_id: z.string(),
    output: z.union([
      z.string(),
      z.array(z.object({ type: z.literal('input_text'), text: z.string() }).strict()),
    ]),
    id: z.string().optional(),
    status: z.string().optional(),
  })
  .strict();
const reasoning = z
  .object({
    type: z.literal('reasoning'),
    id: z.string().optional(),
    encrypted_content: z.string().nullable().optional(),
    summary: z
      .array(z.object({ type: z.literal('summary_text'), text: z.string() }).strict())
      .optional(),
    content: z.array(z.json()).max(0).optional(),
    status: z.string().optional(),
  })
  .strict();
const customTool = z
  .object({
    type: z.literal('custom'),
    name: z.string().min(1),
    description: z.string().optional(),
    format: z
      .union([
        z.object({ type: z.literal('text') }).strict(),
        z
          .object({
            type: z.literal('grammar'),
            syntax: z.enum(['lark', 'regex']),
            definition: z.string(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();
const responseTool = z.union([
  fn.extend({ type: z.literal('function'), defer_loading: z.boolean().optional() }),
  customTool,
]);
// Client-executed tool discovery: Codex runs the search itself. Server-executed
// (provider-hosted) search stays rejected because `execution` must be 'client'.
const toolSearchTool = z
  .object({
    type: z.literal('tool_search'),
    execution: z.literal('client'),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.json()),
  })
  .strict();
const namespaceTool = z
  .object({
    type: z.literal('namespace'),
    name: z.string().min(1),
    description: z.string().optional(),
    tools: z.array(responseTool).min(1).max(128),
  })
  .strict();
const toolSearchCall = z
  .object({
    type: z.literal('tool_search_call'),
    call_id: z.string(),
    execution: z.literal('client'),
    arguments: z.record(z.string(), z.json()),
    id: z.string().optional(),
    status: z.string().optional(),
  })
  .strict();
const toolSearchOutput = z
  .object({
    type: z.literal('tool_search_output'),
    call_id: z.string(),
    execution: z.literal('client'),
    tools: z.array(z.union([responseTool, namespaceTool])).max(128),
    id: z.string().optional(),
    status: z.string().optional(),
  })
  .strict();
const additionalTools = z
  .object({
    type: z.literal('additional_tools'),
    id: z.string().optional(),
    role: z.literal('developer'),
    tools: z
      .array(z.union([responseTool, namespaceTool]))
      .min(1)
      .max(128),
  })
  .strict();
const customCall = z
  .object({
    type: z.literal('custom_tool_call'),
    call_id: z.string(),
    name: z.string(),
    input: z.string(),
    id: z.string().optional(),
    namespace: z.string().optional(),
    status: z.string().optional(),
  })
  .strict();
const customOutput = functionOutput.extend({ type: z.literal('custom_tool_call_output') });
export const responsesRequestSchema = z
  .object({
    model: z.string().min(1),
    stream: z.boolean().default(false),
    store: z.literal(false).default(false),
    input: z.union([
      z.string(),
      z
        .array(
          z.union([
            message,
            functionCall,
            functionOutput,
            customCall,
            customOutput,
            reasoning,
            additionalTools,
            toolSearchCall,
            toolSearchOutput,
          ]),
        )
        .min(1)
        .max(1000),
    ]),
    instructions: z.string().nullable().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    tools: z
      .array(z.union([responseTool, namespaceTool, toolSearchTool]))
      .max(128)
      .optional(),
    tool_choice: z
      .union([
        z.enum(['auto', 'none', 'required']),
        z.object({ type: z.literal('function'), name: z.string() }).strict(),
      ])
      .optional(),
    parallel_tool_calls: z.boolean().optional(),
    include: z.array(z.literal('reasoning.encrypted_content')).max(1).optional(),
    reasoning: z
      .object({
        effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
        summary: z.enum(['auto', 'concise', 'detailed']).optional(),
        context: z.literal('all_turns').optional(),
      })
      .strict()
      .optional(),
    text: z
      .object({
        verbosity: z.enum(['low', 'medium', 'high']).optional(),
        format: z
          .union([
            z.object({ type: z.literal('text') }).strict(),
            z
              .object({
                type: z.literal('json_schema'),
                name: z.string(),
                schema: z.record(z.string(), z.json()),
                strict: z.boolean().optional(),
                description: z.string().optional(),
              })
              .strict(),
          ])
          .optional(),
      })
      .strict()
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    truncation: z.literal('disabled').optional(),
    prompt_cache_key: z.string().max(512).optional(),
    service_tier: z.enum(['auto', 'default']).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    client_metadata: z.record(z.string().max(128), z.string().max(4096)).optional(),
  })
  .strict();
