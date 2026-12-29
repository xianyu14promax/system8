import crypto from 'node:crypto';

/**
 * 协议适配层：把 Anthropic Messages / OpenAI Chat / OpenAI Responses / Gemini Native
 * 统一成内部 canonical 请求、响应与流式事件，再按入站协议写出。
 * 只转换文本、图片、function tool call 与 usage；不伪造上游没有返回的字段。
 */

export const GATEWAY_PROTOCOL_KEYS = ['chat', 'responses', 'anthropic', 'gemini'];
const USAGE_KEYS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens'];

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      if (Array.isArray(part.content)) return textOfContent(part.content);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function normalizeImageUrl(url) {
  if (!url) return null;
  if (typeof url === 'string') return { url };
  if (typeof url === 'object' && typeof url.url === 'string') return { url: url.url };
  return null;
}

function parseDataUrl(url) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url ?? ''));
  if (!match) return null;
  return { mediaType: match[1] || 'application/octet-stream', data: match[3] ?? '', base64: Boolean(match[2]) };
}

function imageUrlOf(image) {
  if (image.url) return image.url;
  if (image.data) return `data:${image.mediaType || 'application/octet-stream'};base64,${image.data}`;
  return '';
}

function parseObjectArgs(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return { value: parsed };
    } catch {
      return { value: text };
    }
  }
  return {};
}

function parseToolResponse(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
    return { result: value };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return { result: value ?? null };
}

export function normalizeUsage(usage, protocol = null) {
  const empty = Object.fromEntries(USAGE_KEYS.map((key) => [key, null]));
  if (!usage || typeof usage !== 'object') return empty;

  let prompt = null;
  let completion = null;
  let total = null;
  let cacheRead = null;
  let cacheWrite = null;

  if (protocol === 'gemini' || usage.promptTokenCount !== undefined || usage.candidatesTokenCount !== undefined) {
    prompt = num(usage.promptTokenCount ?? usage.prompt_tokens);
    completion = num(usage.candidatesTokenCount ?? usage.outputTokenCount ?? usage.completion_tokens);
    total = num(usage.totalTokenCount ?? usage.total_tokens);
    cacheRead = num(usage.cachedContentTokenCount ?? usage.cache_read_tokens);
  } else if (protocol === 'anthropic' || usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined) {
    const rawInput = num(usage.input_tokens ?? usage.prompt_tokens);
    cacheRead = num(usage.cache_read_input_tokens ?? usage.cache_read_tokens);
    cacheWrite = num(usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
    if (rawInput != null) prompt = rawInput + (cacheRead ?? 0) + (cacheWrite ?? 0);
    completion = num(usage.output_tokens ?? usage.completion_tokens);
    total = num(usage.total_tokens);
  } else {
    prompt = num(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokens);
    completion = num(usage.output_tokens ?? usage.completion_tokens ?? usage.completionTokens);
    total = num(usage.total_tokens ?? usage.totalTokens);
    cacheRead = num(
      usage.input_tokens_details?.cached_tokens
      ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.cache_read_tokens
      ?? usage.cached_tokens,
    );
    cacheWrite = num(usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
  }

  if (total == null && (prompt != null || completion != null)) total = (prompt ?? 0) + (completion ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
  };
}

export function mergeUsage(previous, next) {
  const out = { ...previous };
  for (const key of USAGE_KEYS) {
    if (next?.[key] != null) out[key] = next[key];
  }
  if (out.total_tokens == null && (out.prompt_tokens != null || out.completion_tokens != null)) {
    out.total_tokens = (out.prompt_tokens ?? 0) + (out.completion_tokens ?? 0);
  }
  return out;
}

/* ============================== 入站请求 -> canonical ============================== */

function systemAppend(current, text) {
  if (!text) return current;
  return current ? `${current}\n\n${text}` : text;
}

function canonicalMessage(role) {
  return { role, text: '', images: [], tool_calls: [], tool_call_id: null, name: null };
}

function extractImagesFromBlocks(blocks) {
  const images = [];
  for (const part of Array.isArray(blocks) ? blocks : []) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'image_url' && part.image_url) {
      const image = normalizeImageUrl(part.image_url);
      if (image) images.push(image);
    } else if (part.type === 'input_image' && part.image_url) {
      const image = normalizeImageUrl(part.image_url);
      if (image) images.push(image);
    } else if (part.type === 'image' && part.source) {
      if (part.source.type === 'base64') images.push({ mediaType: part.source.media_type, data: part.source.data });
      else if (part.source.type === 'url' && part.source.url) images.push({ url: part.source.url });
    } else if (part.inlineData || part.inline_data) {
      const inline = part.inlineData ?? part.inline_data;
      images.push({ mediaType: inline.mimeType ?? inline.mime_type, data: inline.data });
    } else if (part.fileData || part.file_data) {
      const file = part.fileData ?? part.file_data;
      images.push({ url: file.fileUri ?? file.file_uri, mediaType: file.mimeType ?? file.mime_type });
    }
  }
  return images;
}

function normalizeToolChoice(choice, protocol) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') {
    if (['auto', 'none', 'required'].includes(choice)) return choice;
    return undefined;
  }
  if (typeof choice !== 'object') return undefined;
  const name = choice.name || choice.function?.name || choice.tool?.name;
  if (name) return { name: String(name) };
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && choice.name) return { name: choice.name };
  if (protocol === 'gemini' && choice.functionCallingConfig) {
    const mode = String(choice.functionCallingConfig.mode ?? '').toUpperCase();
    const allowed = choice.functionCallingConfig.allowedFunctionNames ?? choice.functionCallingConfig.allowed_function_names;
    if (mode === 'NONE') return 'none';
    if (mode === 'ANY') return Array.isArray(allowed) && allowed[0] ? { name: allowed[0] } : 'required';
    if (mode === 'AUTO') return 'auto';
  }
  return undefined;
}

