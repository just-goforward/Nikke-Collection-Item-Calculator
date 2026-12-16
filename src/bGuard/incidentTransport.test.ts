import { afterEach, expect, it, vi } from 'vitest';
import { SERVICE_H14_BUILD } from '../serviceH14/generated/build.ts';
import { reportRecalculationFailure } from './incidentTransport.ts';
import { B_GUARD_PROFILE } from './profile.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('posts the B-Guard identity, not Solver A, with the bounded same-origin transport', () => {
  vi.stubGlobal('location', new URL('https://nikkecollection.com/en/'));
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', send);
  const signal = new AbortController().signal;
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);

  expect(reportRecalculationFailure('worker', 'outcome')).toBeUndefined();
  expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
  expect(send).toHaveBeenCalledExactlyOnceWith('/api/recalculation-incident', {
    method: 'POST', credentials: 'omit', redirect: 'error', mode: 'same-origin',
    cache: 'no-store', referrerPolicy: 'no-referrer', keepalive: true,
    headers: { 'content-type': 'application/json' }, signal, body: expect.any(String),
  });
  const body = JSON.parse(send.mock.calls[0]![1]!.body as string);
  expect(body).toEqual({
    v: 1, attempt: expect.any(String), build: B_GUARD_PROFILE.codeHash, reason: 'worker', stage: 'outcome',
  });
  expect(body.build).not.toBe(SERVICE_H14_BUILD.codeHash);
});

it.each([
  'http://nikkecollection.com/',
  'https://staging.nikkecollection.com/',
  'https://nikkecollection.com/preview',
  'https://nikkecollection.com/preview/',
  'https://nikkecollection.com/preview/en/',
])('suppresses incident reporting on %s', url => {
  vi.stubGlobal('location', new URL(url));
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  reportRecalculationFailure('source', 'manual');
  expect(send).not.toHaveBeenCalled();
});
