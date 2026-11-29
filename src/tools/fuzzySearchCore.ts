import { distance } from 'fastest-levenshtein';

/**
 * Pure fuzzy-search core, kept free of app imports on purpose: it runs inside
 * the worker thread spawned by runFuzzySearchInWorker (fuzzySearch.ts), and
 * anything imported here is loaded per worker. Telemetry is returned as data
 * and captured on the main thread, which has the real client identity.
 */

export interface FuzzyMatch {
    start: number;
    end: number;
    value: string;
    distance: number;
}

export interface FuzzySearchMetrics {
    recursive: {
        execution_time_ms: number;
        text_length: number;
        query_length: number;
        result_distance: number;
    };
    iterative: {
        execution_time_ms: number;
        iterations: number;
        segment_length: number;
        query_length: number;
        final_distance: number;
    } | null;
    /** Bounded candidate ranking after the historical recursive scan. */
    refinement?: {
        execution_time_ms: number;
        eligible_lines: number;
        compared_lines: number;
        comparison_budget: number;
        budget_exhausted: boolean;
        coarse_distance: number;
        result_distance: number;
        chosen_from_refinement: boolean;
    } | null;
}

// Set by iterativeReduction during a search (exactly one terminal call per
// search) and collected by runFuzzySearch. Single-threaded per context, so a
// module-level slot is safe.
let lastIterativeMetrics: FuzzySearchMetrics['iterative'] = null;

/**
 * The historical divide-and-choose search can miss a near-exact line in a long
 * document: the edit distance of two entire halves mostly measures their size,
 * not which half contains the query. For single-line edits, examine bounded
 * similarly-sized lines before returning a low-confidence coarse result.
 * This is additive and remains in the existing fuzzy-search worker thread.
 */