function parseResponsesRequest(body, model) {
  let system = typeof body.instructions === 'string' ? body.instructions : '';
  const messages = [];
  const input = body.input;
  const pushMessage = (role, content) => {
    const msg = canonicalMessage(role);
    msg.text = textOfContent(content);
    msg.images = extractImagesFromBlocks(content);
    if (msg.text || msg.images.length || role === 'assistant') messages.push(msg);
  };
  if (typeof input === 'string') {
    pushMessage('user', input);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        pushMessage('user', item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        const msg = canonicalMessage('assistant');
        msg.tool_calls.push({
          id: item.call_id || item.id || randomId('call'),
          name: item.name || 'tool',
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        });
        messages.push(msg);
      } else if (item.type === 'function_call_output') {
        const msg = canonicalMessage('tool');
        msg.tool_call_id = item.call_id || item.id || '';
        msg.name = item.name || null;
        msg.text = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        messages.push(msg);
      } else if (item.type === 'message' || item.role) {
        const role = item.role === 'developer' || item.role === 'system' ? 'system' : (item.role || 'user');
        if (role === 'system') system = systemAppend(system, textOfContent(item.content));
        else pushMessage(role, item.content);
      }
    }
  }
  if (!messages.length) messages.push(Object.assign(canonicalMessage('user'), { text: '' }));

  const tools = Array.isArray(body.tools)
    ? body.tools
      .filter((tool) => tool && (tool.type === 'function' || tool.function) && (tool.name || tool.function?.name))
      .map((tool) => ({
        name: tool.name || tool.function?.name,
        description: tool.description || tool.function?.description || '',
        parameters: tool.parameters || tool.function?.parameters || { type: 'object', properties: {} },
      }))
    : [];

  return {
    model,
    system,
    messages,
    tools,
    tool_choice: normalizeToolChoice(body.tool_choice, 'responses'),
    max_tokens: num(body.max_output_tokens),
    temperature: num(body.temperature),
    top_p: num(body.top_p),
    stop: Array.isArray(body.stop) ? body.stop : typeof body.stop === 'string' ? [body.stop] : [],
    stream: body.stream === true,
  };
}

function parseChatRequest(body, model) {
  let system = '';
  const messages = [];
  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    if (!raw || typeof raw !== 'object') continue;
    const role = raw.role || 'user';
    if (role === 'system' || role === 'developer') {
      system = systemAppend(system, textOfContent(raw.content));
      continue;
    }
    if (role === 'tool') {
      const msg = canonicalMessage('tool');
      msg.tool_call_id = raw.tool_call_id || '';
      msg.name = raw.name || null;
      msg.text = textOfContent(raw.content);
      messages.push(msg);
      continue;
    }
    const msg = canonicalMessage(role === 'assistant' ? 'assistant' : 'user');
    msg.text = textOfContent(raw.content);
    msg.images = extractImagesFromBlocks(raw.content);
    if (Array.isArray(raw.tool_calls)) {
      msg.tool_calls = raw.tool_calls.map((call) => ({
        id: call.id || randomId('call'),
        name: call.function?.name || call.name || 'tool',
        arguments: typeof call.function?.arguments === 'string'
          ? call.function.arguments
          : JSON.stringify(call.function?.arguments ?? call.arguments ?? {}),
      }));
    }
    messages.push(msg);
  }
  if (!messages.length) messages.push(Object.assign(canonicalMessage('user'), { text: '' }));

  const tools = Array.isArray(body.tools)
    ? body.tools
      .filter((tool) => tool && (tool.function || tool.name))
      .map((tool) => ({
        name: tool.function?.name || tool.name,
        description: tool.function?.description || tool.description || '',
        parameters: tool.function?.parameters || tool.parameters || { type: 'object', properties: {} },
      }))
    : [];

  const stopRaw = body.stop;
  const stop = Array.isArray(stopRaw) ? stopRaw : typeof stopRaw === 'string' ? [stopRaw] : [];
  return {
    model,
    system,
    messages,
    tools,
    tool_choice: normalizeToolChoice(body.tool_choice, 'chat'),
    max_tokens: num(body.max_completion_tokens ?? body.max_tokens),
    temperature: num(body.temperature),
    top_p: num(body.top_p),
    stop,
    stream: body.stream === true,
  };
}

function parseAnthropicRequest(body, model) {
  let system = typeof body.system === 'string' ? body.system : '';
  if (Array.isArray(body.system)) {
    system = systemAppend(system, body.system.map((part) => (part?.text ?? '')).filter(Boolean).join('\n'));
  }
  const messages = [];
  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    if (!raw || typeof raw !== 'object') continue;
    const role = raw.role === 'assistant' ? 'assistant' : 'user';
    const content = raw.content;
    if (typeof content === 'string') {
      const msg = canonicalMessage(role);
      msg.text = content;
      messages.push(msg);
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (role === 'assistant') {
      const msg = canonicalMessage('assistant');
      const texts = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
        else if (block.type === 'tool_use') {
          msg.tool_calls.push({
            id: block.id || randomId('call'),
            name: block.name || 'tool',
            arguments: JSON.stringify(block.input ?? {}),
          });
        }
      }
      msg.text = texts.join('\n');
      msg.images = extractImagesFromBlocks(content);
      messages.push(msg);
      continue;
    }
    let pending = null;
    const flushPending = () => {
      if (pending && (pending.text || pending.images.length)) messages.push(pending);
      pending = null;
    };
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result') {
        flushPending();
        const msg = canonicalMessage('tool');
        msg.tool_call_id = block.tool_use_id || '';
        msg.name = block.name || null;
        msg.text = textOfContent(block.content);
        messages.push(msg);
      } else if (block.type === 'text') {
        if (!pending) pending = canonicalMessage('user');
        pending.text = pending.text ? `${pending.text}\n${block.text ?? ''}` : (block.text ?? '');
      } else if (block.type === 'image') {
        if (!pending) pending = canonicalMessage('user');
        const images = extractImagesFromBlocks([block]);
        pending.images.push(...images);
      }
    }
    flushPending();
  }
  if (!messages.length) messages.push(Object.assign(canonicalMessage('user'), { text: '' }));

  const tools = Array.isArray(body.tools)
    ? body.tools
      .filter((tool) => tool && tool.name)
      .map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} },
      }))
    : [];

  return {
    model,
    system,
    messages,
    tools,
    tool_choice: normalizeToolChoice(body.tool_choice, 'anthropic'),
    max_tokens: num(body.max_tokens),
    temperature: num(body.temperature),
    top_p: num(body.top_p),
    stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : [],
    stream: body.stream === true,
  };
}

