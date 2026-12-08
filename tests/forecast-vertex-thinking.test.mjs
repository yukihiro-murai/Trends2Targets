#!/usr/bin/env node
/*
 * forecast-vertex-thinking.test.mjs — A-4 の Vertex AI への問い合わせで、思考の指定と出力の上限がモデルに合うことを確かめる。
 *
 *   Gemini 3 以降（gemini-3.8-flash・gemini-4-hydrogen）: thinkingConfig.thinkingLevel = LOW、上限 16384（思考の分の余裕 8192 を足す）
 *   2.x 以前（gemini-2.5-flash など）: thinkingLevel を送らない、上限は前と同じ 8192
 *
 * 2026-12-08: hydrogen は思考を指定しないと HIGH になり、上限 8192 では Web 調査が思考だけで MAX_TOKENS になり本文 0 字だった
 * （LOW・16384 なら 4 話題とも STOP）。Web 調査（callVertexGeminiGrounded_）と構造化（callVertexGeminiStructured_）の両方を見る。
 * 新しい計画の CONFIG の既定モデルが gemini-4-hydrogen であることも確かめる。
 *
 * GAS は使わない。問い合わせ（vertexPostJson_）は送らずに、送ろうとした中身だけを控える。
 *
 *   node tests/forecast-vertex-thinking.test.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agentSrc = await readFile(path.join(root, 'Forecast_Agent.js'), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  let depth = 0;
  for (let p = src.indexOf('{', start); p < src.length; p++) {
    if (src[p] === '{') depth++;
    else if (src[p] === '}') { depth--; if (depth === 0) return src.slice(start, p + 1); }
  }
  throw new Error(`${name} not closed`);
}

const names = ['vertexHost_', 'vertexUsesThinkingLevel_', 'vertexMaxOutputTokens_', 'callVertexGeminiGrounded_', 'callVertexGeminiStructured_',
  'extractGeminiText_', 'extractGeminiUsage_', 'extractGeminiFinishReason_'];
const sent = [];   // vm の中で作った値は別の realm なので、比べるときは文字にする
const ctx = vm.createContext({
  parseJsonObjectFromText_: txt => JSON.parse(txt),   // ここでは問い合わせの中身だけを見る（JSON の読み取りは別の関数の役目）
  // 送らずに控える。Web 調査は本文、構造化は JSON の本文を返す
  vertexPostJson_: (endpoint, payload) => {
    sent.push({ endpoint, payload });
    const text = payload.generationConfig && payload.generationConfig.responseMimeType ? '{"topic":"Market"}' : 'ok';
    return { ok: true, code: 200, json: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: {} }, error: '' };
  },
  readVertexConfig_: () => { throw new Error('config は opt で渡す'); }
});
vm.runInContext(names.map(n => extractFunction(agentSrc, n)).join('\n\n'), ctx);

const cfgOf = model => ({ projectId: 'p', location: 'global', geminiModel: model });
const lastGen = () => sent[sent.length - 1].payload.generationConfig;

const CASES = [
  { model: 'gemini-4-hydrogen', thinking: true, max: 16384 },
  { model: 'gemini-3.8-flash', thinking: true, max: 16384 },
  { model: 'Gemini-3-pro-preview', thinking: true, max: 16384 },
  { model: 'gemini-3', thinking: true, max: 16384 },
  { model: 'gemini-12-future', thinking: true, max: 16384 },
  { model: 'gemini-2.5-flash', thinking: false, max: 8192 },
  { model: 'gemini-1.5-pro', thinking: false, max: 8192 },
  { model: 'gemini-30x', thinking: false, max: 8192 },   // 区切り（. - 末尾）が無い名前は数字だけで決めない
  { model: '', thinking: false, max: 8192 }
];

for (const c of CASES) {
  assert.equal(ctx.vertexUsesThinkingLevel_(c.model), c.thinking, `思考の指定: ${c.model}`);
  assert.equal(ctx.vertexMaxOutputTokens_(c.model), c.max, `上限: ${c.model}`);

  const g = ctx.callVertexGeminiGrounded_('調べて', { config: cfgOf(c.model) });
  assert.equal(g.ok, true, `Web 調査: ${c.model}`);
  assert.equal(lastGen().maxOutputTokens, c.max, `Web 調査の上限: ${c.model}`);
  assert.equal(JSON.stringify(lastGen().thinkingConfig), JSON.stringify(c.thinking ? { thinkingLevel: 'LOW' } : undefined), `Web 調査の思考: ${c.model}`);
  assert.equal(Object.keys(sent[sent.length - 1].payload.tools[0]).join(','), 'googleSearch', `Web 調査は googleSearch: ${c.model}`);

  const s = ctx.callVertexGeminiStructured_('構造化して', '材料', { config: cfgOf(c.model) });
  assert.equal(s.ok, true, `構造化: ${c.model}`);
  assert.equal(lastGen().maxOutputTokens, c.max, `構造化の上限: ${c.model}`);
  assert.equal(lastGen().responseMimeType, 'application/json', `構造化は JSON: ${c.model}`);
  assert.equal(JSON.stringify(lastGen().thinkingConfig), JSON.stringify(c.thinking ? { thinkingLevel: 'LOW' } : undefined), `構造化の思考: ${c.model}`);
}

// hydrogen は global の問い合わせ先（場所の名前の付かない aiplatform.googleapis.com）
ctx.callVertexGeminiGrounded_('調べて', { config: cfgOf('gemini-4-hydrogen') });
assert.equal(sent[sent.length - 1].endpoint,
  'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent');

// 新しい計画の CONFIG の既定（buildCONFIG_ の行）
const seed = agentSrc.match(/\['VERTEX_GEMINI_MODEL（[^']*）', '([^']+)'\]/);
assert.ok(seed, 'CONFIG の VERTEX_GEMINI_MODEL の既定の行');
assert.equal(seed[1], 'gemini-4-hydrogen');

console.log(`ok: forecast-vertex-thinking（${CASES.length} モデル × Web 調査・構造化、既定モデル）`);
