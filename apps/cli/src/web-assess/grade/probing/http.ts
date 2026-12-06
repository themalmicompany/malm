import type { WebGradeEvidence } from '../schema/web-evidence.schema.ts';
import type { z } from 'zod';
import type { probeResultSchema, responseObservationSchema } from './http.schema.ts';

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export type ResponseObservation = z.infer<typeof responseObservationSchema>;

export type ProbeResult = z.infer<typeof probeResultSchema>;

export function isSuccess(response: ProbeResult): response is ResponseObservation {
  return 'status' in response && response.status >= 200 && response.status < 300;
}

export async function request(
  url: string,
  headers: Record<string, string>,
  allowedOrigin?: string,
): Promise<ProbeResult> {
  let currentUrl = url;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (allowedOrigin && new URL(currentUrl).origin !== allowedOrigin) {
      return { blockedUrl: currentUrl };
    }
    const response = await fetch(currentUrl, { redirect: 'manual', headers });
    const location = response.headers.get('location');
    if (REDIRECT_STATUS.has(response.status) && location) {
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    const contentType = response.headers.get('content-type');
    const linkHeader = response.headers.get('link');
    return {
      url: response.url || currentUrl,
      status: response.status,
      body: await response.text(),
      ...(contentType ? { contentType } : {}),
      ...(linkHeader ? { linkHeader } : {}),
      requestHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
    };
  }
  return { blockedUrl: currentUrl };
}

export function httpEvidence(observation: ResponseObservation, summary: string): WebGradeEvidence {
  return {
    kind: 'http-response',
    summary,
    url: observation.url,
    method: 'GET',
    request_headers: observation.requestHeaders,
    status: observation.status,
    ...(observation.contentType ? { content_type: observation.contentType } : {}),
  };
}

export function declaredLinkEvidence(
  sourceUrl: string,
  targetUrl: string,
  relation: string,
): WebGradeEvidence {
  return {
    kind: 'declared-link',
    summary: `Declared ${relation} resource`,
    source_url: sourceUrl,
    target_url: targetUrl,
    relation,
  };
}

export function sourceFor(
  probe: ProbeResult,
  sourceUrl: string,
  targetUrl: string,
  relation: string,
): WebGradeEvidence {
  return isSuccess(probe)
    ? httpEvidence(probe, `${relation} response`)
    : declaredLinkEvidence(sourceUrl, targetUrl, relation);
}

export function hasMarkdown(response: ProbeResult): boolean {
  return (
    isSuccess(response) && (response.contentType?.toLowerCase().includes('text/markdown') ?? false)
  );
}
