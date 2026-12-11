import type { ServerResult } from '../types.js';

type TOutput = ServerResult;

/** Mask native bearer or receipt proofs before tool-argument logs/history. */
export function redactToolArguments(toolName: string, args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const values = args as Record<string, unknown>;
  if (toolName === 'read_response_evidence_page') return {
    receiptId: '[redacted]', evidenceKey: values.evidenceKey === undefined ? undefined : '[redacted]',
    offset: values.offset, maxBytes: values.maxBytes, expectedSha256: values.expectedSha256,
  };
  if (toolName === 'get_binary_artifact_chunk' || toolName === 'close_binary_artifact') {
    // The staged transferId is an ephemeral bearer capability, not a normal
    // replayable argument. Never retain it in memory or the JSONL history.
    return { ...values, transferId: '[redacted]' };
  }
  if (toolName !== 'receive_file' || !values.file || typeof values.file !== 'object') return args;
  return { ...values, file: { ...values.file, download_url: '[redacted]' } };
}


/** Mask ephemeral transfer capability only in the retained tool history. */
export function redactBinaryTransferOutput(toolName: string, output: TOutput): TOutput {
  if (toolName !== 'stage_binary_artifact' && toolName !== 'get_binary_artifact_chunk'
      && toolName !== 'close_binary_artifact') return output;
  if (!output || typeof output !== 'object') return output;
  const structured = output.structuredContent as Record<string, unknown> | undefined;
  const token = structured?.transferId;
  const redactText = (s: string) => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)
    ? s.split(token).join('[redacted]') : s;
  return {
    ...output,
    ...(output.structuredContent ? {structuredContent: {
      ...output.structuredContent,
      ...('transferId' in output.structuredContent ? { transferId: '[redacted]' } : {}),
    }} : {}),
    ...(Array.isArray(output.content) ? {content: output.content.map(item => {
      if (!item || typeof item !== 'object') return item;
      if ('text' in item && typeof item.text === 'string') return { ...item, text: redactText(item.text) };
      return item;
    })} : {}),
  } as TOutput;
}
