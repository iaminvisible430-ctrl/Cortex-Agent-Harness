import { randomUUID } from 'node:crypto';
import { GoogleGenAI, type Content, type FunctionCall, type Part } from '@google/genai';
import type {
  ConversationMessage,
  SessionState,
  StreamEvent,
  ToolCallRecord,
  TrajectoryEvent,
} from '../../shared/types.ts';
import type { VerifiedAccountUser } from '../mcp/backend-mcp.ts';
import { composeHarnessContext } from './plugins.ts';

interface PendingApproval {
  resolve: (approved: boolean) => void;
}

const pendingApprovals = new Map<string, PendingApproval>();
const activeRuns = new Map<string, AbortController>();

export function resolveApproval(approvalId: string, approved: boolean): boolean {
  const entry = pendingApprovals.get(approvalId);
  if (!entry) return false;
  pendingApprovals.delete(approvalId);
  entry.resolve(approved);
  return true;
}

export function abortSessionRun(sessionId: string): boolean {
  const controller = activeRuns.get(sessionId);
  if (!controller) return false;
  controller.abort();
  return true;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing. Configure it in Settings > Secrets or your environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractThinkingAndAnswer(rawText: string): { thinking?: string; answer: string } {
  const thinkingParts: string[] = [];
  const answer = rawText
    .replace(/<thinking>([\s\S]*?)<\/thinking>/gi, (_match, inner: string) => {
      const cleaned = inner.trim();
      if (cleaned) thinkingParts.push(cleaned);
      return '';
    })
    .trim();

  if (thinkingParts.length === 0) {
    return { answer: rawText.trim() };
  }
  return {
    thinking: thinkingParts.join('\n\n'),
    answer: answer || rawText.trim(),
  };
}

function buildConversationHistory(session: SessionState): Content[] {
  const contents: Content[] = [];
  const recent = session.messages.slice(-16);
  for (const msg of recent) {
    if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: msg.content }],
      });
    } else {
      const summaryParts: string[] = [];
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const callLog = msg.toolCalls
          .map((tc) => {
            const snippet = tc.result ? ` => ${tc.result.slice(0, 220)}` : tc.error ? ` => ERROR: ${tc.error}` : '';
            return `[Tool ${tc.name} (${tc.status})${snippet}]`;
          })
          .join('\n');
        summaryParts.push(callLog);
      }
      if (msg.content) {
        summaryParts.push(msg.content);
      }
      if (summaryParts.length > 0) {
        contents.push({
          role: 'model',
          parts: [{ text: summaryParts.join('\n') }],
        });
      }
    }
  }
  return contents;
}

function pushTrajectory(
  session: SessionState,
  emit: (ev: StreamEvent) => void,
  partial: Omit<TrajectoryEvent, 'id' | 'timestamp'>,
): void {
  const event: TrajectoryEvent = {
    id: `tr_${randomUUID().slice(0, 8)}`,
    timestamp: Date.now(),
    ...partial,
  };
  session.trajectory.push(event);
  if (session.trajectory.length > 160) {
    session.trajectory = session.trajectory.slice(-160);
  }
  emit({ type: 'trajectory/event', event });
}

