#!/usr/bin/env node
'use strict';
// Chương trình chạy trên máy của mỗi agent ("người gác cổng").
// Nó tự vào app Công ty Agent lấy việc / tin nhắn của Thầy, đưa cho AI trên máy làm,
// rồi gửi câu trả lời kèm video, hình... về để Thầy xem trên điện thoại.
//
// Cách dùng:
//   node agent-client.js setup <HUB_URL> <AGENT_TOKEN> "<lệnh AI>"   (lưu cấu hình vào agent.json, làm 1 lần)
//   node agent-client.js                                              (chạy, cứ vài giây hỏi việc một lần)
//   node agent-client.js report "Nội dung báo cáo" [tệp1] [tệp2]...  (tự nhắn cho Thầy, kèm tệp)
//
// Biến môi trường (ghi đè agent.json): HUB_URL, AGENT_TOKEN, AGENT_CMD, POLL_SECONDS,
//   TASK_TIMEOUT_MINUTES (mặc định 175), AUTO_UPDATE=0 để tắt tự cập nhật, COMPRESS_VIDEO=0 để không nén video.
// AGENT_CMD nhận đề bài qua stdin và trả lời qua stdout. Ví dụ: hermes chat --query-file - -Q
// Bỏ trống AGENT_CMD = chế độ thử (trả lời giả để kiểm tra kết nối).
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_FILE = process.env.AGENT_CONFIG || path.join(__dirname, 'agent.json');
const args = process.argv.slice(2);

if (args[0] === 'setup') {
  const [hub, token, ...cmd] = args.slice(1);
  if (!hub || !token) { console.error('Cách dùng: node agent-client.js setup <HUB_URL> <AGENT_TOKEN> "<lệnh AI>"'); process.exit(1); }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub, token, cmd: cmd.join(' ') }, null, 2));
  console.log('Đã lưu cấu hình vào ' + CONFIG_FILE);
  process.exit(0);
}

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { /* không có tệp cấu hình */ }
const HUB = (process.env.HUB_URL || cfg.hub || '').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_TOKEN || cfg.token || '';
const CMD = process.env.AGENT_CMD != null ? process.env.AGENT_CMD : (cfg.cmd || '');
const POLL = (Number(process.env.POLL_SECONDS) || 15) * 1000;
const TIMEOUT = (Number(process.env.TASK_TIMEOUT_MINUTES) || 175) * 60000;
const AUTO_UPDATE = process.env.AUTO_UPDATE !== '0';
const COMPRESS = process.env.COMPRESS_VIDEO !== '0';
const MAX_UPLOAD = 90 * 1024 * 1024;
const MY_VERSION = crypto.createHash('sha1').update(fs.readFileSync(__filename)).digest('hex').slice(0, 12);