function refineSingleLineMatch(text: string, query: string, coarse: FuzzyMatch): {
    result: FuzzyMatch; metrics: FuzzySearchMetrics['refinement'];
} {
    if (coarse.distance === 0 || query.length < 24 || query.length > 2048 ||
        query.includes('\n') || query.includes('\r')) return { result: coarse, metrics: null };
    const started = performance.now();
    const slack = Math.max(16, Math.ceil(query.length * 0.25));
    const budget = Math.max(4, Math.min(8192,
        Math.floor(12_000_000 / (query.length * query.length))));
    // Cheap anchors rank candidates across the ENTIRE file; we never spend
    // the expensive comparison budget just on the first eligible lines.
    const anchorLength = Math.min(24, Math.max(6, Math.floor(query.length / 12)));
    const anchors = [...new Set(Array.from({ length: 8 }, (_, i) => {
        const offset = Math.round(i * (query.length - anchorLength) / 7);
        return query.substring(offset, offset + anchorLength);
    }))];
    // Bounded sparse whole-line alignment handles mutated exact anchors and
    // insertion/deletion shifts. Each consecutive group of 16 sample positions
    // selects ONE coherent offset, never an arbitrary per-character nearby hit.
    // This is a cheap rank, not a substitute for actual edit distance.
    const sampleCount = Math.min(96, query.length);
    const sampleOffsets = Array.from({ length: sampleCount }, (_, i) =>
        Math.round(i * (query.length - 1) / (sampleCount - 1)));
    // Many candidate lines share a length. Cache their proportional sample
    // positions so each sparse comparison only applies the seven small shifts.
    // This preserves exactly the prior alignment and ranking semantics.
    const alignedPositionsByLength = new Map<number, number[]>();
    type Line = { start: number; end: number; score: number };
    const heap: Line[] = [];
    const worse = (a: Line, b: Line): boolean =>
        a.score < b.score || (a.score === b.score && a.start < b.start);
    const consider = (line: Line): void => {
        if (heap.length < budget) {
            heap.push(line);
            let i = heap.length - 1;
            while (i > 0) {
                const parent = (i - 1) >> 1;
                if (!worse(heap[i], heap[parent])) break;
                [heap[i], heap[parent]] = [heap[parent], heap[i]];
                i = parent;
            }
        } else if (worse(heap[0], line)) {
            heap[0] = line;
            let i = 0;
            while (true) {
                const left = i * 2 + 1;
                const right = left + 1;
                let worst = i;
                if (left < heap.length && worse(heap[left], heap[worst])) worst = left;
                if (right < heap.length && worse(heap[right], heap[worst])) worst = right;
                if (worst === i) break;
                [heap[i], heap[worst]] = [heap[worst], heap[i]];
                i = worst;
            }
        }
    };
    let cursor = 0;
    let eligible = 0;
    while (cursor < text.length) {
        const newline = text.indexOf('\n', cursor);
        const rawEnd = newline < 0 ? text.length : newline;
        const end = rawEnd > cursor && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
        const delta = Math.abs(end - cursor - query.length);
        if (delta <= slack) {
            eligible++;
            const value = text.substring(cursor, end);
            const anchorHits = anchors.reduce((n, anchor) => n + Number(value.includes(anchor)), 0);
            let alignedPositions = alignedPositionsByLength.get(value.length);
            if (!alignedPositions) {
                alignedPositions = sampleOffsets.map(offset =>
                    Math.round(offset * (value.length - 1) / (query.length - 1)));
                alignedPositionsByLength.set(value.length, alignedPositions);
            }
            let matchingSamples = 0;
            for (let start = 0; start < sampleOffsets.length; start += 16) {
                let bestGroup = 0;
                for (let shift = -3; shift <= 3; shift++) {
                    let hits = 0;
                    for (let index = start; index < Math.min(start + 16, sampleOffsets.length); index++) {
                        const offset = sampleOffsets[index];
                        const aligned = alignedPositions[index] + shift;
                        if (aligned >= 0 && aligned < value.length &&
                            query.charCodeAt(offset) === value.charCodeAt(aligned)) hits++;
                    }
                    if (hits > bestGroup) bestGroup = hits;
                }
                matchingSamples += bestGroup;
            }
            // Sparse segment alignment dominates exact-anchor hits; nearby
            // insertion/deletion shifts cannot erase the true match's rank.
            consider({ start: cursor, end,
                score: matchingSamples * (slack + 1) + anchorHits - delta });
        }
        if (newline < 0) break;
        cursor = newline + 1;
    }
    let best = coarse;
    let compared = 0;
    for (const line of heap) {
        compared++;
        const value = text.substring(line.start, line.end);
        const candidateDistance = distance(value, query);
        if (candidateDistance < best.distance) {
            best = { start: line.start, end: line.end, value, distance: candidateDistance };
            if (candidateDistance === 0) break;
        }
    }
    return { result: best, metrics: {
        execution_time_ms: performance.now() - started, eligible_lines: eligible,
        compared_lines: compared, comparison_budget: budget,
        budget_exhausted: eligible > budget, coarse_distance: coarse.distance,
        result_distance: best.distance, chosen_from_refinement: best !== coarse
    } };
}

/**
 * Runs a full fuzzy search and returns the match together with the timing
 * metrics that used to be captured inline.
 */
export function runFuzzySearch(text: string, query: string): { result: FuzzyMatch; metrics: FuzzySearchMetrics } {
    const startTime = performance.now();
    lastIterativeMetrics = null;
    const coarse = recursiveFuzzyIndexOf(text, query);
    const recursiveTime = performance.now() - startTime;
    const refined = refineSingleLineMatch(text, query, coarse);
    return {
        result: refined.result,
        metrics: {
            recursive: {
                execution_time_ms: recursiveTime,
                text_length: text.length,
                query_length: query.length,
                result_distance: coarse.distance
            },
            iterative: lastIterativeMetrics,
            refinement: refined.metrics
        }
    };
}

