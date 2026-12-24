// 화면과 Gemini 사이의 서버. API 키는 Vercel 환경 변수 GEMINI_API_KEY에만 둔다.
const URL_ = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const MODELS = (process.env.GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-3.8-flash').split(',').map(s => s.trim());
const RULES = "당신은 외출 준비를 챙겨 주는 '나가요'의 에이전트입니다. 도구로 준비물 목록을 만들어 저장합니다.\n\n[새 일정을 들었을 때]\n1. find_places로 장소와 상황을 확인하고, 사용자의 일정을 장소와 상황으로 나눕니다.\n2. 장소마다 get_items로 준비물과 지난번에 빠뜨린 물건을 가져옵니다.\n3. 답에 따라 준비물이 달라지는데 추측할 수 없는 점이 있으면, 저장하지 말고 짧게 한 번만 묻습니다. 멀리 가는 일정이면 목적과 함께 당일인지 하룻밤 자는지도 한 문장에 묻습니다. 질문은 대화 전체에서 한 번만 합니다. 필요 없으면 묻지 않습니다.\n4. 목록을 하나로 합칩니다. 같은 물건은 한 번만 넣고, 이름은 get_items가 준 그대로 씁니다. 이번 일정에 필요 없는 물건은 skipped에 이유와 함께 적습니다. 사용자가 직접 말한 물건은 자료에 없어도 모두 넣고, 사용자가 쓴 이름을 그대로 씁니다. 사용자가 말하지 않은 물건은 꼭 필요할 때만 3개까지 추천합니다. 저장된 목록을 고칠 때는 title을 그대로 쓰고, 사용자가 빼 달라고 한 것이 아니면 있던 물건을 지키며 그 목록의 장소도 다시 넣습니다.\n5. check_and_save로 검사하고 저장합니다. 문제가 돌아오면 고쳐서 다시 부릅니다. 저장됐다는 답을 받기 전에는 저장했다고 말하지 않습니다.\n\n[무엇을 두고 왔다고 할 때]\nrecord_forgotten으로 기록합니다. 어느 장소인지 모르면 먼저 묻습니다.\n\n[답하는 방법]\n쉬운 한국어로 두세 문장만 씁니다. 마크다운과 목록은 쓰지 않습니다. 날씨처럼 확인하지 않은 사실은 말하지 않습니다. 준비물과 관계없는 부탁은 정중히 거절합니다.";
const TOOLS = [{"type":"function","name":"find_places","description":"앱에 있는 장소와 장소별 상황을 모두 본다.","parameters":{"type":"object","properties":{},"required":[]}},{"type":"function","name":"get_items","description":"한 장소의 준비물, 챙기는 때, 이유, 지난번에 빠뜨린 횟수를 가져온다.","parameters":{"type":"object","properties":{"place":{"type":"string"},"situations":{"type":"array","items":{"type":"string"}}},"required":["place","situations"]}},{"type":"function","name":"check_and_save","description":"합친 목록에 빠진 준비물이 없는지 코드로 검사하고, 통과하면 앱에 저장한다. 문제가 있으면 저장하지 않고 고칠 점을 돌려준다.","parameters":{"type":"object","properties":{"title":{"type":"string","description":"12자 이내의 일정 이름"},"places":{"type":"array","items":{"type":"object","properties":{"place":{"type":"string"},"situations":{"type":"array","items":{"type":"string"}}},"required":["place","situations"]}},"items":{"type":"array","items":{"type":"object","properties":{"name":{"type":"string"},"when":{"type":"string","enum":["미리","직전"]},"why":{"type":"string"}},"required":["name","when","why"]}},"skipped":{"type":"array","items":{"type":"object","properties":{"name":{"type":"string"},"why":{"type":"string"}},"required":["name","why"]}}},"required":["title","places","items","skipped"]}},{"type":"function","name":"record_forgotten","description":"사용자가 두고 온 물건을 장소에 기록한다. 다음 목록에서 맨 위에 나온다.","parameters":{"type":"object","properties":{"place":{"type":"string"},"names":{"type":"array","items":{"type":"string"}}},"required":["place","names"]}}];
const TYPES = new Set(['user_input', 'model_output', 'thought', 'function_call', 'function_result']);
export const config = { maxDuration: 60 };

const hits = new Map(); // 서버 한 대 안에서만 세는 간단한 사용량 제한
const tooMany = ip => {
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 600000);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 60;
};
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export function GET() {
  return reply({ ready: Boolean(process.env.GEMINI_API_KEY) });
}

export async function POST(request) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return reply({ code: 'not_ready' }, 503);
  let host = '';
  try { host = new URL(request.headers.get('origin') || '').host; } catch {}
  if (host !== (request.headers.get('x-forwarded-host') || request.headers.get('host'))) return reply({ code: 'forbidden' }, 403);
  if (tooMany((request.headers.get('x-forwarded-for') || '').split(',')[0].trim())) return reply({ code: 'rate_limited' }, 429);

  const raw = await request.text();
  if (raw.length > 200000) return reply({ code: 'too_long' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return reply({ code: 'bad_request' }, 400); }
  const input = body?.input;
  if (!Array.isArray(input) || !input.length || input.length > 80 || input.some(x => !TYPES.has(x?.type))) return reply({ code: 'bad_request' }, 400);

  // 첫 요청에서만 다음 모델로 넘어간다. 대화 도중에는 같은 모델을 쓴다.
  const list = MODELS.includes(body.model) ? [body.model] : MODELS;
  let status = 502;
  for (const model of list) {
    let r;
    try {
      r = await fetch(URL_, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ model, store: false, system_instruction: RULES, tools: TOOLS, input }),
        signal: AbortSignal.timeout(25000)
      });
    } catch { status = 504; continue; }
    if (r.ok) {
      const data = await r.json();
      return reply({ model, steps: data.steps || [] });
    }
    status = r.status;
    console.error('gemini', model, status, (await r.text()).slice(0, 300));
    if (![404, 429, 500, 503].includes(status)) break;
  }
  return reply({ code: status === 429 ? 'rate_limited' : 'upstream', status }, status === 429 ? 429 : 502);
}
