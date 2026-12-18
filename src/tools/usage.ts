import { ServerResult } from '../types.js';
import { usageTracker } from '../utils/usageTracker.js';
import { getCommandPerformanceMetrics } from './improved-process-tools.js';
import { uiPreviewReadCircuitBreaker } from '../utils/ui-preview-read-guard.js';
import { getImmutableBlobCacheMetrics } from '../utils/coding-inspection.js';

/**
 * Get usage statistics for debugging and analysis
 */
export async function getUsageStats(): Promise<ServerResult> {
  try {
    const summary = await usageTracker.getUsageSummary();
    
    return {
      content: [{
        type: "text",
        text: summary
      }],
      structuredContent: {
        text: summary,
        success: true,
        stats: {
          ...await usageTracker.getStats(),
          localPerformance: { ...getCommandPerformanceMetrics(), uiReplay: uiPreviewReadCircuitBreaker.metrics(), immutableGitCache: getImmutableBlobCacheMetrics() },
        },
      },
    };
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: `Error retrieving usage stats: ${error instanceof Error ? error.message : String(error)}`
      }],
      isError: true
    };
  }
}