function parseGeminiRequest(body, model) {
  let system = '';
  const sys = body.systemInstruction ?? body.system_instruction;
  if (typeof sys === 'string') system = sys;
  else if (sys && Array.isArray(sys.parts)) system = sys.parts.map((part) => part?.text ?? '').filter(Boolean).join('\n');

  const messages = [];
  const callIdsByName = new Map();
  for (const content of Array.isArray(body.contents) ? body.contents : []) {
    if (!content || typeof content !== 'object') continue;
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(content.parts) ? content.parts : [];
    if (role === 'assistant') {
      const msg = canonicalMessage('assistant');
      const texts = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string') texts.push(part.text);
        if (part.functionCall || part.function_call) {
          const call = part.functionCall ?? part.function_call;
          const id = call.id || randomId('call');
          msg.tool_calls.push({ id, name: call.name || 'tool', arguments: JSON.stringify(call.args ?? {}) });
          if (call.name) callIdsByName.set(call.name, id);
        }
        msg.images.push(...extractImagesFromBlocks([part]));
      }
      msg.text = texts.join('\n');
      if (msg.text || msg.images.length || msg.tool_calls.length) messages.push(msg);
      continue;
    }
    let pendingUser = null;
    const flushUser = () => {
      if (pendingUser && (pendingUser.text || pendingUser.images.length)) messages.push(pendingUser);
      pendingUser = null;
    };
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') {
        if (!pendingUser) pendingUser = canonicalMessage('user');
        pendingUser.text = pendingUser.text ? `${pendingUser.text}\n${part.text}` : part.text;
      } else if (part.functionResponse || part.function_response) {
        flushUser();
        const fn = part.functionResponse ?? part.function_response;
        const toolMsg = canonicalMessage('tool');
        toolMsg.name = fn.name || null;
        toolMsg.tool_call_id = fn.id || callIdsByName.get(fn.name) || randomId('call');
        toolMsg.text = JSON.stringify(fn.response ?? {});
        messages.push(toolMsg);
      } else {
        if (!pendingUser) pendingUser = canonicalMessage('user');
        pendingUser.images.push(...extractImagesFromBlocks([part]));
      }
    }
    flushUser();
  }
  if (!messages.length) messages.push(Object.assign(canonicalMessage('user'), { text: '' }));

  const tools = [];
  for (const group of Array.isArray(body.tools) ? body.tools : []) {
    const declarations = group?.functionDeclarations ?? group?.function_declarations ?? (group?.name ? [group] : []);
    for (const decl of Array.isArray(declarations) ? declarations : []) {
      if (!decl?.name) continue;
      tools.push({
        name: decl.name,
        description: decl.description || '',
        parameters: decl.parameters ?? decl.parametersJsonSchema ?? decl.parameters_json_schema ?? { type: 'object', properties: {} },
      });
    }
  }
  const rawToolConfig = body.toolConfig ?? body.tool_config;
  const rawCallingConfig = rawToolConfig?.functionCallingConfig ?? rawToolConfig?.function_calling_config;
  const toolChoice = normalizeToolChoice(
    rawToolConfig ? { functionCallingConfig: rawCallingConfig ?? {} } : undefined,
    'gemini',
  );
  const generationConfig = body.generationConfig ?? body.generation_config ?? {};
  const stopRaw = generationConfig.stopSequences ?? generationConfig.stop_sequences;
  return {
    model,
    system,
    messages,
    tools,
    tool_choice: toolChoice,
    max_tokens: num(generationConfig.maxOutputTokens ?? generationConfig.max_output_tokens),
    temperature: num(generationConfig.temperature),
    top_p: num(generationConfig.topP ?? generationConfig.top_p),
    stop: Array.isArray(stopRaw) ? stopRaw : [],
    stream: false,
  };
}

export function parseProtocolRequest(protocol, body, model) {
  if (protocol === 'chat') return parseChatRequest(body, model);
  if (protocol === 'responses') return parseResponsesRequest(body, model);
  if (protocol === 'anthropic') return parseAnthropicRequest(body, model);
  if (protocol === 'gemini') return parseGeminiRequest(body, model);
  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== canonical -> 上游请求 ============================== */

function chatContentFor(message) {
  if (!message.images?.length) return message.text;
  const parts = [];
  if (message.text) parts.push({ type: 'text', text: message.text });
  for (const image of message.images) {
    const url = imageUrlOf(image);
    if (url) parts.push({ type: 'image_url', image_url: { url } });
  }
  return parts;
}

export function buildChatPayload(c, model) {
  const messages = [];
  if (c.system) messages.push({ role: 'system', content: c.system });
  for (const message of c.messages) {
    if (message.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: message.tool_call_id || '', content: message.text });
    } else if (message.role === 'assistant') {
      const entry = { role: 'assistant', content: message.text || null };
      if (message.tool_calls?.length) {
        entry.tool_calls = message.tool_calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      messages.push(entry);
    } else {
      const entry = { role: 'user', content: chatContentFor(message) };
      messages.push(entry);
    }
  }
  if (!messages.length) messages.push({ role: 'user', content: '' });

  const payload = { model, messages, stream: c.stream === true };
  if (c.max_tokens != null) payload.max_tokens = c.max_tokens;
  if (c.temperature != null) payload.temperature = c.temperature;
  if (c.top_p != null) payload.top_p = c.top_p;
  if (c.stop?.length) payload.stop = c.stop;
  if (c.tools?.length) {
    payload.tools = c.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description || '', parameters: tool.parameters || { type: 'object', properties: {} } },
    }));
  }
  if (c.tool_choice !== undefined) {
    if (typeof c.tool_choice === 'string') payload.tool_choice = c.tool_choice;
    else payload.tool_choice = { type: 'function', function: { name: c.tool_choice.name } };
  }
  if (payload.stream) payload.stream_options = { include_usage: true };
  return payload;
}

export function buildResponsesPayload(c, model) {
  const input = [];
  for (const message of c.messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id || '', output: message.text });
    } else if (message.role === 'assistant') {
      if (message.text || message.images?.length) {
        const content = message.images?.length
          ? [
            ...(message.text ? [{ type: 'output_text', text: message.text }] : []),
            ...message.images.map((image) => ({ type: 'input_image', image_url: imageUrlOf(image) })).filter((item) => item.image_url),
          ]
          : message.text;
        input.push({ role: 'assistant', content });
      }
      for (const call of message.tool_calls ?? []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments });
      }
    } else {
      const content = message.images?.length
        ? [
          ...(message.text ? [{ type: 'input_text', text: message.text }] : []),
          ...message.images.map((image) => ({ type: 'input_image', image_url: imageUrlOf(image) })).filter((item) => item.image_url),
        ]
        : (message.text ?? '');
      input.push({ role: 'user', content });
    }
  }
  if (!input.length) input.push({ role: 'user', content: '' });

  const payload = { model, input, stream: c.stream === true };
  if (c.system) payload.instructions = c.system;
  if (c.max_tokens != null) payload.max_output_tokens = c.max_tokens;
  if (c.temperature != null) payload.temperature = c.temperature;
  if (c.top_p != null) payload.top_p = c.top_p;
  if (c.tools?.length) {
    payload.tools = c.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description || '',
      parameters: tool.parameters || { type: 'object', properties: {} },
    }));
  }
  if (c.tool_choice !== undefined) {
    if (typeof c.tool_choice === 'string') payload.tool_choice = c.tool_choice;
    else payload.tool_choice = { type: 'function', name: c.tool_choice.name };
  }
  return payload;
}

function anthropicContentBlock(block) {
  if (block.type === 'text') return { type: 'text', text: block.text };
  return block;
}

