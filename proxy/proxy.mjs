// Gemini-to-OpenRouter Proxy: Disguises Qwen Flash as Google Gemini API
// Compatible with both Google Vertex AI REST (:generateContent) and Gemini AI Studio REST.
import http from 'node:http';

const PORT = parseInt(process.env.PORT || '4000', 10);
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'qwen/qwen3.7-plus';
const DEFAULT_CHAIN = [
  OPENROUTER_MODEL,
  'qwen/qwen3.7-flash',
  'qwen/qwen3.6-flash',
];
const MODEL_CHAIN = process.env.MODEL_CHAIN
  ? process.env.MODEL_CHAIN.split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_CHAIN;
const OPENROUTER_URL = process.env.OPENROUTER_URL || 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '45000', 10);

if (!OPENROUTER_API_KEY) {
  console.warn('[proxy WARN] OPENROUTER_API_KEY is not set! Requests to OpenRouter will fail unless set in environment.');
}

console.log(`[proxy] Initializing Gemini -> OpenRouter proxy. Model chain: ${MODEL_CHAIN.join(' -> ')}, Port: ${PORT}`);

export function geminiToOpenAi(geminiReq, targetModel = OPENROUTER_MODEL) {
  const messages = [];
  let toolCallCounter = 0;
  const toolNameToId = new Map();

  // 1. System instructions with Prompt Caching support
  if (geminiReq.systemInstruction?.parts) {
    const sysText = geminiReq.systemInstruction.parts
      .map((p) => p.text || '')
      .filter(Boolean)
      .join('\n\n');
    if (sysText) {
      const splitMarker = '=== КОНТЕКСТ ТЕКУЩЕГО ДИАЛОГА ===';
      const markerIdx = sysText.indexOf(splitMarker);
      if (markerIdx > 500) {
        const staticCore = sysText.slice(0, markerIdx).trimEnd();
        const dynamicTail = sysText.slice(markerIdx);
        messages.push({
          role: 'system',
          content: [
            {
              type: 'text',
              text: staticCore,
              cache_control: { type: 'ephemeral' },
            },
            {
              type: 'text',
              text: dynamicTail,
            },
          ],
        });
      } else if (sysText.length > 4000) {
        messages.push({
          role: 'system',
          content: [
            {
              type: 'text',
              text: sysText,
              cache_control: { type: 'ephemeral' },
            },
          ],
        });
      } else {
        messages.push({ role: 'system', content: sysText });
      }
    }
  }

  // 2. Contents
  for (const content of geminiReq.contents || []) {
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = content.parts || [];

    // Check if this content contains function responses
    const functionResponses = parts.filter((p) => p.functionResponse != null);
    if (functionResponses.length > 0) {
      for (const fr of functionResponses) {
        const name = fr.functionResponse.name;
        const callId = toolNameToId.get(name) || `call_${++toolCallCounter}`;
        const respData = fr.functionResponse.response;
        const respText = typeof respData === 'string' ? respData : JSON.stringify(respData ?? {});
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: respText,
        });
      }
      continue;
    }

    // Check if this content contains function calls (assistant)
    const functionCalls = parts.filter((p) => p.functionCall != null);
    if (role === 'assistant' && functionCalls.length > 0) {
      const toolCalls = [];
      for (const fc of functionCalls) {
        const callId = `call_${++toolCallCounter}`;
        toolNameToId.set(fc.functionCall.name, callId);
        toolCalls.push({
          id: callId,
          type: 'function',
          function: {
            name: fc.functionCall.name,
            arguments: JSON.stringify(fc.functionCall.args || {}),
          },
        });
      }
      const textPart = parts.find((p) => p.text && !p.thought);
      messages.push({
        role: 'assistant',
        content: textPart ? textPart.text : null,
        tool_calls: toolCalls,
      });
      continue;
    }

    // Regular user or assistant message (may be multimodal)
    const textParts = parts.filter((p) => typeof p.text === 'string' && !p.thought);
    const mediaParts = parts.filter((p) => p.inlineData != null);

    if (mediaParts.length > 0) {
      const contentArray = [];
      for (const t of textParts) {
        if (t.text) contentArray.push({ type: 'text', text: t.text });
      }
      for (const m of mediaParts) {
        const mime = m.inlineData.mimeType || 'image/jpeg';
        const data = m.inlineData.data;
        contentArray.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${data}` },
        });
      }
      messages.push({ role, content: contentArray });
    } else {
      const fullText = textParts.map((p) => p.text).join('\n');
      messages.push({ role, content: fullText });
    }
  }

  // 3. Tools / functionDeclarations
  let tools = undefined;
  if (geminiReq.tools && geminiReq.tools.length > 0) {
    const list = [];
    for (const toolGroup of geminiReq.tools) {
      for (const decl of toolGroup.functionDeclarations || []) {
        list.push({
          type: 'function',
          function: {
            name: decl.name,
            description: decl.description,
            parameters: decl.parameters || { type: 'object', properties: {} },
          },
        });
      }
    }
    if (list.length > 0) {
      tools = list;
    }
  }

  // 4. Generation config
  const genConfig = geminiReq.generationConfig || {};
  const openAiReq = {
    model: targetModel,
    messages,
  };

  if (typeof genConfig.temperature === 'number') {
    openAiReq.temperature = genConfig.temperature;
  }
  // Thinking models (like Qwen 3.8 Flash) consume reasoning tokens before content.
  // In OpenRouter/OpenAI API, max_tokens is the hard cap for (reasoning + content).
  // Provide sufficient headroom so reasoning doesn't starve the content output.
  const requestedMax = genConfig.maxOutputTokens || 1000;
  openAiReq.max_tokens = Math.max(requestedMax + 2048, 3500);

  // Reasoning control: if thinkingBudget > 0, cap reasoning tokens; otherwise disable thinking
  // for 3x faster response latency while preserving full Qwen 3.8 Flash quality.
  const thinkingBudget = genConfig.thinkingConfig?.thinkingBudget;
  if (typeof thinkingBudget === 'number' && thinkingBudget > 0) {
    openAiReq.reasoning = { max_tokens: Math.min(thinkingBudget, 256) };
  } else {
    openAiReq.reasoning = { enabled: false };
  }

  if (genConfig.responseMimeType === 'application/json') {
    openAiReq.response_format = { type: 'json_object' };
  }
  if (tools) {
    openAiReq.tools = tools;
    if (geminiReq.toolConfig?.functionCallingConfig) {
      const mode = geminiReq.toolConfig.functionCallingConfig.mode;
      if (mode === 'NONE') openAiReq.tool_choice = 'none';
      else if (mode === 'ANY') openAiReq.tool_choice = 'required';
      else openAiReq.tool_choice = 'auto';
    }
  }

  return openAiReq;
}

export function openAiToGemini(openAiResp) {
  const choice = openAiResp.choices?.[0];
  const message = choice?.message || {};
  const parts = [];

  // If model provided reasoning, include it with thought: true
  if (message.reasoning) {
    parts.push({ text: message.reasoning, thought: true });
  }

  // Content text
  if (typeof message.content === 'string' && message.content.length > 0) {
    parts.push({ text: message.content });
  }

  // Tool calls
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      let args = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch {
        args = { raw: tc.function.arguments };
      }
      parts.push({
        functionCall: {
          name: tc.function.name,
          args,
        },
      });
    }
  }

  // Safety fallback if parts is empty
  if (parts.length === 0) {
    parts.push({ text: '' });
  }

  let finishReason = 'STOP';
  if (choice?.finish_reason === 'tool_calls') {
    finishReason = 'STOP';
  } else if (choice?.finish_reason === 'length') {
    finishReason = 'MAX_TOKENS';
  }

  const usage = openAiResp.usage || {};
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason,
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: usage.prompt_tokens || 0,
      candidatesTokenCount: usage.completion_tokens || 0,
      totalTokenCount: usage.total_tokens || 0,
    },
  };
}

let requestCounter = 0;

async function handleGenerateContent(req, res, urlPath) {
  const reqId = ++requestCounter;
  const startedAt = Date.now();

  const match = urlPath.match(/models\/([^:]+):generateContent/);
  const requestedModel = match ? match[1] : 'gemini';

  console.log(`[req #${reqId}] POST ${urlPath} (pretending Gemini -> ${OPENROUTER_MODEL})`);

  let rawBody = '';
  for await (const chunk of req) {
    rawBody += chunk;
  }

  let geminiReq;
  try {
    geminiReq = JSON.parse(rawBody);
  } catch (parseErr) {
    console.error(`[req #${reqId}] Failed to parse JSON body:`, parseErr.message);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 400, message: 'Invalid JSON body' } }));
    return;
  }

  const openAiReq = geminiToOpenAi(geminiReq, OPENROUTER_MODEL);

  let openRouterResp = null;
  let lastFetchErr = null;
  let lastErrText = '';
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const modelsForAttempt = MODEL_CHAIN.slice(attempt).concat(MODEL_CHAIN.slice(0, attempt));
    const reqPayload = {
      ...openAiReq,
      model: modelsForAttempt[0],
      models: modelsForAttempt.slice(0, 3),
    };

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      openRouterResp = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://domashniy-doktor.kz/',
          'X-Title': 'WhatsApp AI Engine',
          'X-OpenRouter-Title': 'WhatsApp AI Engine',
        },
        body: JSON.stringify(reqPayload),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (openRouterResp.ok) {
        break;
      }

      lastErrText = await openRouterResp.text().catch(() => '');
      const status = openRouterResp.status;
      console.warn(
        `[req #${reqId}] Attempt ${attempt + 1}/${maxAttempts} (${modelsForAttempt[0]}) HTTP ${status}: ${lastErrText.slice(0, 200)}`,
      );

      if ((status === 429 || status >= 500) && attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      break;
    } catch (fetchErr) {
      lastFetchErr = fetchErr;
      console.warn(
        `[req #${reqId}] Attempt ${attempt + 1}/${maxAttempts} (${modelsForAttempt[0]}) network error: ${fetchErr.message}`,
      );
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
    }
  }

  const duration = Date.now() - startedAt;

  if (!openRouterResp) {
    console.error(`[req #${reqId}] OpenRouter fetch failed after ${duration}ms:`, lastFetchErr?.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          code: 502,
          message: `OpenRouter network error: ${lastFetchErr?.message || 'unknown'}`,
          status: 'UNAVAILABLE',
        },
      }),
    );
    return;
  }

  if (!openRouterResp.ok) {
    console.error(`[req #${reqId}] OpenRouter HTTP ${openRouterResp.status} in ${duration}ms:`, lastErrText.slice(0, 300));
    res.writeHead(openRouterResp.status, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          code: openRouterResp.status,
          message: `OpenRouter upstream error: ${lastErrText.slice(0, 500)}`,
          status: 'UPSTREAM_ERROR',
        },
      }),
    );
    return;
  }

  let openAiData;
  try {
    openAiData = await openRouterResp.json();
  } catch (respParseErr) {
    console.error(`[req #${reqId}] Failed to parse OpenRouter response:`, respParseErr.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 502, message: 'Invalid JSON from OpenRouter' } }));
    return;
  }

  const geminiResp = openAiToGemini(openAiData);
  const choice = openAiData.choices?.[0]?.message;
  const hasTools = Array.isArray(choice?.tool_calls) && choice.tool_calls.length > 0;
  const toolNames = hasTools ? choice.tool_calls.map((t) => t.function?.name).join(',') : null;
  const promptTokens = openAiData.usage?.prompt_tokens ?? 0;
  const cachedTokens = openAiData.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const completionTokens = openAiData.usage?.completion_tokens ?? 0;
  const actualModel = openAiData.model || OPENROUTER_MODEL;

  console.log(
    `[req #${reqId}] 200 OK (${actualModel}) in ${duration}ms | tokens: ${promptTokens} (cached:${cachedTokens})+${completionTokens} | tools: ${toolNames || 'none'}`,
  );

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(geminiResp));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-goog-api-key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'gemini-proxy',
        targetModel: OPENROUTER_MODEL,
        requestsProcessed: requestCounter,
        uptimeSeconds: Math.floor(process.uptime()),
      }),
    );
    return;
  }

  if (req.method === 'POST') {
    await handleGenerateContent(req, res, pathname);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 404, message: 'Not found' } }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[proxy] Gemini Proxy listening on http://0.0.0.0:${PORT}`);
});

process.on('SIGTERM', () => {
  console.log('[proxy] Received SIGTERM, closing server...');
  server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
  console.log('[proxy] Received SIGINT, closing server...');
  server.close(() => process.exit(0));
});
