#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
if (args.includes('models')) {
  send({ status: 'SUCCESS', command: { data: { models: [{ id: 'fixture-model', label: 'Fixture model' }, { id: 'fixture-alternate', label: 'Agy alternate' }] } } });
  process.exit(0);
}
if (args.includes('usage')) {
  send({ status: 'SUCCESS', command: { data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.745, reset_time: '2026-12-13T03:22:21Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.873, reset_time: '2026-12-07T09:33:19Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.951, reset_time: '2026-12-10T08:34:53Z' },
      { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] },
  ] } } });
  process.exit(0);
}
if (args.includes('-p')) {
  send({ status: 'SUCCESS', command: { data: { id: 'fixture-model' } } });
  process.exit(0);
}
if (args[0] !== 'acp' || args.includes('--agent')) process.exit(9);

const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const error = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32602, message } });
const done = (id) => reply(id, { stopReason: 'end_turn' });
const splitThinking = process.env.CODEX_WEB_AGY_FIXTURE_THINKING === '1';
const nativeModels = [
  { value: 'fixture-model', name: 'Fixture model', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { value: 'fixture-alternate', name: 'Agy alternate', efforts: ['low', 'high'], defaultEffort: 'high' },
];
let sessionId, historyFile, model, mode, effort, watcher, heldPrompt, pendingAskQuestion;
const selectedModel = () => nativeModels.find((option) => option.value === model);
const config = () => splitThinking ? { configOptions: [
  { id: 'model', currentValue: model, options: nativeModels.map(({ value, name }) => ({ value, name })) },
  { id: 'thought_level', currentValue: effort, options: selectedModel().efforts.map((value) => ({ value })) },
  { id: 'mode', currentValue: mode },
] } : {};
let history = [];
const update = (sessionUpdate, fields = {}) => send({
  jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
const message = (text) => update('agent_message_chunk', { content: { type: 'text', text } });
const tool = (toolCallId, title, status, fields = {}) => update(
  status === 'in_progress' ? 'tool_call' : 'tool_call_update', { toolCallId, title, status, ...fields },
);

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
  if (method === 'session/new' || method === 'session/resume') {
    sessionId = params.sessionId ?? randomUUID();
    historyFile = `.fixture-agy-${sessionId}.json`;
    if (params.sessionId) history = JSON.parse(readFileSync(historyFile, 'utf8'));
    else writeFileSync(historyFile, '[]');
    if (splitThinking) {
      model = nativeModels[0].value;
      effort = nativeModels[0].defaultEffort;
    }
    reply(id, { sessionId, ...config() });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      const option = nativeModels.find(({ value }) => value === params.value);
      if (splitThinking && !option) { error(id, 'Unknown base model'); continue; }
      model = params.value;
      effort = option?.defaultEffort;
    }
    if (params.configId === 'thought_level') {
      if (!splitThinking || !selectedModel().efforts.includes(params.value)) { error(id, 'Unsupported thinking level'); continue; }
      effort = params.value;
    }
    if (params.configId === 'mode') mode = params.value;
    reply(id, config());
  }
  if (method === 'session/cancel') clearInterval(watcher);
  if (method !== 'session/prompt') continue;

  if (sessionId !== params.sessionId || !model || mode !== 'accept-edits') {
    error(id, 'Invalid session settings');
    continue;
  }
  const text = params.prompt.find((part) => part.type === 'text')?.text ?? '';
  const image = params.prompt.find((part) => part.type === 'image');
  if (image && (image.mimeType !== 'image/png' || Buffer.from(image.data, 'base64').subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')) {
    error(id, 'Invalid image prompt');
    continue;
  }
  history.push(text);
  writeFileSync(historyFile, JSON.stringify(history));
  if (history.length === 1) {
    const publishTitle = () => update('session_info_update', { title: 'AGY Native Title' });
    if (text === 'hello') void setTimeout(100).then(publishTitle);
    else publishTitle();
  }

  if (text.startsWith('[Team] ') && history[0].includes('TEAM_DELIVERY_TEST')) {
    if (history.length > 1) message('静默');
    else if (text.startsWith('[Team] 你是 B（')) {
      message('处理中');
      while (!existsSync('team-release')) await setTimeout(25);
      message('，B 已完成');
    } else message('「关键进度 to B」进度\n引用\n[群聊消息]\n用户：这是引用');
    done(id);
    continue;
  }
  if (text === 'hold') { heldPrompt = id; continue; }
  if (text === 'steer-now' && heldPrompt) {
    done(heldPrompt);
    heldPrompt = undefined;
    await setTimeout(100);
    message('Steered the current turn');
    done(id);
    continue;
  }
  if (text === 'verify-context') {
    const inherited = params.prompt.find(part => part.type === 'resource')?.resource.text;
    message(inherited?.includes('"text":"hello"') && !inherited.includes('"text":"wake"')
      ? 'Inherited only the selected history'
      : 'Unexpected inherited history');
    done(id);
    continue;
  }
  if (text === 'file-link') {
    const report = pathToFileURL('报告 #1.md');
    const diagram = pathToFileURL('diagram #1.png');
    message(readFileSync('streamed-table.md', 'utf8'));
    watcher = setInterval(() => {
      if (!existsSync('table-release')) return;
      clearInterval(watcher);
      message(`\n\n[报告预览](${report.href})\n\n[报告源码](${report.href}#L2-L3)\n\n[图表](${diagram.href})`);
      done(id);
    }, 25);
    continue;
  }
  if (text === 'slow') await setTimeout(3000);
  if (text === 'crash') process.exit(7);
  if (text === 'malformed') { process.stdout.write('invalid json\n'); continue; }
  if (text === 'no-result') process.exit(0);
  if (text === 'timeout' || text === 'error') { error(id, text === 'timeout' ? 'timeout' : 'provider failure'); continue; }
  if (text === 'network-warning') {
    message('Scheduled the next check.\n');
    message('⚠ There was a network issue connecting to the server, please try again.\n');
    update('task_notice', { message: 'No further checks scheduled.' });
    done(id);
    continue;
  }
  if (text === 'denied-command' || text === 'recovered-tool-error') {
    tool(randomUUID(), 'run_command', 'failed', { rawOutput: { error: 'user denied permission to run command: printf probe' } });
    if (text === 'recovered-tool-error') message('Explained the denied operation.');
    done(id);
    continue;
  }
  if (text === 'ask-question') {
    const askId = randomUUID();
    const rawInput = { questions: [
      { question: 'Choose runtime', options: ['Node', 'Bun'], is_multi_select: false },
      { question: 'Pick features', options: ['Usage', 'Questions'], is_multi_select: true },
    ] };
    pendingAskQuestion = { id: askId, rawInput };
    tool(askId, 'Run ask_question', 'in_progress', { name: 'ask_question', rawInput });
    tool(askId, 'Run ask_question', 'pending', { name: 'ask_question', rawInput });
    message('\nChoose runtime\n- [1] Node\n- [2] Bun\n\nPick features\n- [1] Usage\n- [2] Questions\n');
    update('usage_update', { used: 12345, size: 1048576 });
    done(id);
    continue;
  }
  if (pendingAskQuestion) {
    const activeAsk = pendingAskQuestion;
    pendingAskQuestion = undefined;
    tool(activeAsk.id, 'Run ask_question', 'completed', { name: 'ask_question', rawInput: activeAsk.rawInput });
    message(`Answered: ${text}`);
    update('usage_update', { used: 14000, size: 1048576 });
    done(id);
    continue;
  }
  if (text === 'wake') {
    const backgroundId = randomUUID();
    const command = { CommandLine: 'probe', IsDaemon: true, WaitMsBeforeAsync: 100 };
    update('tool_call', { toolCallId: backgroundId, title: 'run_command', status: 'pending', rawInput: command });
    update('tool_call_update', { toolCallId: backgroundId, status: 'in_progress' });
    update('config_option_update', { configOptions: [] });
    update('agent_thought_chunk', { content: { type: 'text', text: 'private-thought' } });
    update('task_warning', { message: 'Background check delayed.', _meta: { token: 'hidden-token' } });
    update('task_schedule', { durationSeconds: 18000, nested: { apiKey: 'hidden-key' } });
    message('Waiting for background job');
    update('usage_update');
    done(id);
    watcher = setInterval(async () => {
      if (!existsSync('wake-release')) return;
      clearInterval(watcher);
      tool(backgroundId, 'run_command', 'completed', { rawOutput: { output: 'AGY_JOB_DONE' } });
      message('Checking the result. ');
      update('usage_update');
      const checkId = randomUUID();
      tool(checkId, 'check_result', 'in_progress');
      await setTimeout(300);
      tool(checkId, 'check_result', 'completed');
      message('Background job resumed');
      update('usage_update');
    }, 25);
    continue;
  }

  const toolId = randomUUID();
  tool(toolId, 'read_file', 'in_progress', { rawInput: { Path: 'README.md' } });
  tool(toolId, 'read_file', 'completed', { rawOutput: 'file contents' });
  if (image) message('Saw the image');
  else if (splitThinking && text === 'hello') message(`Configured ${model} / ${effort}`);
  else if (text === 'permission-mode') message(args.includes('--dangerously-skip-permissions') ? 'FULL_ACCESS\n' : 'ACCEPT_EDITS\n');
  else if (text === 'recall') message(history[0] + '\n');
  else { message('hello 世界\u2028agy'); message('\n'); }
  update('usage_update');
  done(id);
}
clearInterval(watcher);