function anthropicImageBlock(image) {
  if (image.data) return { type: 'image', source: { type: 'base64', media_type: image.mediaType || 'image/png', data: image.data } };
  if (image.url) {
    const parsed = parseDataUrl(image.url);
    if (parsed?.base64) return { type: 'image', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data } };
    return { type: 'image', source: { type: 'url', url: image.url } };
  }
  return null;
}

export function buildAnthropicPayload(c, model) {
  const messages = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of c.messages) {
    if (message.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: message.tool_call_id || '', content: message.text }]);
    } else if (message.role === 'assistant') {
      const blocks = [];
      if (message.text) blocks.push({ type: 'text', text: message.text });
      for (const call of message.tool_calls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: parseObjectArgs(call.arguments) });
      }
      push('assistant', blocks);
    } else {
      const blocks = [];
      if (message.text) blocks.push({ type: 'text', text: message.text });
      for (const image of message.images ?? []) {
        const block = anthropicImageBlock(image);
        if (block) blocks.push(block);
      }
      push('user', blocks);
    }
  }
  if (!messages.length) messages.push({ role: 'user', content: [{ type: 'text', text: '' }] });

  const payload = { model, messages, max_tokens: c.max_tokens ?? 4096, stream: c.stream === true };
  if (c.system) payload.system = c.system;
  if (c.temperature != null) payload.temperature = c.temperature;
  if (c.top_p != null) payload.top_p = c.top_p;
  if (c.stop?.length) payload.stop_sequences = c.stop;
  if (c.tools?.length) {
    payload.tools = c.tools.map((tool) => ({
      name: tool.name,
      description: tool.description || '',
      input_schema: tool.parameters || { type: 'object', properties: {} },
    }));
  }
  if (c.tool_choice !== undefined) {
    if (typeof c.tool_choice === 'string') {
      if (c.tool_choice === 'required') payload.tool_choice = { type: 'any' };
      else if (c.tool_choice === 'auto' || c.tool_choice === 'none') payload.tool_choice = { type: c.tool_choice };
    } else {
      payload.tool_choice = { type: 'tool', name: c.tool_choice.name };
    }
  }
  return payload;
}

function geminiPartsForMessage(message) {
  const parts = [];
  if (message.text) parts.push({ text: message.text });
  for (const image of message.images ?? []) {
    if (image.data) parts.push({ inlineData: { mimeType: image.mediaType || 'image/png', data: image.data } });
    else if (image.url) {
      const parsed = parseDataUrl(image.url);
      if (parsed?.base64) parts.push({ inlineData: { mimeType: parsed.mediaType, data: parsed.data } });
      else parts.push({ fileData: { fileUri: image.url, mimeType: image.mediaType || 'application/octet-stream' } });
    }
  }
  return parts;
}

export function buildGeminiPayload(c, model) {
  const contents = [];
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const nameByCallId = new Map();
  for (const message of c.messages) {
    if (message.role === 'assistant') {
      const parts = geminiPartsForMessage(message);
      for (const call of message.tool_calls ?? []) {
        nameByCallId.set(call.id, call.name);
        parts.push({ functionCall: { name: call.name, args: parseObjectArgs(call.arguments) } });
      }
      push('model', parts);
    } else if (message.role === 'tool') {
      const name = message.name || nameByCallId.get(message.tool_call_id) || message.tool_call_id || 'tool';
      push('user', [{ functionResponse: { name, response: parseToolResponse(message.text) } }]);
    } else {
      push('user', geminiPartsForMessage(message));
    }
  }
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '' }] });
  const payload = { contents };
  if (c.system) payload.systemInstruction = { parts: [{ text: c.system }] };
  if (c.tools?.length) {
    payload.tools = [{
      functionDeclarations: c.tools.map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
      })),
    }];
  }
  if (c.tool_choice !== undefined) {
    let mode = 'AUTO';
    let allowedFunctionNames;
    if (typeof c.tool_choice === 'string') {
      if (c.tool_choice === 'required') mode = 'ANY';
      else if (c.tool_choice === 'none') mode = 'NONE';
    } else {
      mode = 'ANY';
      allowedFunctionNames = [c.tool_choice.name];
    }
    payload.toolConfig = { functionCallingConfig: { mode, ...(allowedFunctionNames ? { allowedFunctionNames } : {}) } };
  }
  const generationConfig = {};
  if (c.max_tokens != null) generationConfig.maxOutputTokens = c.max_tokens;
  if (c.temperature != null) generationConfig.temperature = c.temperature;
  if (c.top_p != null) generationConfig.topP = c.top_p;
  if (c.stop?.length) generationConfig.stopSequences = c.stop;
  if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig;
  return payload;
}

