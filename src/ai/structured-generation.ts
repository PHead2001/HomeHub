import type OpenAI from 'openai';
import { z } from 'zod';
import { HomeHubAiError, normalizeAiError } from '@/ai/errors';
import { getOpenAiClient } from '@/ai/openai-client';
import { toStrictOutputSchema } from '@/ai/strict-output-schema';
import { buildUntrustedDataPrompt, HOMEHUB_AI_SYSTEM_INSTRUCTION } from '@/ai/system-instruction';
import { formatQuantity } from '@/lib/quantity';

export type ModelBackedFlowName = 'categorization' | 'categorization-batch' | 'recipe' | 'maintenance-summary' | 'maintenance-receipt' | 'overview' | 'command-parse';

/**
 * One file sent with the request (MA-30 receipts): an image as an `image_url` data URL, a PDF as a
 * `file` part. It is untrusted data like the JSON input; it never reaches the system message.
 */
export type GenerationAttachment = {
  contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
  fileName: string;
  dataBase64: string;
};
export type AiReasoningEffort = 'low' | 'medium' | 'high';

export type AiGenerationUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

export type StructuredGenerationResult<T> = {
  output: T;
  model: string;
  usage?: AiGenerationUsage;
};

export type DeterministicGenerationMetadata = {
  flowName: ModelBackedFlowName;
  model: string;
  system: string;
  taskInstruction: string;
  untrustedInput: unknown;
  reasoningEffort?: AiReasoningEffort;
};

type GenerationState = typeof globalThis & {
  __homeHubLastDeterministicGeneration?: DeterministicGenerationMetadata;
};

const generationState = globalThis as GenerationState;
export const getLastDeterministicGeneration = () => generationState.__homeHubLastDeterministicGeneration;

const deterministicModeName = 'deterministic';
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/;

const isDeterministicMode = () => {
  if (process.env.HOMEHUB_AI_TEST_MODE !== deterministicModeName) return false;

  const safe = process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true'
    && process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'demo-homehub-e2e'
    && loopbackHost.test(process.env.FIREBASE_AUTH_EMULATOR_HOST || '')
    && loopbackHost.test(process.env.FIRESTORE_EMULATOR_HOST || '')
    && process.env.NODE_ENV !== 'production';

  if (!safe) {
    throw new Error('Deterministic AI mode requires the HomeHub demo emulator environment.');
  }
  return true;
};

const getScenario = (input: unknown) => {
  const serialized = JSON.stringify(input).toLowerCase();
  const match = serialized.match(/ai-test:(success|outside-category|timeout|rate-limit|provider-error|malformed|refusal|incomplete|slow)/);
  return match?.[1] || 'success';
};

const throwDeterministicFailure = (scenario: string) => {
  if (scenario === 'timeout') throw new HomeHubAiError('timeout');
  if (scenario === 'rate-limit') throw new HomeHubAiError('rate_limited');
  if (scenario === 'provider-error') throw new HomeHubAiError('unavailable');
  if (scenario === 'refusal') throw new HomeHubAiError('refused');
  if (scenario === 'incomplete') throw new HomeHubAiError('invalid_response');
};

