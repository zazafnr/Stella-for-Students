// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// Ein Mock für beide Anbieter: /gemini/... = Gemini (OpenAI-kompatibel), alles andere = OpenRouter
const seen: { url: string; auth: string; body: Record<string, any> }[] = [];
let geminiMode: 'ok' | 'tool' | '402' = 'ok';
const mock = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'good/model:free', supported_parameters: ['tools'] }] })); return; }
    if (req.url === '/gemini/chat/completions') {
      if (geminiMode === '402') {
        res.statusCode = 402;
        res.end(JSON.stringify([{ error: { code: 402, message: 'Your prepayment credits are depleted.', status: 'RESOURCE_EXHAUSTED' } }]));
        return;
      }
      const usage = { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1250, prompt_tokens_details: { cached_tokens: 400 } };
      if (geminiMode === 'tool') {
        res.end(JSON.stringify({ usage, choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
          id: 'call_1', type: 'function', function: { name: 'add_reminder', arguments: '{"text":"Mama anrufen"}' },
          extra_content: { google: { thought_signature: 'sig-123' } },
        }] } }] }));
        return;
      }
      res.end(JSON.stringify({ usage, choices: [{ message: { role: 'assistant', content: 'von Gemini' } }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'von OpenRouter' } }] }));
  });
});
await new Promise<void>((r) => mock.listen(0, r));
after(() => mock.close());
const base = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;

process.env.STELLA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'stella-gemini-'));
process.env.STELLA_SECRET = 'test-secret-1234567890';
process.env.OPENROUTER_API_KEY = 'or-test-key';
process.env.OPENROUTER_BASE_URL = base;
process.env.GEMINI_API_KEY = 'gemini-test-key';
process.env.GEMINI_BASE_URL = `${base}/gemini`;
delete process.env.ANTHROPIC_API_KEY;

const { complete, privateScope, LlmUnavailable, llmAvailable } = await import('./llm.ts');
const { costTotals } = await import('./costs.ts');
const { testKey, keyStatus } = await import('./keys.ts');

const calls = (prefix: string) => seen.filter((s) => s.url.startsWith(prefix) && s.url.endsWith('/chat/completions'));
const today = new Date().toISOString().slice(0, 10);

test('ohne Claude-Schlüssel antwortet Gemini – mit Kosten und wenig Denkaufwand', async () => {
  assert.ok(llmAvailable());
  const r = await complete([{ role: 'user', content: 'Hallo' }], undefined, { userId: 'u1' });
  assert.equal(r.message.content, 'von Gemini');
  assert.equal(r.model, 'gemini/gemini-3.8-flash');
  const req = calls('/gemini').at(-1)!;
  assert.equal(req.auth, 'Bearer gemini-test-key');
  assert.equal(req.body.model, 'gemini-3.8-flash');
  assert.equal(req.body.reasoning_effort, 'low');
  // 600 frische + 400 gecachte Eingabe, 250 Ausgabe (inkl. Denken) zum Listenpreis 1,50/7,50/0,15 $
  assert.equal(r.costMicroUsd, 600 * 1.5 + 250 * 7.5 + 400 * 0.15);
  assert.equal(costTotals(today, today).totalMicroUsd, r.costMicroUsd);
  assert.equal(calls('/chat').length, 0, 'OpenRouter wird nicht gefragt');
});

test('schwere Aufgaben denken mehr', async () => {
  await complete([{ role: 'user', content: 'Plane meine Woche' }], undefined, { tier: 'heavy' });
  assert.equal(calls('/gemini').at(-1)!.body.reasoning_effort, 'medium');
});

test('Werkzeug-Aufrufe behalten die thought_signature für die nächste Runde', async () => {
  geminiMode = 'tool';
  const tools = [{ type: 'function' as const, function: { name: 'add_reminder', description: 'Erinnerung', parameters: { type: 'object', properties: {} } } }];
  const first = await complete([{ role: 'user', content: 'Erinnere mich an Mama' }], tools);
  assert.equal(first.message.tool_calls?.[0]?.function.name, 'add_reminder');
  geminiMode = 'ok';
  await complete([
    { role: 'user', content: 'Erinnere mich an Mama' },
    { role: 'assistant', content: '', tool_calls: first.message.tool_calls },
    { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
  ], tools);
  const sent = calls('/gemini').at(-1)!.body.messages[1];
  assert.equal(sent.tool_calls[0].extra_content.google.thought_signature, 'sig-123');
});

test('vertrauliche Inhalte dürfen an Gemini (Bezahl-Anbieter)', async () => {
  const r = await complete([{ role: 'user', content: 'Mail-Inhalt' }], undefined, { private: true });
  assert.equal(r.message.content, 'von Gemini');
});

test('Guthaben leer: vertrauliche Inhalte gehen nie an Gratis-Modelle, auch nicht über privateScope', async () => {
  geminiMode = '402';
  const before = calls('/chat').length;
  await assert.rejects(privateScope.run(true, () => complete([{ role: 'user', content: 'Antwort auf eine Mail' }])), LlmUnavailable);
  assert.equal(calls('/chat').length, before, 'kein Aufruf bei OpenRouter');
  assert.equal(keyStatus().gemini.lastError, 'Guthaben bei Google aufgebraucht');
  // danach Pause: Gemini wird nicht bei jeder Anfrage erneut gefragt
  const geminiCalls = calls('/gemini').length;
  await assert.rejects(complete([{ role: 'user', content: 'nochmal' }], undefined, { private: true }), LlmUnavailable);
  assert.equal(calls('/gemini').length, geminiCalls);
});

test('Guthaben leer: Gratis-Modelle nur, wenn der Owner den Notfall erlaubt', async () => {
  await assert.rejects(complete([{ role: 'user', content: 'Hallo' }]), LlmUnavailable);
  const { setServerAiSettings } = await import('./keys.ts');
  setServerAiSettings({ allowFreeFallback: true });
  const r = await complete([{ role: 'user', content: 'Hallo' }]);
  assert.equal(r.message.content, 'von OpenRouter');
  setServerAiSettings({ allowFreeFallback: false });
});

test('Schlüssel-Test meldet ein leeres Guthaben verständlich', async () => {
  const r = await testKey('gemini');
  assert.equal(r.ok, false);
  assert.match(r.message, /Guthaben/);
  geminiMode = 'ok';
  assert.equal((await testKey('gemini')).ok, true);
});
