#!/usr/bin/env node
'use strict';
// Chương trình chạy trên máy riêng của mỗi agent.
// Nó tự vào "Công ty Agent" lấy việc, gọi AI trên máy để làm, rồi gửi kết quả về.
//
// Biến môi trường:
//   HUB_URL       Địa chỉ app, ví dụ https://cong-ty-agent.onrender.com
//   AGENT_TOKEN   Mã của agent (lấy ở tab "Đội ngũ")
//   AGENT_CMD     Lệnh gọi AI trên máy này. Đề bài được đưa vào stdin, kết quả lấy từ stdout.
//                 Ví dụ: claude -p   |   ollama run llama3   |   python my_agent.py
//                 Bỏ trống = chế độ thử (trả kết quả giả để kiểm tra luồng).
//   POLL_SECONDS  Bao lâu hỏi việc một lần (mặc định 15)
//   TASK_TIMEOUT_MINUTES  Thời gian tối đa cho một việc (mặc định 55)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HUB = (process.env.HUB_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_TOKEN || '';
const CMD = process.env.AGENT_CMD || '';
const POLL = (Number(process.env.POLL_SECONDS) || 15) * 1000;
const TIMEOUT = (Number(process.env.TASK_TIMEOUT_MINUTES) || 55) * 60000;

if (!HUB || !TOKEN) {
  console.error('Thiếu HUB_URL hoặc AGENT_TOKEN. Xem hướng dẫn trong tab "Đội ngũ" của app.');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString('vi-VN');

async function api(method, p, body) {
  const r = await fetch(HUB + p, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
  return data;
}

function runCommand(prompt, payload) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-task-'));
    const promptFile = path.join(dir, 'prompt.txt');
    const taskFile = path.join(dir, 'task.json');
    fs.writeFileSync(promptFile, prompt);
    fs.writeFileSync(taskFile, JSON.stringify(payload, null, 2));
    const child = spawn(CMD, {
      shell: true,
      env: { ...process.env, PROMPT_FILE: promptFile, TASK_JSON_FILE: taskFile, TASK_KIND: payload.task.kind },
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Quá thời gian')); }, TIMEOUT);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      if (code !== 0) return reject(new Error(`Lệnh thoát với mã ${code}: ${err.slice(-500)}`));
      if (!out.trim()) return reject(new Error('AI không trả về gì. ' + err.slice(-300)));
      resolve(out.trim());
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

// Chế độ thử: không gọi AI thật, chỉ để kiểm tra luồng giao việc.
function demo(payload) {
  const { task, job, team, you } = payload;
  if (task.kind === 'plan') {
    const workers = team.filter(a => a.kind !== 'muse');
    const pick = (i) => workers[i % Math.max(workers.length, 1)];
    const steps = ['Nghiên cứu và thu thập thông tin', 'Thực hiện phần chính', 'Kiểm tra và hoàn thiện'];
    return JSON.stringify({
      summary: `[Thử] ${you.name} chia "${job.title}" thành ${steps.length} phần.`,
      subtasks: steps.map((s, i) => ({ title: s, description: `${s} cho: ${job.description}`, skills: pick(i) ? pick(i).skills.slice(0, 1) : [], assignTo: pick(i) ? pick(i).name : '' })),
    });
  }
  if (task.kind === 'work') return `[Thử] ${you.name} đã làm xong "${task.title}".`;
  return `[Thử] ${you.name} tổng hợp kết quả cuối cho "${job.title}".\n\n` + payload.prompt.split('KẾT QUẢ TỪNG PHẦN:')[1];
}

function parsePlan(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try {
      const j = JSON.parse(text.slice(s, e + 1));
      const subtasks = Array.isArray(j.subtasks) ? j.subtasks : [];
      return { result: j.result || j.summary || '', summary: j.summary || '', subtasks };
    } catch { /* không phải JSON – coi như Muse tự làm luôn */ }
  }
  return { result: text, subtasks: [] };
}

async function handle(payload) {
  const { task } = payload;
  console.log(`[${stamp()}] Nhận việc (${task.kind}): ${task.title}`);
  try {
    const out = CMD ? await runCommand(payload.prompt, payload) : demo(payload);
    const body = task.kind === 'plan' ? parsePlan(out) : { result: out };
    await api('POST', `/api/agent/tasks/${task.id}/result`, body);
    console.log(`[${stamp()}] Đã gửi kết quả: ${task.title}`);
  } catch (e) {
    console.error(`[${stamp()}] Lỗi: ${e.message}`);
    await api('POST', `/api/agent/tasks/${task.id}/fail`, { error: e.message }).catch(() => {});
  }
}

async function main() {
  const me = await api('GET', '/api/agent/me');
  console.log(`Xin chào, tôi là ${me.name} (${me.kind}). Kỹ năng: ${me.skills.join(', ')}`);
  console.log(CMD ? `Dùng lệnh AI: ${CMD}` : 'Chưa đặt AGENT_CMD → đang chạy CHẾ ĐỘ THỬ.');
  for (;;) {
    try {
      const payload = await api('GET', '/api/agent/next');
      if (payload.task) { await handle(payload); continue; }
    } catch (e) {
      console.error(`[${stamp()}] Không kết nối được app: ${e.message}`);
    }
    await sleep(POLL);
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
