import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_ARTICLE_BYTES,
  enrichSelectedArticles,
  extractFirstHtmlImageUrl,
  extractMainArticleText,
  extractOgImageUrl,
  isSafePublicHttpUrl,
  MAX_ARTICLE_REDIRECTS,
  stripHtmlToText,
} from '../src/shared/article.js';
import { createLogger } from '../src/shared/logger.js';
import type { NewsSourceId, RawNewsItem } from '../src/shared/types.js';

type Fetch = typeof globalThis.fetch;

const BODY = '본문 문장은 충분히 길게 작성되어 있습니다. '.repeat(6).trim();
const PAGE = `<article><p>${BODY}</p></article>`;

function item(source: NewsSourceId, overrides: Partial<RawNewsItem> = {}): RawNewsItem {
  return {
    id: `${source}:1`,
    source,
    sourceName: source,
    category: source === 'yna' || source === 'google-news' ? 'society' : 'dev',
    title: '제목',
    link: 'https://www.yna.co.kr/view/A',
    snippet: '짧은 요약',
    ...overrides,
  };
}

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { 'Content-Type': 'text/html;charset=UTF-8', ...headers } });

const redirect = (location?: string, status = 302) =>
  new Response('', { status, headers: location ? { Location: location } : {} });

async function enrich(
  input: RawNewsItem,
  response: () => Response = () => html(PAGE),
  options: { maxBytes?: number } = {},
) {
  const fetch = vi.fn<Fetch>(async () => response());
  const [result] = await enrichSelectedArticles([input], { fetch, ...options });
  return { result: result!, fetch };
}

