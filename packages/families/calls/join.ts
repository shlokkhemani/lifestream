import type { View } from "@lifestreamprotocol/core";
import type { Call, CallReading } from "./family.js";

export interface Span {
  readonly start_ms: number;
  readonly end_ms: number;
}

export interface JoinedCallRead {
  readonly unit: string;
  readonly call: Call;
  readonly span: Span;
}

export function overlapOf(left: Span, right: Span): number {
  return Math.min(left.end_ms, right.end_ms) - Math.max(left.start_ms, right.start_ms);
}

export function joins(span: Span, call: Span): boolean {
  const overlap = overlapOf(span, call);
  return overlap > 0 && overlap * 2 >= span.end_ms - span.start_ms && overlap * 2 >= call.end_ms - call.start_ms;
}

export function joinedCall(view: View, calls: CallReading, span: Span, held: (call: Span) => boolean = () => true): JoinedCallRead | null {
  const [best] = calls.overlapping(view, span.start_ms, span.end_ms)
    .flatMap(({ unit, call }): JoinedCallRead[] => {
      if (call.outcome !== "connected" || call.end_ms === null) return [];
      const at = { start_ms: call.start_ms, end_ms: call.end_ms };
      return joins(span, at) && held(at) ? [{ unit, call, span: at }] : [];
    })
    .sort((left, right) => overlapOf(right.span, span) - overlapOf(left.span, span) || (left.unit < right.unit ? -1 : 1));
  return best ?? null;
}