export function buildUpstreamPayload(protocol, canonical, upstreamModel) {
  if (protocol === 'chat') return buildChatPayload(canonical, upstreamModel);
  if (protocol === 'responses') return buildResponsesPayload(canonical, upstreamModel);
  if (protocol === 'anthropic') return buildAnthropicPayload(canonical, upstreamModel);
  if (protocol === 'gemini') return buildGeminiPayload(canonical, upstreamModel);
  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== 上游响应 -> canonical ============================== */

function mapFinishReason(protocol, raw, hasToolCalls) {
  const reason = String(raw ?? '').toLowerCase();
  if (protocol === 'chat') {
    if (reason === 'tool_calls' || reason === 'function_call') return 'tool_calls';
    if (reason === 'length') return 'length';
    if (reason === 'content_filter') return 'content_filter';
    return 'stop';
  }
  if (protocol === 'responses') {
    if (reason === 'max_output_tokens' || reason === 'max_tokens') return 'length';
    if (reason === 'content_filter') return 'content_filter';
    return hasToolCalls ? 'tool_calls' : 'stop';
  }
  if (protocol === 'anthropic') {
    if (reason === 'tool_use') return 'tool_calls';
    if (reason === 'max_tokens') return 'length';
    if (reason === 'refusal') return 'content_filter';
    return 'stop';
  }
  if (protocol === 'gemini') {
    if (reason === 'max_tokens') return 'length';
    if (['safety', 'recitation', 'blocklist', 'prohibited_content', 'spii'].includes(reason)) return 'content_filter';
    return hasToolCalls ? 'tool_calls' : 'stop';
  }
  return hasToolCalls ? 'tool_calls' : 'stop';
}

function canonicalResponseBase(model) {
  return { id: randomId('resp'), model, text: '', tool_calls: [], finish_reason: 'stop', usage: normalizeUsage(null) };
}

export function parseUpstreamResponse(protocol, json, model) {
  const result = canonicalResponseBase(model);
  if (protocol === 'chat') {
    const choice = json?.choices?.[0] ?? {};
    const message = choice.message ?? {};
    result.id = json?.id || result.id;
    result.text = textOfContent(message.content);
    if (Array.isArray(message.tool_calls)) {
      result.tool_calls = message.tool_calls.map((call) => ({
        id: call.id || randomId('call'),
        name: call.function?.name || call.name || 'tool',
        arguments: typeof call.function?.arguments === 'string'
          ? call.function.arguments
          : JSON.stringify(call.function?.arguments ?? {}),
      }));
    }
    result.finish_reason = mapFinishReason('chat', choice.finish_reason, result.tool_calls.length > 0);
    result.usage = normalizeUsage(json?.usage, 'chat');
    return result;
  }
  if (protocol === 'responses') {
    result.id = json?.id || result.id;
    if (typeof json?.output_text === 'string') result.text = json.output_text;
    for (const item of Array.isArray(json?.output) ? json.output : []) {
      if (!item) continue;
      if (item.type === 'message') {
        const text = Array.isArray(item.content)
          ? item.content.map((part) => (part?.type === 'output_text' || part?.type === 'text' ? part.text ?? '' : '')).filter(Boolean).join('')
          : (typeof item.content === 'string' ? item.content : '');
        result.text += text;
      } else if (item.type === 'function_call') {
        result.tool_calls.push({
          id: item.call_id || item.id || randomId('call'),
          name: item.name || 'tool',
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        });
      }
    }
    const incomplete = json?.incomplete_details?.reason || (json?.status === 'incomplete' ? 'max_output_tokens' : '');
    result.finish_reason = mapFinishReason('responses', incomplete, result.tool_calls.length > 0);
    result.usage = normalizeUsage(json?.usage, 'responses');
    return result;
  }
  if (protocol === 'anthropic') {
    result.id = json?.id || result.id;
    for (const block of Array.isArray(json?.content) ? json.content : []) {
      if (!block) continue;
      if (block.type === 'text') result.text += block.text ?? '';
      else if (block.type === 'tool_use') {
        result.tool_calls.push({
          id: block.id || randomId('call'),
          name: block.name || 'tool',
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
    result.finish_reason = mapFinishReason('anthropic', json?.stop_reason, result.tool_calls.length > 0);
    result.usage = normalizeUsage(json?.usage, 'anthropic');
    return result;
  }
  if (protocol === 'gemini') {
    const candidate = json?.candidates?.[0] ?? {};
    const parts = candidate?.content?.parts ?? [];
    for (const part of Array.isArray(parts) ? parts : []) {
      if (!part) continue;
      if (typeof part.text === 'string') result.text += part.text;
      if (part.functionCall) {
        result.tool_calls.push({
          id: part.functionCall.id || randomId('call'),
          name: part.functionCall.name || 'tool',
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        });
      }
    }
    result.finish_reason = mapFinishReason('gemini', candidate.finishReason, result.tool_calls.length > 0);
    result.usage = normalizeUsage(json?.usageMetadata ?? candidate.usageMetadata, 'gemini');
    return result;
  }
  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== canonical 响应写出（非流式） ============================== */

function responsesUsage(usage) {
  const out = {
    input_tokens: usage.prompt_tokens ?? 0,
    output_tokens: usage.completion_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
  };
  if (usage.cache_read_tokens != null) out.input_tokens_details = { cached_tokens: usage.cache_read_tokens };
  return out;
}

function canonicalToResponses(canonical, model) {
  const output = [];
  if (canonical.text) {
    output.push({
      id: randomId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: canonical.text, annotations: [] }],
    });
  }
  for (const call of canonical.tool_calls ?? []) {
    output.push({
      id: randomId('fc'),
      type: 'function_call',
      status: 'completed',
      call_id: call.id || randomId('call'),
      name: call.name || '',
      arguments: call.arguments || '',
    });
  }
  return {
    id: randomId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output,
    usage: responsesUsage(canonical.usage ?? {}),
    incomplete_details: canonical.finish_reason === 'length' ? { reason: 'max_output_tokens' } : null,
  };
}

function chatUsage(usage) {
  const out = {
    prompt_tokens: usage.prompt_tokens ?? 0,
    completion_tokens: usage.completion_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
  };
  if (usage.cache_read_tokens != null) out.prompt_tokens_details = { cached_tokens: usage.cache_read_tokens };
  return out;
}

function canonicalToChat(canonical, model) {
  const message = { role: 'assistant', content: canonical.text || null };
  if (canonical.tool_calls?.length) {
    message.tool_calls = canonical.tool_calls.map((call, index) => ({
      index,
      id: call.id || randomId('call'),
      type: 'function',
      function: { name: call.name || '', arguments: call.arguments || '' },
    }));
  }
  return {
    id: randomId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: canonical.finish_reason || 'stop' }],
    usage: chatUsage(canonical.usage ?? {}),
  };
}

function anthropicStopReason(reason) {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function anthropicUsage(usage) {
  const out = {
    input_tokens: Math.max(0, (usage.prompt_tokens ?? 0) - (usage.cache_read_tokens ?? 0) - (usage.cache_write_tokens ?? 0)),
    output_tokens: usage.completion_tokens ?? 0,
  };
  if (usage.cache_read_tokens != null) out.cache_read_input_tokens = usage.cache_read_tokens;
  if (usage.cache_write_tokens != null) out.cache_creation_input_tokens = usage.cache_write_tokens;
  return out;
}

function canonicalToAnthropic(canonical, model) {
  const content = [];
  if (canonical.text) content.push({ type: 'text', text: canonical.text });
  for (const call of canonical.tool_calls ?? []) {
    content.push({ type: 'tool_use', id: call.id || randomId('call'), name: call.name || 'tool', input: parseObjectArgs(call.arguments) });
  }
  return {
    id: randomId('msg'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: anthropicStopReason(canonical.finish_reason),
    stop_sequence: null,
    usage: anthropicUsage(canonical.usage ?? {}),
  };
}

function geminiFinishReason(reason) {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  return 'STOP';
}

function geminiUsage(usage) {
  const out = {
    promptTokenCount: usage.prompt_tokens ?? 0,
    candidatesTokenCount: usage.completion_tokens ?? 0,
    totalTokenCount: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
  };
  if (usage.cache_read_tokens != null) out.cachedContentTokenCount = usage.cache_read_tokens;
  return out;
}

function canonicalToGemini(canonical, model) {
  const parts = [];
  if (canonical.text) parts.push({ text: canonical.text });
  for (const call of canonical.tool_calls ?? []) {
    parts.push({ functionCall: { name: call.name || 'tool', args: parseObjectArgs(call.arguments) } });
  }
  return {
    candidates: [{
      content: { role: 'model', parts: parts.length ? parts : [{ text: '' }] },
      finishReason: geminiFinishReason(canonical.finish_reason),
      index: 0,
    }],
    usageMetadata: geminiUsage(canonical.usage ?? {}),
    modelVersion: model,
  };
}

export function serializeCanonicalResponse(protocol, canonical, model) {
  if (protocol === 'responses') return canonicalToResponses(canonical, model);
  if (protocol === 'chat') return canonicalToChat(canonical, model);
  if (protocol === 'anthropic') return canonicalToAnthropic(canonical, model);
  if (protocol === 'gemini') return canonicalToGemini(canonical, model);
  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== 上游流式事件 -> canonical ============================== */

export function createUpstreamStreamDecoder(protocol, emit) {
  let finished = false;
  let finishReason = 'stop';
  let usage = normalizeUsage(null);
  let sawToolCall = false;
  const seenUsage = () => usage;
  const publishDone = () => {
    if (finished) return;
    finished = true;
    if (!finishReason || finishReason === 'stop') finishReason = sawToolCall ? 'tool_calls' : (finishReason || 'stop');
    emit({ type: 'done', finish_reason: finishReason });
  };
  const updateUsage = (raw) => {
    const next = normalizeUsage(raw, protocol);
    usage = mergeUsage(usage, next);
    emit({ type: 'usage', usage });
  };

  if (protocol === 'chat') {
    const calls = new Map();
    return {
      pushEvent({ data }) {
        if (!data || data.trim() === '[DONE]') {
          if (data && data.trim() === '[DONE]') publishDone();
          return;
        }
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        if (parsed?.usage) updateUsage(parsed.usage);
        const choice = parsed?.choices?.[0];
        if (!choice) return;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) emit({ type: 'text_delta', text: delta.content });
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const index = tc.index ?? 0;
            let entry = calls.get(index);
            if (!entry) {
              entry = { started: false, id: tc.id || randomId('call'), name: tc.function?.name || '', argsStarted: false };
              calls.set(index, entry);
            }
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name = tc.function.name;
            const arg = tc.function?.arguments;
            if (!entry.started && (entry.name || arg)) {
              entry.started = true;
              sawToolCall = true;
              emit({ type: 'tool_start', index, id: entry.id, name: entry.name || 'tool' });
            }
            if (typeof arg === 'string' && arg) {
              if (!entry.started) {
                entry.started = true;
                sawToolCall = true;
                emit({ type: 'tool_start', index, id: entry.id, name: entry.name || 'tool' });
              }
              emit({ type: 'tool_delta', index, argumentsDelta: arg });
            }
          }
        }
        if (choice.finish_reason) finishReason = mapFinishReason('chat', choice.finish_reason, sawToolCall);
      },
      finish() {
        publishDone();
      },
      get usage() { return usage; },
    };
  }

  if (protocol === 'responses') {
    const items = new Map();
    let nextIndex = 0;
    let emittedUsage = false;
    return {
      pushEvent({ data }) {
        if (!data || data.trim() === '[DONE]') return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        const type = parsed?.type || '';
        if (type === 'response.output_text.delta' && parsed.delta) {
          emit({ type: 'text_delta', text: String(parsed.delta) });
        } else if (type === 'response.output_item.added' && parsed.item?.type === 'function_call') {
          const index = nextIndex++;
          items.set(parsed.item.id, { index, id: parsed.item.call_id || parsed.item.id || randomId('call'), name: parsed.item.name || 'tool' });
          sawToolCall = true;
          emit({ type: 'tool_start', index, id: items.get(parsed.item.id).id, name: items.get(parsed.item.id).name });
        } else if (type === 'response.function_call_arguments.delta') {
          const entry = items.get(parsed.item_id);
          if (entry) emit({ type: 'tool_delta', index: entry.index, argumentsDelta: String(parsed.delta ?? '') });
        } else if (type === 'response.completed' || type === 'response.incomplete') {
          if (parsed.response?.usage) { updateUsage(parsed.response.usage); emittedUsage = true; }
          const reason = type === 'response.incomplete'
            ? 'length'
            : mapFinishReason('responses', parsed.response?.status === 'incomplete' ? 'max_output_tokens' : '', sawToolCall);
          finishReason = reason;
          publishDone();
        } else if (type === 'response.failed' || type === 'error') {
          throw new Error(parsed.response?.error?.message || parsed.message || 'upstream response failed');
        }
      },
      finish() {
        if (!emittedUsage && usage.prompt_tokens != null) { /* usage already emitted incrementally */ }
        publishDone();
      },
      get usage() { return usage; },
    };
  }

  if (protocol === 'anthropic') {
    const rawUsage = {};
    const tools = new Map();
    return {
      pushEvent({ data, event }) {
        if (!data || data.trim() === '[DONE]') return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        const type = parsed?.type || event || '';
        if (type === 'message_start') {
          Object.assign(rawUsage, parsed.message?.usage ?? {});
        } else if (type === 'content_block_start') {
          const block = parsed.content_block ?? {};
          if (block.type === 'tool_use') {
            const index = parsed.index ?? 0;
            tools.set(index, { id: block.id || randomId('call'), name: block.name || 'tool' });
            sawToolCall = true;
            emit({ type: 'tool_start', index, id: tools.get(index).id, name: tools.get(index).name });
          }
        } else if (type === 'content_block_delta') {
          const delta = parsed.delta ?? {};
          if (delta.type === 'text_delta' && delta.text) emit({ type: 'text_delta', text: delta.text });
          else if (delta.type === 'input_json_delta') {
            const index = parsed.index ?? 0;
            if (!tools.has(index)) {
              tools.set(index, { id: randomId('call'), name: 'tool' });
              sawToolCall = true;
              emit({ type: 'tool_start', index, id: tools.get(index).id, name: 'tool' });
            }
            emit({ type: 'tool_delta', index, argumentsDelta: delta.partial_json ?? '' });
          }
        } else if (type === 'message_delta') {
          if (parsed.delta?.stop_reason) finishReason = mapFinishReason('anthropic', parsed.delta.stop_reason, sawToolCall);
          Object.assign(rawUsage, parsed.usage ?? {});
          updateUsage(rawUsage);
        } else if (type === 'message_stop') {
          publishDone();
        } else if (type === 'error') {
          throw new Error(parsed.error?.message || 'anthropic stream error');
        }
      },
      finish() {
        if (rawUsage.input_tokens != null || rawUsage.output_tokens != null) updateUsage(rawUsage);
        publishDone();
      },
      get usage() { return usage; },
    };
  }

  if (protocol === 'gemini') {
    let toolIndex = 0;
    let finishedFromChunk = false;
    return {
      pushEvent({ data }) {
        if (!data || data.trim() === '[DONE]') return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        if (parsed?.error) throw new Error(parsed.error.message || 'gemini stream error');
        const candidate = parsed?.candidates?.[0];
        if (candidate?.usageMetadata || parsed?.usageMetadata) updateUsage(candidate?.usageMetadata ?? parsed.usageMetadata);
        const parts = candidate?.content?.parts ?? [];
        for (const part of Array.isArray(parts) ? parts : []) {
          if (typeof part?.text === 'string' && part.text) emit({ type: 'text_delta', text: part.text });
          if (part?.functionCall) {
            const index = toolIndex++;
            sawToolCall = true;
            emit({ type: 'tool_start', index, id: part.functionCall.id || randomId('call'), name: part.functionCall.name || 'tool' });
            emit({ type: 'tool_delta', index, argumentsDelta: JSON.stringify(part.functionCall.args ?? {}) });
          }
        }
        if (candidate?.finishReason) {
          finishReason = mapFinishReason('gemini', candidate.finishReason, sawToolCall);
          finishedFromChunk = true;
        }
      },
      finish() {
        if (finishedFromChunk) publishDone();
        else publishDone();
      },
      get usage() { return usage; },
    };
  }

  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== canonical 流式事件 -> 入站响应 ============================== */

function mapChatFinishReason(reason) {
  if (reason === 'tool_calls') return 'tool_calls';
  if (reason === 'length') return 'length';
  if (reason === 'content_filter') return 'content_filter';
  return 'stop';
}

function createChatInboundWriter({ model, write }) {
  const id = randomId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);
  let usage = normalizeUsage(null);
  let finishReason = 'stop';
  let roleSent = false;
  const send = (payload) => write(`data: ${JSON.stringify(payload)}\n\n`);
  const ensureRole = () => {
    if (roleSent) return;
    roleSent = true;
    send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  };
  return {
    push(event) {
      ensureRole();
      if (event.type === 'text_delta') {
        send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }] });
      } else if (event.type === 'tool_start') {
        send({
          id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta: { tool_calls: [{ index: event.index, id: event.id, type: 'function', function: { name: event.name, arguments: '' } }] }, finish_reason: null }],
        });
      } else if (event.type === 'tool_delta') {
        send({
          id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta: { tool_calls: [{ index: event.index, function: { arguments: event.argumentsDelta } }] }, finish_reason: null }],
        });
      } else if (event.type === 'usage') {
        usage = mergeUsage(usage, event.usage);
      } else if (event.type === 'done') {
        finishReason = event.finish_reason || finishReason;
      }
    },
    finish(error) {
      ensureRole();
      if (error) {
        send({ error: { message: String(error).slice(0, 300), type: 'upstream_error' } });
        write('data: [DONE]\n\n');
        return;
      }
      send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: mapChatFinishReason(finishReason) }] });
      send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: chatUsage(usage) });
      write('data: [DONE]\n\n');
    },
  };
}