describe('stripHtmlToText', () => {
  it('숨김 블록과 주석을 지우고 블록 태그는 개행으로 남긴다', () => {
    const input =
      '<script>alert(1)</script><style>a{}</style><noscript>n</noscript><svg><text>s</text></svg>' +
      '<!-- 주석 --><p>첫   줄</p><div>둘째<br/>셋째</div>';
    expect(stripHtmlToText(input)).toBe('첫 줄\n둘째\n셋째');
  });

  it('self-closing svg 뒤의 본문은 남긴다', () => {
    expect(stripHtmlToText('<svg class="i"/>본문')).toBe('본문');
  });

  it('엔티티를 한 번만 디코딩하고 범위를 벗어난 숫자는 그대로 둔다', () => {
    expect(stripHtmlToText('&lsquo;A&rsquo;&nbsp;&amp;&#44032;&#xAC00;&hellip;')).toBe(
      '‘A’ &가가…',
    );
    expect(stripHtmlToText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    expect(stripHtmlToText('&#99999999; &unknown;')).toBe('&#99999999; &unknown;');
  });

  it('대문자 이름 엔티티도 디코딩한다', () => {
    expect(stripHtmlToText('A&NBSP;&AMP;&Lt;')).toBe('A &<');
  });
});

describe('extractMainArticleText', () => {
  it('가장 긴 article을 고르고 보일러플레이트를 지운다', () => {
    const page = `<header><p>머리말 문단은 스무 글자를 넘게 적었습니다.</p></header>
      <article class="story-summary"><p>AI가 만든 세 줄 요약 안내 문구입니다. 참고만 하세요.</p></article>
      <article id="articleWrap">
        <p>${BODY}</p>
        <p>제보는 카카오톡 okjebo로 보내주시기 바랍니다.</p>
        <p>&lt;저작권자(c) 연합뉴스, 무단 전재-재배포, AI 학습 및 활용 금지&gt;</p>
        <p>행사 모습 [업체 제공. 재판매 및 DB 금지]</p>
      </article>`;
    expect(extractMainArticleText(page, 'yna')).toBe(BODY);
  });

  it('article이 부족하면 main, main도 부족하면 전체 p를 쓴다', () => {
    const short = '<article><p>짧은 안내 문단이지만 스무 자는 넘습니다.</p></article>';
    expect(extractMainArticleText(`${short}<main><p>${BODY}</p></main>`, 'yna')).toBe(BODY);
    expect(extractMainArticleText(`${short}<div><p>${BODY}</p></div>`, 'yna')).toContain(BODY);
  });

  it.each([
    '<meta property="og:description" content="오픈그래프 &amp; 설명">',
    '<meta content="오픈그래프 &amp; 설명" property="og:description" />',
    "<meta name='description' content='오픈그래프 &amp; 설명'>",
    "<meta content='오픈그래프 &amp; 설명' name='description'>",
  ])('본문이 없으면 meta 설명을 쓴다 (%#)', (meta) => {
    expect(extractMainArticleText(`<head>${meta}</head><body></body>`, 'yna')).toBe(
      '오픈그래프 & 설명',
    );
  });

  it('og:description이 meta description보다 먼저다', () => {
    const page =
      '<meta name="description" content="일반"><meta property="og:description" content="OG">';
    expect(extractMainArticleText(page, 'yna')).toBe('OG');
  });

  it('짧은 본문보다 더 짧은 meta 설명은 본문을 덮어쓰지 않는다', () => {
    const body = '가'.repeat(45);
    const meta = `<meta name="description" content="${'나'.repeat(20)}">`;
    expect(extractMainArticleText(`${meta}<article><p>${body}</p></article>`, 'yna')).toBe(body);
  });

  it.each(['<article/>', '<main />', '<p/>'])(
    'self-closing %s는 여는 태그로 보지 않는다',
    (tag) => {
      const name = /\w+/.exec(tag)![0];
      const inner = '안쪽 문단은 스무 글자를 넘도록 충분히 적었습니다.';
      const outside = '바깥 문단은 안쪽보다 더 길게, 스무 글자를 훌쩍 넘도록 충분히 적었습니다.';
      const block = name === 'p' ? inner : `<p>${inner}</p>`;
      const page = `${tag}<div>${outside}</div><${name}>${block}</${name}>`;
      expect(extractMainArticleText(page, 'yna')).toBe(inner);
    },
  );

  it('1,500 코드 포인트로 자르고 서로게이트 쌍을 보존한다', () => {
    const text = extractMainArticleText(`<article><p>${'😀'.repeat(2000)}</p></article>`, 'yna');
    expect(text).toBe('😀'.repeat(1500));
  });
});

describe('enrichSelectedArticles', () => {
  const rich = '가'.repeat(200);

  it.each(['toss-tech', 'geeknews'] as const)(
    '%s 200자 이상 richContent는 요청 없이 쓴다',
    async (s) => {
      const { result, fetch } = await enrich(item(s, { richContent: rich }));
      expect(result).toMatchObject({ articleText: rich, contentSource: 'rss_rich' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['geeknews', 'google-news'] as const)('%s는 요청을 생략한다', async (source) => {
    const { result, fetch } = await enrich(item(source, { richContent: '가'.repeat(199) }));
    expect(result).toMatchObject({ articleText: '짧은 요약', contentSource: 'snippet_fallback' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('yna는 본문을 가져오고 입력 순서를 유지한다', async () => {
    const fetch = vi.fn<Fetch>(async () => html(PAGE));
    const results = await enrichSelectedArticles([item('yna'), item('google-news')], { fetch });
    expect(results.map(({ contentSource }) => contentSource)).toEqual([
      'fetched',
      'snippet_fallback',
    ]);
    expect(results[0]!.articleText).toBe(BODY);
  });

  it.each([
    ['40자 미만', '<p>스무 자를 겨우 넘기는 짧은 문단입니다.</p>', '짧음'],
    ['snippet 이하 길이', PAGE, '가'.repeat(BODY.length)],
  ])('추출 결과가 %s이면 fallback', async (_name, page, snippet) => {
    const { result } = await enrich(item('yna', { snippet }), () => html(page));
    expect(result.contentSource).toBe('snippet_fallback');
  });

  it.each([
    'http://localhost/a',
    'http://api.internal/a',
    'http://printer.local/a',
    'http://127.0.0.1/a',
    'http://2130706433/a',
    'http://169.254.169.254/latest',
    'http://10.0.0.1/a',
    'http://172.16.0.1/a',
    'http://192.168.0.1/a',
    'http://100.64.0.1/a',
    'http://0.0.0.0/a',
    'http://[::1]/a',
    'http://[fd00::1]/a',
    'http://[fe80::1]/a',
    'http://[::ffff:127.0.0.1]/a',
    'file:///etc/passwd',
    'https://user:pw@www.yna.co.kr/a',
    'https://evil.example.com/a',
    'https://127.0.0.1.nip.io/a',
    'https://evilyna.co.kr/a',
    'https://www.yna.co.kr.evil.example.com/a',
  ])('SSRF 대상 %s는 요청하지 않는다', async (link) => {
    const { result, fetch } = await enrich(item('yna', { link }));
    expect(result.contentSource).toBe('snippet_fallback');
    expect(fetch).not.toHaveBeenCalled();
  });

  // 허용 호스트 검사에 가려지지 않도록 IP 검사는 직접 확인한다.
  it.each([
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '198.19.255.255',
    '192.0.0.1',
    '[ff02::1]',
    '[64:ff9b::1]',
    '[::7f00:1]',
    '[100::1]',
  ])('비공개 대역 %s는 안전하지 않다', (host) => {
    expect(isSafePublicHttpUrl(`http://${host}/a`)).toBe(false);
  });

  it.each(['fda.example.com', '198.20.0.1', '192.0.1.1', '223.255.255.255', '[2001:db8::1]'])(
    '공개 주소 %s는 차단하지 않는다',
    (host) => {
      expect(isSafePublicHttpUrl(`http://${host}/a`)).toBe(true);
    },
  );

  it.each([301, 302, 303, 307, 308])('%i 상대 경로 리다이렉트를 따라간다', async (status) => {
    const fetch = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(redirect('/view/B', status))
      .mockResolvedValueOnce(html(PAGE));
    const [result] = await enrichSelectedArticles([item('yna')], { fetch });
    expect(result!.contentSource).toBe('fetched');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://www.yna.co.kr/view/A',
      'https://www.yna.co.kr/view/B',
    ]);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it('사설 주소를 거치는 리다이렉트는 그 주소를 요청하지 않는다', async () => {
    const fetch = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(redirect('http://127.0.0.1/admin'))
      .mockResolvedValueOnce(redirect('https://www.yna.co.kr/view/B'));
    const [result] = await enrichSelectedArticles([item('yna')], { fetch });
    expect(result!.contentSource).toBe('snippet_fallback');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://www.yna.co.kr/view/A']);
  });

  it('최대 hop까지는 따라가고 넘으면 fallback', async () => {
    let calls = 0;
    const within = await enrich(item('yna'), () =>
      ++calls <= MAX_ARTICLE_REDIRECTS ? redirect('/view/B') : html(PAGE),
    );
    expect(within.result.contentSource).toBe('fetched');

    const over = await enrich(item('yna'), () => redirect('/view/B'));
    expect(over.result.contentSource).toBe('snippet_fallback');
    expect(over.fetch).toHaveBeenCalledTimes(MAX_ARTICLE_REDIRECTS + 1);
  });

  it('Location이 없는 리다이렉트는 fallback', async () => {
    const { result, fetch } = await enrich(item('yna'), () => redirect());
    expect(result.contentSource).toBe('snippet_fallback');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'Content-Length 초과',
      () => html(PAGE, { 'Content-Length': String(DEFAULT_MAX_ARTICLE_BYTES + 1) }),
      {},
    ],
    ['스트리밍 누적 초과', () => html(PAGE), { maxBytes: 100 }],
  ])('%s면 취소 후 fallback', async (_name, response, options) => {
    const { result } = await enrich(item('yna'), response, options);
    expect(result.contentSource).toBe('snippet_fallback');
  });

  it.each<[string, () => Response]>([
    ['403', () => new Response('', { status: 403 })],
    ['500', () => new Response('', { status: 500 })],
    ['비텍스트 Content-Type', () => html(PAGE, { 'Content-Type': 'application/pdf' })],
    [
      '타임아웃',
      () => {
        throw new DOMException('timeout', 'TimeoutError');
      },
    ],
    [
      '네트워크 오류',
      () => {
        throw new TypeError('network');
      },
    ],
  ])('%s는 예외 없이 fallback', async (_name, response) => {
    const { result } = await enrich(item('yna'), response);
    expect(result).toMatchObject({ articleText: '짧은 요약', contentSource: 'snippet_fallback' });
  });

  it('요청·응답·폴백 사유·요약 로그를 남긴다', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('test.article', { sink });

    await enrichSelectedArticles([item('yna')], {
      fetch: vi.fn<typeof globalThis.fetch>(
        async () => new Response('', { status: 405, headers: { Server: 'CloudFront' } }),
      ),
      logger,
    });
    const infoLogs = sink.log.mock.calls.flat().join('\n');
    const warnLogs = sink.warn.mock.calls.flat().join('\n');
    expect(infoLogs).toContain('article.enrich.start');
    expect(infoLogs).toContain('article.request');
    expect(infoLogs).toContain('fallbackReason=http_status');
    expect(infoLogs).toContain('article.enrich.summary');
    expect(warnLogs).toContain('article.response');
    expect(warnLogs).toContain('status=405');
    expect(warnLogs).toContain('server=CloudFront');
  });
});

const ogMeta = (content: string) => `<meta property="og:image" content="${content}">`;
const twitterMeta = (content: string) => `<meta name="twitter:image" content="${content}">`;
const base = 'https://www.yna.co.kr/view/A';

describe('extractOgImageUrl', () => {
  it('og:image를 twitter:image보다 먼저 쓴다', () => {
    const page =
      twitterMeta('https://img.example.com/t.png') + ogMeta('https://img.example.com/o.png');
    expect(extractOgImageUrl(page)).toBe('https://img.example.com/o.png');
  });

  it('og:image가 없으면 twitter:image를 쓴다', () => {
    expect(extractOgImageUrl(twitterMeta('https://img.example.com/t.png'))).toBe(
      'https://img.example.com/t.png',
    );
  });

  it('상대 URL은 baseUrl 기준으로 해석한다', () => {
    expect(extractOgImageUrl(ogMeta('/img/a.png'), base)).toBe('https://www.yna.co.kr/img/a.png');
  });

  it('&amp; 엔티티를 디코딩한다', () => {
    expect(extractOgImageUrl(ogMeta('https://img.example.com/a?x=1&amp;y=2'))).toBe(
      'https://img.example.com/a?x=1&y=2',
    );
  });

  it.each(['script', 'noscript'])('<%s> 안의 meta는 무시한다', (tag) => {
    const hidden = `<${tag}>${ogMeta('https://img.example.com/hidden.png')}</${tag}>`;
    expect(extractOgImageUrl(hidden)).toBeUndefined();
    expect(extractOgImageUrl(hidden + ogMeta('https://img.example.com/real.png'))).toBe(
      'https://img.example.com/real.png',
    );
  });

  it.each(['', '   '])('content %j는 baseUrl로 해석하지 않는다', (content) => {
    expect(extractOgImageUrl(ogMeta(content), base)).toBeUndefined();
  });

  it.each([
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'http://127.0.0.1/a.png',
    'http://10.0.0.1/a.png',
  ])('%s는 차단한다', (content) => {
    expect(extractOgImageUrl(ogMeta(content), base)).toBeUndefined();
  });
});

describe('extractOgImageUrl 폴백', () => {
  const blocked = ogMeta('http://127.0.0.1/a.png');

  it('첫 og:image가 차단되면 후속 og:image를 쓴다', () => {
    const page =
      blocked +
      twitterMeta('https://img.example.com/t.png') +
      ogMeta('https://img.example.com/2.png');
    expect(extractOgImageUrl(page)).toBe('https://img.example.com/2.png');
  });

  it('og:image가 모두 차단되면 안전한 twitter:image를 쓴다', () => {
    const page =
      blocked + twitterMeta('http://10.0.0.1/t.png') + twitterMeta('https://img.example.com/t.png');
    expect(extractOgImageUrl(page)).toBe('https://img.example.com/t.png');
  });
});

describe('extractFirstHtmlImageUrl', () => {
  const real = 'https://img.example.com/real.png';

  it('data:·사설 IP·빈 src를 건너뛴다', () => {
    const page = `<img src="data:image/png;base64,AAAA"><img src="http://192.168.0.1/a.png"><img src=""><img src='${real}'>`;
    expect(extractFirstHtmlImageUrl(page, base)).toBe(real);
  });

  it('data-src는 무시한다', () => {
    const page = `<img data-src="https://img.example.com/lazy.png"><img data-src="x.png" src=${real}>`;
    expect(extractFirstHtmlImageUrl(page, base)).toBe(real);
  });

  it.each(['&#38;', '&amp;'])('%s 엔티티를 디코딩한다', (entity) => {
    expect(extractFirstHtmlImageUrl(`<img src="${real}?a=1${entity}b=2">`)).toBe(`${real}?a=1&b=2`);
  });

  it.each(['script', 'noscript'])('<%s> 안의 img는 무시한다', (tag) => {
    const hidden = `<${tag}><img src="https://img.example.com/hidden.png"></${tag}>`;
    expect(extractFirstHtmlImageUrl(hidden)).toBeUndefined();
    expect(extractFirstHtmlImageUrl(`${hidden}<img src="${real}">`)).toBe(real);
  });
});

describe('enrichSelectedArticles thumbnailUrl', () => {
  const meta = '<meta property="og:image" content="/img/og.png">';
  const ogUrl = 'https://www.yna.co.kr/img/og.png';

  it('RSS 썸네일이 없으면 og:image로 채운다', async () => {
    const { result } = await enrich(item('yna'), () => html(meta + PAGE));
    expect(result).toMatchObject({ contentSource: 'fetched', thumbnailUrl: ogUrl });
  });

  it('short_body 폴백에서도 추출한 썸네일을 보존한다', async () => {
    const { result } = await enrich(item('yna'), () => html(meta));
    expect(result).toMatchObject({ contentSource: 'snippet_fallback', thumbnailUrl: ogUrl });
  });

  it.each([
    ['fetched', meta + PAGE],
    ['snippet_fallback', meta],
  ])('%s에서도 RSS 썸네일을 덮어쓰지 않는다', async (contentSource, page) => {
    const thumbnailUrl = 'https://img.example.com/rss.png';
    const { result } = await enrich(item('yna', { thumbnailUrl }), () => html(page));
    expect(result).toMatchObject({ contentSource, thumbnailUrl });
  });
});