const deterministicOutput = (flowName: ModelBackedFlowName, input: unknown) => {
  const scenario = getScenario(input);
  throwDeterministicFailure(scenario);
  if (scenario === 'malformed') return { malformed: true };

  if (flowName === 'categorization-batch') {
    // Same choice per name as single categorization; names carrying their own
    // `ai-test:` scenario fail the whole batch through getScenario above.
    const batchInput = input as { itemNames: string[]; categories: string[] };
    return {
      results: batchInput.itemNames.map((name, index) => {
        const lower = name.toLowerCase();
        const preferred = lower.includes('milk') ? 'Dairy'
          : lower.includes('apple') ? 'Produce'
            : batchInput.categories.find(category => category !== 'Other');
        const category = scenario === 'outside-category' ? 'Not A Supplied Category'
          : preferred && batchInput.categories.includes(preferred) ? preferred : 'Other';
        return { index, category };
      }),
    };
  }

  if (flowName === 'categorization') {
    const categoryInput = input as { itemName: string; categories: string[] };
    if (scenario === 'outside-category') return { category: 'Not A Supplied Category' };
    const itemName = categoryInput.itemName.toLowerCase();
    const preferred = itemName.includes('milk') ? 'Dairy'
      : itemName.includes('apple') ? 'Produce'
        : categoryInput.categories.find(category => category !== 'Other');
    return { category: preferred && categoryInput.categories.includes(preferred) ? preferred : 'Other' };
  }

  if (flowName === 'recipe') {
    // Uses the first two supplied items (the client sends the soonest expiry first)
    // and claims one item the pantry does not have, so tests see it moved to needed.
    const recipeInput = input as { items: Array<{ name: string; quantity: number; unit: string }> };
    const [first, second] = recipeInput.items;
    const firstName = first?.name || 'Pantry ingredient';
    const secondName = second?.name || 'Kitchen staple';
    return {
      recipeTitle: `${firstName} and ${secondName} Skillet`,
      description: `A simple skillet meal built around ${firstName} and ${secondName}.`,
      ingredients: {
        used: [
          // "1 item", not "1 items" (SH3-16, the shared formatter).
          { pantryItem: firstName, line: `${formatQuantity(first?.quantity ?? 1, first?.unit ?? '')} ${firstName}`.replace(/\s+/g, ' ') },
          { pantryItem: secondName, line: `${formatQuantity(second?.quantity ?? 1, second?.unit ?? '')} ${secondName}`.replace(/\s+/g, ' ') },
          { pantryItem: 'Fresh basil', line: 'A handful of fresh basil' },
        ],
        needed: [
          { name: 'Salt', line: '1 tsp salt' },
          { name: 'Pepper', line: 'Black pepper to taste' },
          { name: 'Cooking oil', line: '2 tbsp cooking oil' },
        ],
      },
      instructions: [
        'Prepare the pantry ingredients.',
        'Cook them together in a lightly oiled skillet until heated through.',
        'Season to taste and serve.',
      ],
      prepTime: '10 minutes',
      cookTime: '15 minutes',
    };
  }

  if (flowName === 'overview') {
    return {
      headline: 'Your home at a glance',
      summary: 'Review the exact household facts below and start with the most time-sensitive items.',
      priorities: [
        {
          level: 'urgent',
          title: 'Review due work',
          explanation: 'Some supplied household facts are due or overdue.',
          sourceSection: 'maintenance',
        },
        {
          level: 'soon',
          title: 'Check your tasks',
          explanation: 'Your assigned chore facts include upcoming work.',
          sourceSection: 'chores',
        },
      ],
      sectionSummaries: {},
    };
  }

  if (flowName === 'command-parse') return deterministicCommandParse(input);

  if (flowName === 'maintenance-receipt') {
    // A fixed receipt; `ai-test:receipt-hostile` returns markup, a control character and an
    // over-long part list, so tests prove the browser shows them only as bounded text.
    if (JSON.stringify(input).includes('ai-test:receipt-hostile')) {
      return {
        cost: 42.5,
        serviceProvider: `<img src=x onerror=alert(1)>Shady${String.fromCharCode(7)} Repairs`,
        partsUsed: 'Gasket '.repeat(120),
      };
    }
    if (JSON.stringify(input).includes('ai-test:receipt-empty')) return { cost: null, serviceProvider: null, partsUsed: null };
    return { cost: 129.95, serviceProvider: 'Comfort Air Services', partsUsed: 'MERV 11 filter 16x25x1' };
  }

  const summaryInput = input as { log: string };
  const cleanLog = summaryInput.log.replace(/ai-test:[a-z-]+/gi, '').trim();
  return { summary: `Maintenance summary: ${cleanLog.slice(0, 220)}` };
};

/**
 * Emulator stand-in for the quick-add reader: a mileage reading is a maintenance
 * log for the first vehicle, "every <weekday>" is a weekly chore for a member the
 * text names; anything else is "none". It also invents a mileage the text does not
 * contain when asked (`ai-test:invented-mileage`), so tests can prove the
 * sanitizer drops it.
 */
const deterministicCommandParse = (input: unknown) => {
  const command = input as {
    text: string;
    allowedKinds: string[];
    members: Array<{ ref: string; name: string }>;
    vehicles: Array<{ ref: string; name: string }>;
  };
  const text = command.text.toLowerCase();
  const reading = text.replace(/(\d),(?=\d{3})/g, '$1').match(/\b(\d{4,7})\b/);
  if (command.allowedKinds.includes('maintenance') && (reading || text.includes('ai-test:invented-mileage'))) {
    return {
      kind: 'maintenance',
      maintenance: {
        title: text.includes('oil') ? 'Oil change' : 'Maintenance',
        mileage: text.includes('ai-test:invented-mileage') ? 123_456 : Number(reading![1]),
        vehicleRef: command.vehicles[0]?.ref ?? null,
      },
      chore: null,
      shopping: null,
      feeding: null,
    };
  }
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const day = days.findIndex((name) => text.includes(name));
  if (command.allowedKinds.includes('chore') && day >= 0) {
    const member = command.members.find((candidate) => text.includes(candidate.name.split(' ')[0].toLowerCase()));
    const task = text.includes('recycling') ? 'Recycling' : text.includes('trash') ? 'Trash' : 'Chore';
    return {
      kind: 'chore',
      chore: {
        task,
        dueDate: null,
        repeat: { frequency: 'weekly', dayOfWeek: day, dayOfMonth: null },
        assigneeRef: member?.ref ?? 'm99',
        roomRef: null,
      },
      maintenance: null,
      shopping: null,
      feeding: null,
    };
  }
  return { kind: 'none', chore: null, maintenance: null, shopping: null, feeding: null };
};