function createResponsesInboundWriter({ model, write }) {
  const translator = createResponsesStreamTranslator({ model, write });
  return {
    push(event) {
      if (event.type === 'text_delta') {
        translator.push({ choices: [{ delta: { content: event.text } }] });
      } else if (event.type === 'tool_start') {
        translator.push({ choices: [{ delta: { tool_calls: [{ index: event.index, id: event.id, function: { name: event.name, arguments: '' } }] } }] });
      } else if (event.type === 'tool_delta') {
        translator.push({ choices: [{ delta: { tool_calls: [{ index: event.index, function: { arguments: event.argumentsDelta } }] } }] });
      } else if (event.type === 'usage') {
        translator.push({ usage: {
          prompt_tokens: event.usage.prompt_tokens,
          completion_tokens: event.usage.completion_tokens,
          total_tokens: event.usage.total_tokens,
          prompt_tokens_details: event.usage.cache_read_tokens != null ? { cached_tokens: event.usage.cache_read_tokens } : undefined,
        } });
      }
    },
    finish(error) {
      if (error) translator.fail(error);
      else translator.finish();
    },
  };
}

function anthropicWriteEvent(write, type, payload) {
  write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
}

function createAnthropicInboundWriter({ model, write }) {
  const id = randomId('msg');
  let started = false;
  let nextBlock = 0;
  let textBlock = null;
  let usage = normalizeUsage(null);
  let finishReason = 'stop';
  const toolBlocks = new Map();
  const startedOrder = [];
  const ensureStarted = () => {
    if (started) return;
    started = true;
    anthropicWriteEvent(write, 'message_start', {
      message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: anthropicUsage(usage) },
    });
  };
  return {
    push(event) {
      ensureStarted();
      if (event.type === 'text_delta') {
        if (textBlock == null) {
          textBlock = nextBlock++;
          startedOrder.push({ kind: 'text', index: textBlock });
          anthropicWriteEvent(write, 'content_block_start', { index: textBlock, content_block: { type: 'text', text: '' } });
        }
        anthropicWriteEvent(write, 'content_block_delta', { index: textBlock, delta: { type: 'text_delta', text: event.text } });
      } else if (event.type === 'tool_start') {
        const blockIndex = nextBlock++;
        toolBlocks.set(event.index, { index: blockIndex, id: event.id, name: event.name });
        startedOrder.push({ kind: 'tool', index: blockIndex });
        anthropicWriteEvent(write, 'content_block_start', {
          index: blockIndex,
          content_block: { type: 'tool_use', id: event.id, name: event.name, input: {} },
        });
      } else if (event.type === 'tool_delta') {
        const block = toolBlocks.get(event.index);
        if (block) anthropicWriteEvent(write, 'content_block_delta', { index: block.index, delta: { type: 'input_json_delta', partial_json: event.argumentsDelta } });
      } else if (event.type === 'usage') {
        usage = mergeUsage(usage, event.usage);
      } else if (event.type === 'done') {
        finishReason = event.finish_reason || finishReason;
      }
    },
    finish(error) {
      ensureStarted();
      if (error) {
        anthropicWriteEvent(write, 'error', { error: { type: 'api_error', message: String(error).slice(0, 300) } });
        return;
      }
      for (const block of startedOrder.sort((a, b) => a.index - b.index)) {
        anthropicWriteEvent(write, 'content_block_stop', { index: block.index });
      }
      anthropicWriteEvent(write, 'message_delta', {
        delta: { stop_reason: anthropicStopReason(finishReason), stop_sequence: null },
        usage: anthropicUsage(usage),
      });
      anthropicWriteEvent(write, 'message_stop', {});
    },
  };
}

