import { describe, expect, it, vi } from 'vitest';

import {
  createLogger,
  extractResponseDiagnostics,
  redactText,
  safeUrlTarget,
} from '../src/shared/logger.js';

const NOW = new Date('2026-12-28T08:00:00.000Z');

describe('logger', () => {
  it('timestamp·level·scope·event·key=value 형식으로 출력하고 child 스코프와 secrets를 공유한다', () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const root = createLogger('news', {
      sink,
      secrets: ['opt-secret'],
      env: { GEMINI_API_KEY: 'env-secret' },
      now: () => NOW,
    });

    root.info('job.start', { slot: 'afternoon', count: 4, empty: undefined });
    root.child('rss').warn('feed.error', {
      source: 'yozm',
      reason: 'bad opt-secret\nand env-secret',
    });
    root.child('discord').error('discord.error', { status: 500 });

    expect(sink.log).toHaveBeenCalledWith(
      '[2026-12-28T08:00:00.000Z] [INFO] [news] job.start slot=afternoon count=4',
    );
    expect(sink.warn).toHaveBeenCalledWith(
      '[2026-12-28T08:00:00.000Z] [WARN] [news.rss] feed.error source=yozm reason="bad *** and ***"',
    );
    expect(sink.error).toHaveBeenCalledWith(
      '[2026-12-28T08:00:00.000Z] [ERROR] [news.discord] discord.error status=500',
    );
  });

  it('redactText는 환경변수·extraSecrets·웹훅 경로·민감 쿼리 파라미터를 마스킹한다', () => {
    const input =
      'env=gemini-val extra=app-pw https://discord.com/api/webhooks/12345/secret-token?wait=true https://example.com/a?key=abc&token=xyz&ok=1';
    const output = redactText(input, ['app-pw'], { GEMINI_API_KEY: 'gemini-val' });

    expect(output).toBe(
      'env=*** extra=*** https://discord.com/api/webhooks/***/***?wait=true https://example.com/a?key=***&token=***&ok=1',
    );
  });

  it('redactText는 GMAIL_USER 이메일을 대소문자 구분 없이 마스킹한다', () => {
    const input = 'a=user@gmail.com b=USER@GMAIL.COM c=User@Gmail.com';
    expect(redactText(input, [], { GMAIL_USER: 'User@Gmail.com' })).toBe('a=*** b=*** c=***');
  });

  it('GMAIL_USER는 redactText와 createLogger에서 자동 마스킹한다', () => {
    const env = { GMAIL_USER: 'someone@example.com' };
    expect(redactText('login failed: someone@example.com', [], env)).toBe('login failed: ***');

    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    createLogger('gmail', { sink, env, now: () => NOW }).info('job.start', {
      reason: 'someone@example.com',
    });
    expect(sink.log).toHaveBeenCalledWith(
      '[2026-12-28T08:00:00.000Z] [INFO] [gmail] job.start reason=***',
    );
  });

  it('safeUrlTarget은 쿼리·해시·인증정보를 제거하고 웹훅 경로를 마스킹한다', () => {
    expect(
      safeUrlTarget('https://user:pass@discord.com/api/webhooks/99/my-token?key=secret#frag'),
    ).toEqual({
      host: 'discord.com',
      path: '/api/webhooks/***/***',
    });
    expect(safeUrlTarget('not-a-url')).toEqual({});
  });

  it('extractResponseDiagnostics는 진단 헤더만 추출하고 set-cookie·authorization을 제외한다', () => {
    const response = new Response('', {
      status: 405,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        Server: 'CloudFront',
        Via: '1.1 abc.cloudfront.net (CloudFront)',
        'X-Cache': 'Error from cloudfront',
        'X-Amzn-Waf-Action': 'captcha',
        'Cf-Ray': '12345-ICN',
        'Retry-After': '10',
        Location: 'https://www.yna.co.kr/view/1?secret=1',
        'Set-Cookie': 'session=private',
        Authorization: 'Bearer secret',
      },
    });

    const diag = extractResponseDiagnostics(response);
    expect(diag).toEqual({
      status: 405,
      contentType: 'text/html',
      server: 'CloudFront',
      via: '1.1 abc.cloudfront.net (CloudFront)',
      xCache: 'Error from cloudfront',
      wafAction: 'captcha',
      cfRay: '12345-ICN',
      retryAfter: '10',
      locationHost: 'www.yna.co.kr',
    });
    expect(JSON.stringify(diag)).not.toContain('session=private');
    expect(JSON.stringify(diag)).not.toContain('Bearer secret');
  });
});
