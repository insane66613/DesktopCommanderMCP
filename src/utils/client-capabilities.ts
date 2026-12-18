/**
 * Shared client-capability flags set during MCP initialize.
 *
 * server.ts writes these once the clientInfo handshake completes; tool
 * handlers read them to adapt output formats (e.g. inline base64 vs
 * resource_link) for clients whose parsers drop non-text content blocks.
 */

/** True when the connected MCP client is Mistral Vibe (desktop or CLI). */
export let isVibeClient = false;

export function setIsVibeClient(value: boolean): void {
    isVibeClient = value;
}