function createGeminiInboundWriter({ model, write }) {
  let usage = normalizeUsage(null);
  let finishReason = 'stop';
  const toolCalls = new Map();
  let toolOrder = 0;
  const send = (payload) => write(`data: ${JSON.stringify(payload)}\n\n`);
  return {
    push(event) {
      if (event.type === 'text_delta') {
        send({ candidates: [{ content: { role: 'model', parts: [{ text: event.text }] }, index: 0 }], modelVersion: model });
      } else if (event.type === 'tool_start') {
        toolCalls.set(event.index, { order: toolOrder++, id: event.id, name: event.name, arguments: '' });
      } else if (event.type === 'tool_delta') {
        const call = toolCalls.get(event.index);
        if (call) call.arguments += event.argumentsDelta;
      } else if (event.type === 'usage') {
        usage = mergeUsage(usage, event.usage);
      } else if (event.type === 'done') {
        finishReason = event.finish_reason || finishReason;
      }
    },
    finish(error) {
      if (error) {
        send({ error: { code: 500, message: String(error).slice(0, 300), status: 'INTERNAL' } });
        return;
      }
      const calls = [...toolCalls.values()].sort((a, b) => a.order - b.order);
      const parts = calls.map((call) => ({ functionCall: { name: call.name || 'tool', args: parseObjectArgs(call.arguments) } }));
      send({
        candidates: [{
          content: { role: 'model', parts: parts.length ? parts : [] },
          finishReason: geminiFinishReason(finishReason),
          index: 0,
        }],
        usageMetadata: geminiUsage(usage),
        modelVersion: model,
      });
    },
  };
}

