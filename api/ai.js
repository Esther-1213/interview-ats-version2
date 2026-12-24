// Claude를 대신 불러 주는 서버. API 키는 Vercel 환경 변수에만 두고 브라우저로 보내지 않습니다.
import { createHash, timingSafeEqual } from 'node:crypto';

const env = (k) => (process.env[k] || '').trim();
const fail = (status, code) => Response.json({ code }, { status, headers: { 'cache-control': 'no-store' } });
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const num = (k, d) => (Number(env(k)) > 0 ? Number(env(k)) : d);

// 하루 사용 횟수. Redis를 연결하면 정확히 세고, 없으면 서버 한 대 안에서만 대략 셉니다.
const local = new Map();
async function count(key, limit) {
  const url = env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
  const token = env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
  if (url && token) {
    const r = await fetch(url + '/pipeline', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify([['INCR', key], ['EXPIRE', key, 172800]]),
    });
    if (!r.ok) throw new Error('redis ' + r.status);
    return (await r.json())[0].result <= limit;
  }
  if (local.size > 5000) local.clear();
  const n = (local.get(key) || 0) + 1;
  local.set(key, n);
  return n <= limit;
}

export async function POST(request) {
  const key = env('ANTHROPIC_API_KEY'), code = env('ACCESS_CODE');
  if (!key || !code) return fail(503, 'not_ready');
  const origin = request.headers.get('origin'), host = request.headers.get('host');
  if (origin && new URL(origin).host !== host) return fail(403, 'forbidden');

  const raw = await request.text();
  if (raw.length > 200000) return fail(413, 'too_long');
  let b;
  try { b = JSON.parse(raw); } catch { return fail(400, 'bad'); }
  if (typeof b?.code !== 'string' || !same(b.code.trim(), code)) return fail(401, 'wrong_code');
  if (!Array.isArray(b.messages) || !b.messages.length || b.messages.length > 60) return fail(400, 'bad');

  try {
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const ip = createHash('sha256').update((request.headers.get('x-forwarded-for') || '').split(',')[0].trim() + day).digest('hex').slice(0, 16);
    if (!(await count(`ai:${day}:${ip}`, num('DAILY_LIMIT_PER_PERSON', 80)))) return fail(429, 'daily_limit');
    if (!(await count(`ai:${day}:all`, num('DAILY_LIMIT_TOTAL', 400)))) return fail(429, 'daily_limit');

    const body = {
      model: env('CLAUDE_MODEL') || 'claude-sonnet-5-6',
      max_tokens: 16000,
      messages: b.messages,
      output_config: { effort: b.effort === 'low' ? 'low' : 'medium' },
    };
    if (Array.isArray(b.tools) && b.tools.length && b.tools.length <= 10) body.tools = b.tools;
    const r = await fetch((env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(110000),
    });
    const v = await r.json().catch(() => null);
    if (!r.ok || !v) {
      // 입력 내용은 남기지 않고 오류 종류만 기록합니다.
      console.error('claude', r.status, v?.error?.type, v?.error?.message?.slice(0, 200));
      return fail(r.status === 429 || r.status === 529 ? 429 : 502, r.status === 429 || r.status === 529 ? 'rate_limited' : r.status === 401 ? 'not_ready' : 'upstream');
    }
    return Response.json({ content: v.content, stop_reason: v.stop_reason }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    console.error('ai', e?.name, e?.message?.slice(0, 200));
    return fail(502, 'upstream');
  }
}
