import {
  ROOT_CONTEXT,
  SpanKind,
  TraceFlags,
  trace,
  type Link,
} from '@opentelemetry/api';
import { SamplingDecision } from '@opentelemetry/sdk-trace';
import { buildSampler, LinkAwareSampler } from './tracing.sampler.js';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';

const remoteParentCtx = (flags: TraceFlags) =>
  trace.setSpanContext(ROOT_CONTEXT, {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    traceFlags: flags,
    isRemote: true,
  });

const decide = (
  sampler: ReturnType<typeof buildSampler>,
  ctx = ROOT_CONTEXT,
  kind: SpanKind = SpanKind.SERVER,
  links: Link[] = [],
) => sampler.shouldSample(ctx, TRACE_ID, 'span', kind, {}, links).decision;

describe('buildSampler — remote parent trust', () => {
  it('does NOT let a client force sampling with traceparent flag 01 (ratio 0)', () => {
    const sampler = buildSampler({ ratio: 0, trustRemoteParent: false });
    expect(decide(sampler, remoteParentCtx(TraceFlags.SAMPLED))).toBe(
      SamplingDecision.NOT_RECORD,
    );
  });

  it('does NOT let a client hide itself with flag 00 (ratio 1)', () => {
    const sampler = buildSampler({ ratio: 1, trustRemoteParent: false });
    expect(decide(sampler, remoteParentCtx(TraceFlags.NONE))).toBe(
      SamplingDecision.RECORD_AND_SAMPLED,
    );
  });

  it('honours the remote decision when trust is explicitly enabled', () => {
    const sampler = buildSampler({ ratio: 0, trustRemoteParent: true });
    expect(decide(sampler, remoteParentCtx(TraceFlags.SAMPLED))).toBe(
      SamplingDecision.RECORD_AND_SAMPLED,
    );
  });
});

describe('LinkAwareSampler', () => {
  const sampledLink: Link = {
    context: {
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
    },
  };
  const unsampledLink: Link = {
    context: {
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: TraceFlags.NONE,
    },
  };

  it('always records a CONSUMER span linked to a sampled producer, even at ratio 0', () => {
    const sampler = buildSampler({ ratio: 0, trustRemoteParent: false });
    expect(
      decide(sampler, ROOT_CONTEXT, SpanKind.CONSUMER, [sampledLink]),
    ).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  });

  it('falls back to the ratio for an unsampled link, no link, or a non-consumer span', () => {
    const sampler = buildSampler({ ratio: 0, trustRemoteParent: false });
    expect(
      decide(sampler, ROOT_CONTEXT, SpanKind.CONSUMER, [unsampledLink]),
    ).toBe(SamplingDecision.NOT_RECORD);
    expect(decide(sampler, ROOT_CONTEXT, SpanKind.CONSUMER, [])).toBe(
      SamplingDecision.NOT_RECORD,
    );
    expect(decide(sampler, ROOT_CONTEXT, SpanKind.SERVER, [sampledLink])).toBe(
      SamplingDecision.NOT_RECORD,
    );
  });

  it('describes itself for diagnostics', () => {
    expect(
      new LinkAwareSampler(
        buildSampler({ ratio: 1, trustRemoteParent: false }),
      ).toString(),
    ).toContain('LinkAwareSampler');
  });
});