const withTimeout = async <T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number) => {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    return await work(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new HomeHubAiError('timeout', { cause: error });
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

/**
 * Reads the JSON payload of a structured-output completion. A refusal or a
 * content-filter stop is `refused`; a missing, truncated (`finish_reason:
 * 'length'`) or unparseable payload is `invalid_response`.
 */
export const readCompletionOutput = (completion: OpenAI.Chat.Completions.ChatCompletion): unknown => {
  const choice = completion.choices[0];
  if (!choice) throw new HomeHubAiError('invalid_response');
  if (choice.message.refusal || choice.finish_reason === 'content_filter') throw new HomeHubAiError('refused');
  if (choice.finish_reason !== 'stop' || !choice.message.content) throw new HomeHubAiError('invalid_response');
  try {
    return JSON.parse(choice.message.content);
  } catch (error) {
    throw new HomeHubAiError('invalid_response', { cause: error });
  }
};

export const toUsage = (usage: OpenAI.Completions.CompletionUsage | undefined): AiGenerationUsage | undefined => usage
  ? { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens }
  : undefined;

export const generateStructured = async <Schema extends z.ZodType>({
  flowName,
  input,
  model,
  outputSchema,
  taskInstruction,
  timeoutMs,
  maxOutputTokens,
  reasoningEffort,
  attachment,
}: {
  flowName: ModelBackedFlowName;
  input: unknown;
  model: string;
  outputSchema: Schema;
  taskInstruction: string;
  timeoutMs: number;
  maxOutputTokens: number;
  reasoningEffort?: AiReasoningEffort;
  /** A file the model reads with the input (receipts). */
  attachment?: GenerationAttachment;
}): Promise<StructuredGenerationResult<z.output<Schema>>> => {
  const startedAt = Date.now();
  let outcome = 'success';

  try {
    // Converted (and cached) in every mode so deterministic runs also exercise the wire schema.
    const strictSchema = toStrictOutputSchema(outputSchema);
    if (isDeterministicMode()) {
      generationState.__homeHubLastDeterministicGeneration = {
        flowName,
        model,
        system: HOMEHUB_AI_SYSTEM_INSTRUCTION,
        taskInstruction,
        untrustedInput: input,
        reasoningEffort,
      };
      // `ai-test:slow` answers after 3 s, so tests can change or clear a receipt meanwhile.
      if (getScenario(input) === 'slow') await new Promise(resolve => setTimeout(resolve, 3_000));
      const output = outputSchema.parse(strictSchema.decode(deterministicOutput(flowName, input)));
      return { output, model: `deterministic/${model}` };
    }
    const client = getOpenAiClient();
    if (!client) throw new HomeHubAiError('configuration');

    const completion = await withTimeout(signal => client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: HOMEHUB_AI_SYSTEM_INSTRUCTION },
        {
          role: 'user',
          content: attachment
            ? [
              { type: 'text', text: buildUntrustedDataPrompt(taskInstruction, input) },
              attachment.contentType === 'application/pdf'
                ? { type: 'file', file: { filename: attachment.fileName, file_data: `data:application/pdf;base64,${attachment.dataBase64}` } }
                : { type: 'image_url', image_url: { url: `data:${attachment.contentType};base64,${attachment.dataBase64}`, detail: 'high' } },
            ]
            : buildUntrustedDataPrompt(taskInstruction, input),
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'output', schema: strictSchema.wireSchema, strict: true },
      },
      max_completion_tokens: maxOutputTokens,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    }, { signal }), timeoutMs);

    const wireOutput = readCompletionOutput(completion);
    const parsed = outputSchema.safeParse(strictSchema.decode(wireOutput));
    if (!parsed.success) throw new HomeHubAiError('invalid_response', { cause: parsed.error });

    return {
      output: parsed.data,
      model,
      usage: toUsage(completion.usage),
    };
  } catch (error) {
    const normalized = normalizeAiError(error);
    outcome = normalized.code;
    throw normalized;
  } finally {
    console.info('[ai] request', {
      flow: flowName,
      model,
      durationMs: Date.now() - startedAt,
      outcome,
    });
  }
};

/**
 * Validates a task's input the way Genkit's `defineFlow` did: a schema failure is
 * reported as `invalid_input` before any model call. Returns the parsed value.
 */
export const parseTaskInput = <Schema extends z.ZodType>(schema: Schema, input: unknown): z.output<Schema> => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HomeHubAiError('invalid_input', { cause: parsed.error });
  return parsed.data;
};

/** Validates a task's final output (after any post-processing) against its schema. */
export const parseTaskOutput = <Schema extends z.ZodType>(schema: Schema, output: unknown): z.output<Schema> => {
  const parsed = schema.safeParse(output);
  if (!parsed.success) throw new HomeHubAiError('invalid_response', { cause: parsed.error });
  return parsed.data;
};