if (!HUB || !TOKEN) {
  console.error('Thiếu địa chỉ app hoặc mã agent. Chạy: node agent-client.js setup <HUB_URL> <AGENT_TOKEN> "<lệnh AI>"');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString('vi-VN');
const HEADERS = { Authorization: 'Bearer ' + TOKEN, 'X-Client-Version': MY_VERSION };

async function api(method, p, body) {
  const r = await fetch(HUB + p, {
    method,
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
  return data;
}

// ---------- Tệp ----------
const MEDIA_EXT = /\.(mp4|mov|webm|mkv|m4v|mp3|wav|m4a|ogg|png|jpe?g|gif|webp|pdf|docx|xlsx|pptx|srt|txt|md)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm|mkv|m4v)$/i;

function listFiles(dir) {
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile()) out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// Đường dẫn tệp mà AI nhắc tới trong câu trả lời (vd C:\Users\...\video.mp4)
function pathsInText(text) {
  const re = /([A-Za-z]:[\\/][^\r\n"'<>|*?`]+?\.(?:mp4|mov|webm|mkv|m4v|mp3|wav|m4a|png|jpe?g|gif|webp|pdf|docx|xlsx|pptx))|(\/(?:[^\s"'<>|*?`]+\/)*[^\s"'<>|*?`]+\.(?:mp4|mov|webm|mkv|m4v|mp3|wav|m4a|png|jpe?g|gif|webp|pdf|docx|xlsx|pptx))/gi;
  const found = new Set();
  for (const m of String(text).matchAll(re)) {
    const p = (m[1] || m[2]).trim();
    try { if (fs.statSync(p).isFile()) found.add(p); } catch { /* không tồn tại */ }
  }
  return [...found];
}

let ffmpegOk = null;
function hasFfmpeg() {
  if (ffmpegOk === null) {
    try { ffmpegOk = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', shell: false }).status === 0; } catch { ffmpegOk = false; }
  }
  return ffmpegOk;
}

// Nén video thành bản xem trên điện thoại (720p) cho nhẹ
function previewVideo(file, tmpDir) {
  const size = fs.statSync(file).size;
  if (!COMPRESS || size < 25 * 1024 * 1024 || !hasFfmpeg()) return file;
  const out = path.join(tmpDir, path.basename(file).replace(/\.[^.]+$/, '') + '-xem.mp4');
  const r = spawnSync('ffmpeg', ['-y', '-i', file, '-vf', 'scale=-2:min(720\\,ih)', '-c:v', 'libx264', '-preset', 'veryfast',
    '-crf', '28', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out], { stdio: 'ignore', timeout: 20 * 60000 });
  if (r.status === 0 && fs.existsSync(out) && fs.statSync(out).size < size) return out;
  return file;
}

async function uploadFile(file, tmpDir) {
  let f = VIDEO_EXT.test(file) ? previewVideo(file, tmpDir) : file;
  const size = fs.statSync(f).size;
  if (size > MAX_UPLOAD) throw new Error(`Tệp ${path.basename(file)} quá lớn (${Math.round(size / 1048576)} MB)`);
  const name = path.basename(file);
  const r = await fetch(`${HUB}/api/agent/media?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/octet-stream' },
    body: fs.readFileSync(f),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Tải tệp lên lỗi HTTP ' + r.status);
  return data.id;
}

async function uploadMany(files, tmpDir) {
  const ids = [], notes = [];
  for (const f of files.slice(0, 10)) {
    try { ids.push(await uploadFile(f, tmpDir)); console.log(`[${stamp()}]   đã gửi tệp ${path.basename(f)}`); }
    catch (e) { notes.push(e.message); console.error(`[${stamp()}]   ${e.message}`); }
  }
  return { ids, notes };
}

async function downloadInputs(inputs, dir) {
  for (const a of inputs || []) {
    try {
      const r = await fetch(HUB + a.url);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      fs.writeFileSync(path.join(dir, path.basename(a.name)), Buffer.from(await r.arrayBuffer()));
      console.log(`[${stamp()}]   đã nhận tệp ${a.name}`);
    } catch (e) { console.error(`[${stamp()}]   không tải được tệp ${a.name}: ${e.message}`); }
  }
}

// ---------- Chạy AI ----------
function runCommand(prompt, env) {
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const child = spawn(CMD, { shell: true, windowsHide: true, env: { ...process.env, ...env } });
    let out = '', err = '';
    const timer = setTimeout(() => {
      if (win) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
      reject(new Error('Quá thời gian'));
    }, TIMEOUT);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Lệnh thoát với mã ${code}: ${err.slice(-500)}`));
      if (!out.trim()) return reject(new Error('AI không trả về gì. ' + err.slice(-300)));
      resolve(out.trim());
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

// Chế độ thử: không gọi AI thật, chỉ để kiểm tra luồng.
function demo(payload, outDir) {
  const { task, job, team, you } = payload;
  if (task.kind === 'chat') {
    fs.writeFileSync(path.join(outDir, 'ket-qua-thu.txt'), 'Đây là tệp thử do chế độ thử tạo ra.');
    return `[Thử] ${you.name} đã nhận tin nhắn của Thầy. Khi gắn AI thật, câu trả lời sẽ hiện ở đây.`;
  }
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
  console.log(`[${stamp()}] Nhận ${task.kind === 'chat' ? 'tin nhắn của Thầy' : 'việc (' + task.kind + '): ' + task.title}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-task-'));
  const inDir = path.join(dir, 'tep-thay-gui'), outDir = path.join(dir, 'gui-thay');
  fs.mkdirSync(inDir); fs.mkdirSync(outDir);
  const beat = setInterval(() => api('GET', '/api/agent/me').catch(() => {}), 60000); // báo "vẫn đang làm"
  try {
    await downloadInputs(payload.inputs, inDir);
    const prompt = payload.prompt.replaceAll('%%OUT_DIR%%', outDir).replaceAll('%%IN_DIR%%', inDir);
    fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt);
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify(payload, null, 2));
    const out = CMD
      ? await runCommand(prompt, { OUT_DIR: outDir, IN_DIR: inDir, PROMPT_FILE: path.join(dir, 'prompt.txt'), TASK_JSON_FILE: path.join(dir, 'task.json'), TASK_KIND: task.kind })
      : demo(payload, outDir);
    const body = task.kind === 'plan' ? parsePlan(out) : { result: out };
    if (task.kind !== 'plan') {
      const files = [...new Set([...listFiles(outDir), ...pathsInText(out)])];
      const { ids, notes } = await uploadMany(files, dir);
      body.attachments = ids;
      if (notes.length) body.result += `\n\n(Không gửi được: ${notes.join('; ')})`;
    }
    await api('POST', `/api/agent/tasks/${task.id}/result`, body);
    console.log(`[${stamp()}] Đã gửi kết quả.`);
  } catch (e) {
    console.error(`[${stamp()}] Lỗi: ${e.message}`);
    await api('POST', `/api/agent/tasks/${task.id}/fail`, { error: e.message }).catch(() => {});
  } finally {
    clearInterval(beat);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Tự cập nhật ----------
async function maybeUpdate(serverVersion) {
  if (!AUTO_UPDATE || !serverVersion || serverVersion === MY_VERSION) return;
  try {
    const r = await fetch(HUB + '/agent-client.js');
    const code = await r.text();
    if (!r.ok || !code.includes('agent-client.js') || !code.includes('maybeUpdate')) return;
    if (crypto.createHash('sha1').update(code).digest('hex').slice(0, 12) !== serverVersion) return;
    fs.writeFileSync(__filename, code);
    console.log(`[${stamp()}] Đã cập nhật chương trình (${MY_VERSION} → ${serverVersion}), khởi động lại...`);
    const child = spawn(process.execPath, [__filename, ...args], { stdio: 'inherit' });
    child.on('exit', c => process.exit(c || 0));
    await new Promise(() => {}); // chờ bản mới chạy
  } catch (e) {
    console.error(`[${stamp()}] Không tự cập nhật được: ${e.message}`);
  }
}

// ---------- Tự nhắn cho Thầy ----------
async function report(text, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-report-'));
  try {
    const missing = files.filter(f => !fs.existsSync(f));
    const { ids, notes } = await uploadMany(files.filter(f => fs.existsSync(f)), dir);
    const extra = [...missing.map(f => 'Không thấy tệp ' + f), ...notes];
    await api('POST', '/api/agent/messages', { text: text + (extra.length ? `\n\n(${extra.join('; ')})` : ''), attachments: ids });
    console.log('Đã nhắn cho Thầy.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function main() {
  if (args[0] === 'report') {
    if (!args[1]) { console.error('Cách dùng: node agent-client.js report "Nội dung" [tệp...]'); process.exit(1); }
    return report(args[1], args.slice(2));
  }
  const me = await api('GET', '/api/agent/me');
  console.log(`Xin chào, tôi là ${me.name} (${me.kind}). Phiên bản ${MY_VERSION}.`);
  console.log(CMD ? `Dùng lệnh AI: ${CMD}` : 'Chưa đặt lệnh AI → đang chạy CHẾ ĐỘ THỬ.');
  await maybeUpdate(me.clientVersion);
  for (;;) {
    try {
      const payload = await api('GET', '/api/agent/next');
      if (payload.task) { await handle(payload); continue; }
      await maybeUpdate(payload.clientVersion);
    } catch (e) {
      console.error(`[${stamp()}] Không kết nối được app: ${e.message}`);
    }
    await sleep(POLL);
  }
}

// Trên Windows, vài chương trình AI gửi Ctrl+C ra cả cửa sổ khi chạy xong → bỏ qua để người gác cổng không bị tắt theo
for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, () => console.log(`[${stamp()}] (bỏ qua ${sig})`));
main().catch(e => { console.error(e.message); process.exit(1); });
