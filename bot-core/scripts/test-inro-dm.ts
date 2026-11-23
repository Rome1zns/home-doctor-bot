// Ручная сквозная проверка канала Inrō: шлёт тестовое сообщение реальному контакту.
// Запуск: INRO_API_KEY=... npx tsx scripts/test-inro-dm.ts --username=jane_doe "Привет из теста"
// или:                                                      --id=123 "Привет из теста"

const INRO_MCP_URL = process.env.INRO_MCP_URL || 'https://api.inro.social/mcp';
const INRO_API_KEY = process.env.INRO_API_KEY || '';

function parseArgs(argv: string[]): { id?: number; username?: string; text: string } {
  let id: number | undefined;
  let username: string | undefined;
  const rest: string[] = [];

  for (const arg of argv) {
    if (arg.startsWith('--id=')) id = Number(arg.slice('--id='.length));
    else if (arg.startsWith('--username=')) username = arg.slice('--username='.length);
    else rest.push(arg);
  }

  const text = rest.join(' ').trim() || 'Тестовое сообщение от home-doctor-bot (Inrō)';
  return { id, username, text };
}

async function callInroTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(INRO_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${INRO_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });

  const resText = await res.text();
  if (!res.ok) throw new Error(`Inrō MCP HTTP ${res.status}: ${resText}`);

  const parsed = JSON.parse(resText);
  if (parsed.error) throw new Error(`Inrō MCP RPC error: ${JSON.stringify(parsed.error)}`);
  if (parsed.result?.isError) {
    throw new Error(`Inrō tool error: ${parsed.result.content?.[0]?.text ?? resText}`);
  }
  const text = parsed.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : parsed.result;
}

async function main(): Promise<void> {
  if (!INRO_API_KEY) {
    console.error('INRO_API_KEY не задан');
    process.exit(1);
  }

  const { id, username, text } = parseArgs(process.argv.slice(2));
  if (!id && !username) {
    console.error('Укажите получателя: --id=<contact_id> или --username=<instagram_username>');
    process.exit(1);
  }

  const args: Record<string, unknown> = { content: text };
  if (id) args.contact_ids = [id];
  if (username) args.contact_usernames = [username];

  console.log('Отправка через Inrō:', { ...args });
  const result = await callInroTool('send_message', args);
  console.log('Результат:', result);
}

main().catch((error) => {
  console.error('Ошибка:', error);
  process.exit(1);
});
