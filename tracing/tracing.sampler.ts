/**
 * tracing/tracing.sampler.ts — the sampling policy (§9).
 *
 *  1. Root spans: `TraceIdRatioBasedSampler(ratio)`.
 *  2. Remote parents are NOT trusted by default. `ParentBasedSampler` would
 *     otherwise honour the `sampled` flag of an inbound `traceparent`, letting
 *     any client force 100% sampling (a cost / DoS surface) or hide itself.
 *     With `trustRemoteParent: false` both remote-parent branches use the same
 *     ratio sampler as a root. Internal deployments behind a trusted gateway
 *     opt in with TRACING_TRUST_REMOTE_PARENT=true.
 *  3. Messaging consumers are root spans LINKED to their producer (§8.0). A
 *     producer sampled at 10% and a consumer sampled independently at 10%
 *     would record both ends only ~1% of the time, so a CONSUMER span whose
 *     link points at a sampled producer is always recorded.
 */
import {
  SpanKind,
  TraceFlags,
  type Attributes,
  type Context,
  type Link,
} from '@opentelemetry/api';
import {
  ParentBasedSampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SamplingResult,
} from '@opentelemetry/sdk-trace';

export class LinkAwareSampler implements Sampler {
  constructor(private readonly inner: Sampler) {}

  shouldSample(
    context: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[],
  ): SamplingResult {
    if (
      spanKind === SpanKind.CONSUMER &&
      links.some(
        (link) =>
          (link.context.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED,
      )
    ) {
      return { decision: SamplingDecision.RECORD_AND_SAMPLED };
    }
    return this.inner.shouldSample(
      context,
      traceId,
      spanName,
      spanKind,
      attributes,
      links,
    );
  }

  toString(): string {
    return `LinkAwareSampler{${this.inner.toString()}}`;
  }
}

export interface SamplerOptions {
  readonly ratio: number;
  readonly trustRemoteParent: boolean;
}

export function buildSampler({
  ratio,
  trustRemoteParent,
}: SamplerOptions): Sampler {
  const ratioSampler = new TraceIdRatioBasedSampler(ratio);
  const parentBased = trustRemoteParent
    ? new ParentBasedSampler({ root: ratioSampler })
    : new ParentBasedSampler({
        root: ratioSampler,
        remoteParentSampled: ratioSampler,
        remoteParentNotSampled: ratioSampler,
      });
  return new LinkAwareSampler(parentBased);
}