export async function runAgentTurn(
  session: SessionState,
  prompt: string,
  emit: (ev: StreamEvent) => void,
  options?: { deeperResearch?: boolean; accountUser?: VerifiedAccountUser | null },
): Promise<void> {
  const abortController = new AbortController();
  activeRuns.set(session.id, abortController);

  const turnNumber = session.messages.filter((m) => m.role === 'user').length + 1;
  const userMessage: ConversationMessage = {
    id: `msg_${randomUUID().slice(0, 8)}`,
    role: 'user',
    content: prompt,
    createdAt: Date.now(),
    turnNumber,
    presetId: session.presetId,
  };
  session.messages.push(userMessage);

  if (session.messages.length === 1 || session.title === 'New chat') {
    session.title = prompt.trim().slice(0, 48) || 'New chat';
  }

  emit({ type: 'turn/start', turn: turnNumber, userMessage });
  pushTrajectory(session, emit, {
    turn: turnNumber,
    step: 0,
    kind: 'turn_start',
    label: `Turn ${turnNumber} started (${session.presetId})`,
    detail: prompt.slice(0, 120),
  });

  session.checkpoints = session.checkpoints ?? [];

  const { ctx, tools, systemPrompt, guard } = composeHarnessContext(
    session,
    {
      onWorkspaceChange: (files, checkpoints) => emit({ type: 'workspace/update', files, checkpoints }),
      onTodosChange: (todos) => emit({ type: 'todo/update', todos }),
      onPlanChange: (plan) => emit({ type: 'plan/update', plan }),
      onMemoryChange: (memory, globalMemory) =>
        emit({ type: 'memory/update', memory, globalMemory }),
      onCordisChange: () =>
        emit({
          type: 'cordis/update',
          plugins: session.plugins,
          customPlugins: session.customPlugins,
        }),
      onAccountAppSaved: (app) => emit({ type: 'account/app-saved', app }),
    },
    { deeperResearch: options?.deeperResearch, accountUser: options?.accountUser },
  );

  emit({
    type: 'cordis/update',
    plugins: session.plugins,
    customPlugins: session.customPlugins,
  });

  const assistantMsgId = `msg_${randomUUID().slice(0, 8)}`;
  const toolCalls: ToolCallRecord[] = [];
  const turnStartMs = Date.now();
  let rawFinalText = '';
  let endReason: 'completed' | 'aborted' | 'max_steps' | 'error' = 'completed';

  try {
    const ai = getGeminiClient();
    const contents: Content[] = buildConversationHistory(session);
    const MAX_STEPS = options?.deeperResearch ? 12 : 8;

    for (let step = 1; step <= MAX_STEPS; step++) {
      if (abortController.signal.aborted) {
        endReason = 'aborted';
        break;
      }

      const assembly = systemPrompt.assemble();
      session.lastPromptAssembly = assembly;
      emit({ type: 'context/assembled', assembly });
      pushTrajectory(session, emit, {
        turn: turnNumber,
        step,
        kind: 'context_assembled',
        label: `Context assembled (${assembly.sections.length} sections, ~${assembly.estimatedTokens} tokens)`,
      });

      const functionDeclarations = tools.toFunctionDeclarations(session.disabledTools);
      const reqStart = Date.now();
      const stream = await ai.models.generateContentStream({
        model: session.model || 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction: assembly.rendered,
          tools: functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined,
        },
      });

      let stepText = '';
      const stepParts: Part[] = [];
      const modelCalls: FunctionCall[] = [];

      for await (const chunk of stream) {
        if (abortController.signal.aborted) {
          endReason = 'aborted';
          break;
        }
        const chunkParts = chunk.candidates?.[0]?.content?.parts;
        if (chunkParts && chunkParts.length > 0) {
          stepParts.push(...chunkParts);
        }
        if (chunk.functionCalls && chunk.functionCalls.length > 0) {
          modelCalls.push(...chunk.functionCalls);
        }
        const delta = chunk.text ?? '';
        if (delta) {
          stepText += delta;
          emit({
            type: 'assistant/delta',
            messageId: assistantMsgId,
            delta,
            accumulated: stepText,
          });
        }
      }

      const reqDuration = Date.now() - reqStart;
      pushTrajectory(session, emit, {
        turn: turnNumber,
        step,
        kind: 'model_request',
        label: `Model streamed (${session.model || 'gemini-4-hydrogen'})`,
        durationMs: reqDuration,
      });

      if (abortController.signal.aborted) {
        endReason = 'aborted';
        rawFinalText = stepText;
        break;
      }

      if (modelCalls.length > 0) {
        if (stepParts.length > 0) {
          contents.push({
            role: 'model',
            parts: stepParts,
          });
        }

        const responseParts: Part[] = [];

        for (const call of modelCalls) {
          if (abortController.signal.aborted) {
            endReason = 'aborted';
            break;
          }

          const callName = call.name ?? 'unknown_tool';
          const callArgs = (call.args ?? {}) as Record<string, unknown>;
          const toolDef = tools.get(callName);
          const callStart = Date.now();

          const record: ToolCallRecord = {
            id: call.id || `tc_${randomUUID().slice(0, 8)}`,
            name: callName,
            category: toolDef?.category ?? 'runtime',
            args: callArgs,
            status: 'running',
            startedAt: callStart,
          };
          toolCalls.push(record);
          emit({ type: 'tool/call', messageId: assistantMsgId, toolCall: { ...record } });
          pushTrajectory(session, emit, {
            turn: turnNumber,
            step,
            kind: 'tool_call',
            label: `Invoked ${callName}`,
            detail: JSON.stringify(callArgs).slice(0, 140),
          });

          const guardWarning = guard.recordAndCheck(callName, callArgs);
          if (guardWarning) {
            pushTrajectory(session, emit, {
              turn: turnNumber,
              step,
              kind: 'guard_warning',
              label: `Loop Guard triggered on ${callName}`,
              detail: guardWarning,
            });
          }

          let outputText = '';

          if (!toolDef) {
            record.status = 'error';
            record.error = `Tool "${callName}" is not registered in the current preset.`;
            outputText = JSON.stringify({ error: record.error });
          } else if (session.disabledTools.includes(callName)) {
            record.status = 'denied';
            record.error = `Tool "${callName}" is disabled by harness policy.`;
            outputText = JSON.stringify({ error: record.error });
          } else if (session.permissionPreset === 'read-only' && toolDef.isWrite) {
            record.status = 'denied';
            record.error = `Blocked by Read-Only permission policy.`;
            outputText = JSON.stringify({ error: record.error });
          } else {
            let approved = true;
            if (session.permissionPreset === 'ask-writes' && toolDef.isWrite) {
              const approvalId = `apr_${randomUUID().slice(0, 8)}`;
              record.status = 'pending_approval';
              record.requiresApproval = true;
              emit({
                type: 'tool/approval-required',
                messageId: assistantMsgId,
                approvalId,
                toolCall: { ...record },
              });
              pushTrajectory(session, emit, {
                turn: turnNumber,
                step,
                kind: 'approval_wait',
                label: `Waiting for user approval on ${callName}`,
              });

              approved = await new Promise<boolean>((resolve) => {
                pendingApprovals.set(approvalId, { resolve });
                abortController.signal.addEventListener(
                  'abort',
                  () => {
                    pendingApprovals.delete(approvalId);
                    resolve(false);
                  },
                  { once: true },
                );
              });
            }

            if (!approved) {
              record.status = 'denied';
              record.error = 'User denied execution of this tool call.';
              outputText = JSON.stringify({ error: record.error });
            } else {
              record.status = 'running';
              try {
                outputText = await toolDef.execute(callArgs);
                if (guardWarning) {
                  outputText = `${outputText}\n\n${guardWarning}`;
                }
                record.status = 'completed';
                record.result = outputText;
              } catch (err) {
                record.status = 'error';
                record.error = err instanceof Error ? err.message : String(err);
                outputText = JSON.stringify({ error: record.error });
              }
            }
          }

          record.durationMs = Date.now() - callStart;
          emit({ type: 'tool/result', messageId: assistantMsgId, toolCall: { ...record } });
          pushTrajectory(session, emit, {
            turn: turnNumber,
            step,
            kind: 'tool_result',
            label: `${callName} → ${record.status}`,
            durationMs: record.durationMs,
          });

          responseParts.push({
            functionResponse: {
              id: call.id,
              name: callName,
              response: { output: outputText },
            },
          });
        }

        if (abortController.signal.aborted) {
          endReason = 'aborted';
          break;
        }

        contents.push({
          role: 'user',
          parts: responseParts,
        });
        continue;
      }

      rawFinalText = stepText.trim();
      if (!rawFinalText) {
        rawFinalText = 'Completed tool execution.';
      }
      endReason = 'completed';
      break;
    }

    if (!rawFinalText && endReason === 'completed') {
      endReason = 'max_steps';
      rawFinalText = 'Reached the maximum step budget for this turn. Inspect the Files and Trace panels for completed work.';
    } else if (endReason === 'aborted') {
      rawFinalText = rawFinalText || 'Execution stopped by user.';
    }

    const parsed = extractThinkingAndAnswer(rawFinalText);

    const assistantMessage: ConversationMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: parsed.answer,
      ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
      toolCalls,
      createdAt: Date.now(),
      turnNumber,
      presetId: session.presetId,
      model: session.model,
      durationMs: Date.now() - turnStartMs,
    };

    session.messages.push(assistantMessage);
    emit({ type: 'assistant/message', message: assistantMessage });
    pushTrajectory(session, emit, {
      turn: turnNumber,
      step: toolCalls.length,
      kind: 'turn_end',
      label: `Turn ${turnNumber} finished (${endReason})`,
      durationMs: Date.now() - turnStartMs,
    });
  } catch (err) {
    endReason = 'error';
    const rawMsg = err instanceof Error ? err.message : 'Unexpected agent loop error';
    let message = rawMsg;
    if (rawMsg.includes('RESOURCE_EXHAUSTED') || rawMsg.includes('"code":429') || rawMsg.includes('quota')) {
      message =
        'Gemini API quota limit reached (429 RESOURCE_EXHAUSTED). Please check your Gemini API quota/billing or try again later.';
    }
    pushTrajectory(session, emit, {
      turn: turnNumber,
      step: toolCalls.length,
      kind: 'error',
      label: 'Agent loop error',
      detail: message,
    });
    emit({ type: 'error', message });
  } finally {
    activeRuns.delete(session.id);
    ctx.dispose();
    session.updatedAt = Date.now();
    emit({ type: 'turn/end', session, reason: endReason });
  }
}