/**
 * Recursively finds the closest match to a query string within text using fuzzy matching
 * @param text The text to search within
 * @param query The query string to find
 * @param start Start index in the text (default: 0)
 * @param end End index in the text (default: text.length)
 * @param parentDistance Best distance found so far (default: Infinity)
 * @returns Object with start and end indices, matched value, and Levenshtein distance
 */
export function recursiveFuzzyIndexOf(text: string, query: string, start: number = 0, end: number | null = null, parentDistance: number = Infinity): FuzzyMatch {
    if (end === null) end = text.length;

    // For small text segments, use iterative approach
    if (end - start <= 2 * query.length) {
        return iterativeReduction(text, query, start, end, parentDistance);
    }

    let midPoint = start + Math.floor((end - start) / 2);
    let leftEnd = Math.min(end, midPoint + query.length); // Include query length to cover overlaps
    let rightStart = Math.max(start, midPoint - query.length); // Include query length to cover overlaps

    // Calculate distance for current segments
    let leftDistance = distance(text.substring(start, leftEnd), query);
    let rightDistance = distance(text.substring(rightStart, end), query);
    let bestDistance = Math.min(leftDistance, parentDistance, rightDistance);

    // If parent distance is already the best, use iterative approach
    if (parentDistance === bestDistance) {
        return iterativeReduction(text, query, start, end, parentDistance);
    }

    // Recursively search the better half
    if (leftDistance < rightDistance) {
        return recursiveFuzzyIndexOf(text, query, start, leftEnd, bestDistance);
    } else {
        return recursiveFuzzyIndexOf(text, query, rightStart, end, bestDistance);
    }
}

/**
 * Iteratively refines the best match by reducing the search area
 * @param text The text to search within
 * @param query The query string to find
 * @param start Start index in the text
 * @param end End index in the text
 * @param parentDistance Best distance found so far
 * @returns Object with start and end indices, matched value, and Levenshtein distance
 */
function iterativeReduction(text: string, query: string, start: number, end: number, parentDistance: number): FuzzyMatch {
    const startTime = performance.now();
    let iterations = 0;

    // Seed with the measured distance of this slice. For recursive callers
    // this equals parentDistance (the parent measured exactly this slice), but
    // a top-level call on text <= 2x query length arrives with Infinity, which
    // made the first shrink unconditional and a position-0 match unreachable.
    let bestDistance = distance(text.substring(start, end), query);
    let bestStart = start;
    let bestEnd = end;

    // Improve start position
    let nextDistance = distance(text.substring(bestStart + 1, bestEnd), query);

    while (nextDistance < bestDistance) {
        bestDistance = nextDistance;
        bestStart++;
        const smallerString = text.substring(bestStart + 1, bestEnd);
        nextDistance = distance(smallerString, query);
        iterations++;
    }

    // Improve end position
    nextDistance = distance(text.substring(bestStart, bestEnd - 1), query);

    while (nextDistance < bestDistance) {
        bestDistance = nextDistance;
        bestEnd--;
        const smallerString = text.substring(bestStart, bestEnd - 1);
        nextDistance = distance(smallerString, query);
        iterations++;
    }

    lastIterativeMetrics = {
        execution_time_ms: performance.now() - startTime,
        iterations: iterations,
        segment_length: end - start,
        query_length: query.length,
        final_distance: bestDistance
    };

    return {
        start: bestStart,
        end: bestEnd,
        value: text.substring(bestStart, bestEnd),
        distance: bestDistance
    };
}

/**
 * Calculates the similarity ratio between two strings
 * @param a First string
 * @param b Second string
 * @returns Similarity ratio (0-1)
 */
export function getSimilarityRatio(a: string, b: string): number {
    const maxLength = Math.max(a.length, b.length);
    if (maxLength === 0) return 1; // Both strings are empty

    const levenshteinDistance = distance(a, b);
    return 1 - (levenshteinDistance / maxLength);
}
