/** Mask native bearer or receipt proofs before tool-argument logs/history. */
export function redactToolArguments(toolName: string, args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const values = args as Record<string, unknown>;
  if (toolName === 'read_response_evidence_page') return {
    receiptId: '[redacted]', evidenceKey: values.evidenceKey === undefined ? undefined : '[redacted]',
    offset: values.offset, maxBytes: values.maxBytes, expectedSha256: values.expectedSha256,
  };
  if (toolName !== 'receive_file' || !values.file || typeof values.file !== 'object') return args;
  return { ...values, file: { ...values.file, download_url: '[redacted]' } };
}