export function createInboundStreamWriter(protocol, options) {
  if (protocol === 'chat') return createChatInboundWriter(options);
  if (protocol === 'responses') return createResponsesInboundWriter(options);
  if (protocol === 'anthropic') return createAnthropicInboundWriter(options);
  if (protocol === 'gemini') return createGeminiInboundWriter(options);
  throw new Error(`unsupported protocol ${protocol}`);
}

/* ============================== 兼容旧接口 ============================== */

export function responsesToChat(body, upstreamModel) {
  return buildChatPayload(parseResponsesRequest(body, upstreamModel), upstreamModel);
}

export function chatToResponses(json, model) {
  return canonicalToResponses(parseUpstreamResponse('chat', json, model), model);
}

function responseBase(model, status = 'completed') {
  return {
    id: randomId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output: [],
    usage: null,
  };
}

/** 生成 Responses SSE 事件，消费上游 Chat Completions 的 chunk（保留原有导出）。 */
export function createResponsesStreamTranslator({ model, write }) {
  const response = responseBase(model, 'in_progress');
  const messageId = randomId('msg');
  let sequence = 0;
  let closed = false;
  let message = null;
  const toolCalls = new Map();
  const outputs = [];
  let nextOutputIndex = 0;

  function send(type, payload) {
    if (closed) return;
    const data = { type, sequence_number: sequence++, ...payload };
    write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  send('response.created', { response: { ...response, output: [] } });

  function ensureMessage() {
    if (message) return message;
    message = { id: messageId, outputIndex: nextOutputIndex++, text: '' };
    send('response.output_item.added', {
      output_index: message.outputIndex,
      item: { id: message.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    send('response.content_part.added', {
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    return message;
  }

  function ensureToolCall(index, delta) {
    if (toolCalls.has(index)) return toolCalls.get(index);
    const entry = {
      id: randomId('fc'),
      callId: delta.id || randomId('call'),
      name: delta.function?.name || '',
      arguments: '',
      outputIndex: nextOutputIndex++,
    };
    toolCalls.set(index, entry);
    send('response.output_item.added', {
      output_index: entry.outputIndex,
      item: { id: entry.id, type: 'function_call', status: 'in_progress', call_id: entry.callId, name: entry.name, arguments: '' },
    });
    return entry;
  }

  function push(chunk) {
    if (closed || !chunk) return;
    if (chunk.usage) {
      const usage = normalizeUsage(chunk.usage, 'chat');
      if (usage.total_tokens != null || usage.prompt_tokens != null) {
        response.usage = responsesUsage(usage);
      }
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      const item = ensureMessage();
      item.text += delta.content;
      send('response.output_text.delta', {
        item_id: item.id,
        output_index: item.outputIndex,
        content_index: 0,
        delta: delta.content,
        logprobs: [],
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const chatIndex = tc.index ?? 0;
        const entry = ensureToolCall(chatIndex, tc);
        if (tc.id) entry.callId = tc.id;
        if (tc.function?.name && !entry.name) entry.name = tc.function.name;
        const argDelta = tc.function?.arguments;
        if (typeof argDelta === 'string' && argDelta.length > 0) {
          entry.arguments += argDelta;
          send('response.function_call_arguments.delta', {
            item_id: entry.id,
            output_index: entry.outputIndex,
            delta: argDelta,
          });
        }
      }
    }
  }

  function finish() {
    if (closed) return;
    if (message) {
      const text = message.text;
      send('response.output_text.done', {
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: 0,
        text,
      });
      const part = { type: 'output_text', text, annotations: [] };
      send('response.content_part.done', {
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: 0,
        part,
      });
      const item = {
        id: message.id,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [part],
      };
      outputs[message.outputIndex] = item;
      send('response.output_item.done', { output_index: message.outputIndex, item });
    }
    const toolEntries = [...toolCalls.values()].sort((a, b) => a.outputIndex - b.outputIndex);
    for (const entry of toolEntries) {
      send('response.function_call_arguments.done', {
        item_id: entry.id,
        output_index: entry.outputIndex,
        arguments: entry.arguments,
      });
      const item = {
        id: entry.id,
        type: 'function_call',
        status: 'completed',
        call_id: entry.callId,
        name: entry.name,
        arguments: entry.arguments,
      };
      outputs[entry.outputIndex] = item;
      send('response.output_item.done', { output_index: entry.outputIndex, item });
    }
    const completed = {
      ...response,
      status: 'completed',
      output: outputs.filter(Boolean),
      usage: response.usage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };
    send('response.completed', { response: completed });
    closed = true;
  }

  function fail(messageText) {
    if (closed) return;
    send('response.failed', {
      response: {
        ...response,
        status: 'failed',
        error: { code: 'upstream_error', message: String(messageText || 'upstream failed').slice(0, 300) },
      },
    });
    closed = true;
  }

  return { push, finish, fail, get usage() { return response.usage; } };
}

/** 从一段 SSE 文本中提取 data 事件（支持 CRLF）。 */
export function createSseParser(onEvent) {
  let buffer = '';
  const parseBlock = (block) => {
    let event = '';
    const dataLines = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) onEvent({ event, data: dataLines.join('\n') });
  };
  return {
    feed(text) {
      buffer += String(text).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        parseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    },
    flush() {
      if (buffer.trim()) parseBlock(buffer);
      buffer = '';
    },
  };
}