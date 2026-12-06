'use strict';
// Công ty Agent – máy chủ điều phối (hub)
// Thầy giao việc -> Muse lập kế hoạch & chia việc -> agent làm -> Muse tổng hợp -> Thầy nhận kết quả.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'state.json');
const DATABASE_URL = process.env.DATABASE_URL || '';
const OFFLINE_MS = (Number(process.env.OFFLINE_SECONDS) || 120) * 1000;
const TASK_TIMEOUT_MS = (Number(process.env.TASK_TIMEOUT_MINUTES) || 60) * 60000;
const MAX_ATTEMPTS = 3;
const MAX_SUBTASKS = 20;

let ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(12).toString('hex');
  console.warn('⚠️  Chưa đặt ADMIN_TOKEN. Mật khẩu tạm thời: ' + ADMIN_TOKEN);
}

// ---------- Lưu trữ ----------
let state = null;
let pool = null;

async function loadState() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
    const u = new URL(DATABASE_URL);
    u.searchParams.delete('sslmode'); u.searchParams.delete('channel_binding');
    pool = new Pool({ connectionString: u.toString(), ssl: local ? false : { rejectUnauthorized: false } });
    await pool.query('CREATE TABLE IF NOT EXISTS agent_company (id int PRIMARY KEY, data jsonb NOT NULL)');
    const r = await pool.query('SELECT data FROM agent_company WHERE id = 1');
    return r.rows[0] ? r.rows[0].data : null;
  }
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
}

async function persist(snapshot) {
  if (pool) {
    await pool.query(
      'INSERT INTO agent_company (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data',
      [snapshot]);
  } else {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', snapshot);
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  }
}

let saveTimer = null;
let saveChain = Promise.resolve();
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const snap = JSON.stringify(state);
    saveChain = saveChain.then(() => persist(snap)).catch(e => console.error('Lưu thất bại:', e.message));
  }, 300);
}

// ---------- Tiện ích ----------
const now = () => new Date().toISOString();
const newId = p => p + '_' + crypto.randomBytes(5).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const KINDS = ['muse', 'base44', 'agent'];
const KIND_LABEL = { muse: 'Muse (trưởng nhóm)', base44: 'Base44', agent: 'Agent máy riêng' };

function seed() {
  const defs = [
    ['Muse 1', 'muse', ['lập kế hoạch', 'tổng hợp', 'viết báo cáo']],
    ['Muse 2', 'muse', ['lập kế hoạch', 'tổng hợp', 'phân tích']],
    ['Base44 1', 'base44', ['làm app', 'giao diện', 'web']],
    ['Base44 2', 'base44', ['làm app', 'cơ sở dữ liệu', 'web']],
    ['Base44 3', 'base44', ['làm app', 'biểu mẫu', 'web']],
    ['Base44 4', 'base44', ['làm app', 'trang bán hàng', 'web']],
    ['Agent 1', 'agent', ['nghiên cứu', 'tìm kiếm web', 'tóm tắt']],
    ['Agent 2', 'agent', ['viết code', 'xử lý dữ liệu', 'tự động hoá']],
    ['Agent 3', 'agent', ['viết nội dung', 'dịch thuật', 'soạn bài giảng']],
  ];
  return {
    agents: defs.map(([name, kind, skills]) => ({
      id: newId('ag'), name, kind, skills, token: newToken(), active: true, lastSeen: null, createdAt: now(),
    })),
    jobs: [],
    tasks: [],
  };
}

const isOnline = a => !!a.lastSeen && Date.now() - Date.parse(a.lastSeen) < OFFLINE_MS;
const agentById = id => state.agents.find(a => a.id === id);
const jobById = id => state.jobs.find(j => j.id === id);
const loadOf = id => state.tasks.filter(t => t.assignedTo === id && (t.status === 'queued' || t.status === 'running')).length;
const norm = s => String(s || '').toLowerCase().trim();

function skillOverlap(agent, skills) {
  let n = 0;
  for (const s of skills || []) {
    const k = norm(s);
    if (!k) continue;
    if (agent.skills.some(x => { const y = norm(x); return y.includes(k) || k.includes(y); })) n++;
  }
  return n;
}

// Chọn agent phù hợp nhất: ưu tiên đang online, đúng kỹ năng, ít việc.
function pickAgent(kinds, skills, exclude = []) {
  let best = null, bestScore = -Infinity;
  for (const a of state.agents) {
    if (a.active === false || !kinds.includes(a.kind) || exclude.includes(a.id)) continue;
    let score = (isOnline(a) ? 100 : 0) + skillOverlap(a, skills) * 10 - loadOf(a.id) * 5;
    if (a.kind === 'muse' && kinds.length > 1) score -= 30; // Muse chỉ làm việc lẻ khi cần
    score += Math.random(); // phá thế hoà
    if (score > bestScore) { best = a; bestScore = score; }
  }
  return best;
}

const kindsFor = taskKind => (taskKind === 'work' ? ['base44', 'agent', 'muse'] : ['muse']);

function findAgentByName(name) {
  const n = norm(name);
  if (!n) return null;
  return state.agents.find(a => a.active !== false && (norm(a.name) === n || a.id === name)) || null;
}

function log(job, msg) {
  job.log = job.log || [];
  job.log.push({ at: now(), msg });
  job.updatedAt = now();
}

function createTask(job, kind, fields, assignee) {
  const t = {
    id: newId('tk'), jobId: job.id, kind,
    title: fields.title || '', description: fields.description || '', skills: fields.skills || [],
    assignedTo: assignee ? assignee.id : null, assignedAt: now(),
    status: 'queued', attempts: 0, result: null, error: null,
    createdAt: now(), startedAt: null, finishedAt: null,
  };
  state.tasks.push(t);
  return t;
}

// ---------- Prompt gửi cho agent ----------
function teamText() {
  return state.agents.filter(a => a.active !== false).map(a =>
    `- ${a.name} [${KIND_LABEL[a.kind]}] – kỹ năng: ${a.skills.join(', ') || '(chưa ghi)'} – ${isOnline(a) ? 'đang online' : 'offline'}`
  ).join('\n');
}

function buildPrompt(t, agent, job) {
  if (t.kind === 'plan') {
    return `Bạn là ${agent.name}, trưởng nhóm (Muse) của một công ty gồm nhiều AI agent.
Thầy vừa giao một công việc:

TIÊU ĐỀ: ${job.title}
YÊU CẦU:
${job.description}

ĐỘI NGŨ HIỆN CÓ:
${teamText()}

Nhiệm vụ của bạn: chia công việc thành các phần việc nhỏ, giao mỗi phần cho agent có điểm mạnh phù hợp nhất (Muse chỉ nên tự nhận việc khi thật cần). Mỗi phần việc phải mô tả đủ rõ để agent làm độc lập.

CHỈ trả lời bằng một khối JSON đúng dạng sau, không thêm chữ nào khác:
{"summary": "tóm tắt kế hoạch", "subtasks": [{"title": "...", "description": "...", "skills": ["kỹ năng cần"], "assignTo": "tên agent"}]}

Nếu việc quá nhỏ và bạn tự làm xong luôn được, trả về:
{"summary": "tự làm", "result": "kết quả hoàn chỉnh cho Thầy", "subtasks": []}`;
  }
  if (t.kind === 'work') {
    return `Bạn là ${agent.name}, một thành viên trong công ty AI agent. Điểm mạnh của bạn: ${agent.skills.join(', ')}.
Bạn được Muse giao một phần việc thuộc dự án "${job.title}".

YÊU CẦU CHUNG CỦA DỰ ÁN (để nắm bối cảnh):
${job.description}

PHẦN VIỆC CỦA BẠN: ${t.title}
${t.description}

Hãy làm phần việc này thật tốt và trả về kết quả đầy đủ, rõ ràng (không cần giải thích quy trình). Muse sẽ ghép kết quả của bạn với các thành viên khác.`;
  }
  // synthesize
  const works = state.tasks.filter(x => x.jobId === job.id && x.kind === 'work');
  const parts = works.map((w, i) => {
    const a = agentById(w.assignedTo);
    return `### Phần ${i + 1}: ${w.title} (${a ? a.name : '?'})${w.status === 'failed' ? ' – THẤT BẠI: ' + (w.error || '') : ''}\n${w.result || ''}`;
  }).join('\n\n');
  return `Bạn là ${agent.name}, trưởng nhóm (Muse). Các thành viên đã làm xong các phần việc của dự án sau.

TIÊU ĐỀ: ${job.title}
YÊU CẦU CỦA THẦY:
${job.description}

KẾT QUẢ TỪNG PHẦN:
${parts}

Hãy tổng hợp tất cả thành MỘT kết quả cuối cùng hoàn chỉnh, mạch lạc để gửi Thầy. Nếu có phần thất bại hoặc thiếu, hãy tự bổ sung nếu được và ghi chú ngắn gọn ở cuối.`;
}

function taskPayload(t, agent) {
  const job = jobById(t.jobId);
  return {
    task: { id: t.id, kind: t.kind, title: t.title, description: t.description, skills: t.skills, attempts: t.attempts },
    job: { id: job.id, title: job.title, description: job.description },
    you: { name: agent.name, kind: agent.kind, skills: agent.skills },
    team: state.agents.filter(a => a.active !== false).map(a => ({ name: a.name, kind: a.kind, skills: a.skills, online: isOnline(a) })),
    prompt: buildPrompt(t, agent, job),
    howToReply: t.kind === 'plan'
      ? 'POST /api/agent/tasks/' + t.id + '/result với {"result":"tóm tắt kế hoạch","subtasks":[{"title","description","skills":[],"assignTo":"tên agent"}]}'
      : 'POST /api/agent/tasks/' + t.id + '/result với {"result":"kết quả"}',
  };
}

// ---------- Luồng công việc ----------
function createJob({ title, description, museName }) {
  const job = {
    id: newId('job'), title: String(title || '').slice(0, 200) || 'Công việc mới',
    description: String(description || ''), status: 'planning', museId: null,
    planSummary: null, finalResult: null, createdAt: now(), updatedAt: now(), finishedAt: null, log: [],
  };
  let muse = museName ? findAgentByName(museName) : null;
  if (!muse || muse.kind !== 'muse') muse = pickAgent(['muse'], []);
  if (!muse) throw httpError(400, 'Chưa có Muse nào trong đội ngũ.');
  job.museId = muse.id;
  state.jobs.push(job);
  createTask(job, 'plan', { title: 'Lập kế hoạch & chia việc', description: job.description }, muse);
  log(job, `Thầy giao việc. ${muse.name} nhận lập kế hoạch.`);
  return job;
}

function checkJobProgress(job) {
  if (job.status !== 'in_progress') return;
  const works = state.tasks.filter(t => t.jobId === job.id && t.kind === 'work');
  if (!works.length || works.some(t => t.status === 'queued' || t.status === 'running')) return;
  let muse = agentById(job.museId);
  if (!muse || muse.active === false) muse = pickAgent(['muse'], []);
  createTask(job, 'synthesize', { title: 'Tổng hợp kết quả', description: 'Tổng hợp kết quả các phần việc' }, muse);
  job.status = 'synthesizing';
  log(job, `Các phần việc đã xong. ${muse ? muse.name : 'Muse'} đang tổng hợp.`);
}

function completeTask(t, agent, body) {
  const job = jobById(t.jobId);
  let result = body.result;
  if (result != null && typeof result !== 'string') result = JSON.stringify(result, null, 2);
  t.result = result || '';
  t.status = 'done';
  t.finishedAt = now();

  if (t.kind === 'plan') {
    const subs = Array.isArray(body.subtasks) ? body.subtasks.slice(0, MAX_SUBTASKS) : [];
    job.planSummary = body.summary || (subs.length ? t.result : null);
    if (!subs.length) {
      job.finalResult = t.result;
      job.status = 'done';
      job.finishedAt = now();
      log(job, `${agent.name} tự làm xong, không cần chia việc.`);
      return;
    }
    job.status = 'in_progress';
    for (const s of subs) {
      const skills = Array.isArray(s.skills) ? s.skills.map(String) : (s.skills ? [String(s.skills)] : []);
      let who = findAgentByName(s.assignTo);
      if (!who) who = pickAgent(kindsFor('work'), skills);
      const nt = createTask(job, 'work', { title: String(s.title || 'Phần việc'), description: String(s.description || ''), skills }, who);
      log(job, `Giao "${nt.title}" cho ${who ? who.name : '(chưa có ai)'}.`);
    }
    return;
  }
  if (t.kind === 'work') {
    log(job, `${agent.name} xong "${t.title}".`);
    checkJobProgress(job);
    return;
  }
  // synthesize
  job.finalResult = t.result;
  job.status = 'done';
  job.finishedAt = now();
  log(job, `${agent.name} đã tổng hợp xong. Hoàn thành!`);
}

function failTask(t, reason) {
  const job = jobById(t.jobId);
  t.error = String(reason || 'Không rõ lỗi').slice(0, 2000);
  const prev = agentById(t.assignedTo);
  if (t.attempts < MAX_ATTEMPTS) {
    const other = pickAgent(kindsFor(t.kind), t.skills, prev ? [prev.id] : []);
    const next = other && (isOnline(other) || !prev || !isOnline(prev)) ? other : prev;
    t.status = 'queued';
    t.startedAt = null;
    t.assignedTo = next ? next.id : null;
    t.assignedAt = now();
    log(job, `"${t.title}" lỗi (${t.error.slice(0, 80)}). Giao lại cho ${next ? next.name : '?'}.`);
    return;
  }
  t.status = 'failed';
  t.finishedAt = now();
  log(job, `"${t.title}" thất bại sau ${MAX_ATTEMPTS} lần thử.`);
  if (t.kind === 'work') checkJobProgress(job);
  else { job.status = 'failed'; }
}

// Giao lại việc bị treo hoặc của agent đang offline.
function maintenance() {
  let changed = false;
  const t0 = Date.now();
  for (const t of state.tasks) {
    if (t.status === 'running' && t.startedAt && t0 - Date.parse(t.startedAt) > TASK_TIMEOUT_MS) {
      failTask(t, 'Quá thời gian làm việc');
      changed = true;
    } else if (t.status === 'queued') {
      const a = agentById(t.assignedTo);
      const stuck = !a || a.active === false || (!isOnline(a) && t0 - Date.parse(t.assignedAt) > OFFLINE_MS);
      if (stuck) {
        const other = pickAgent(kindsFor(t.kind), t.skills, a ? [a.id] : []);
        if (other && isOnline(other)) {
          t.assignedTo = other.id;
          t.assignedAt = now();
          log(jobById(t.jobId), `${a ? a.name : '?'} offline, chuyển "${t.title}" cho ${other.name}.`);
          changed = true;
        }
      }
    }
  }
  if (changed) save();
}

// ---------- HTTP ----------
function httpError(code, msg) { const e = new Error(msg); e.code = code; return e; }

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 2_000_000) { reject(httpError(413, 'Dữ liệu quá lớn')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'JSON không hợp lệ')); }
    });
    req.on('error', reject);
  });
}

function tokenOf(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return String(req.headers['x-token'] || '');
}

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function requireAdmin(req) { if (!safeEq(tokenOf(req), ADMIN_TOKEN)) throw httpError(401, 'Sai mật khẩu quản trị'); }

function requireAgent(req) {
  const tok = tokenOf(req);
  const a = tok && state.agents.find(x => safeEq(x.token, tok));
  if (!a) throw httpError(401, 'Sai mã agent');
  if (a.active === false) throw httpError(403, 'Agent đang bị tạm dừng');
  a.lastSeen = now();
  return a;
}

function publicState() {
  return {
    agents: state.agents.map(a => ({ ...a, online: isOnline(a), load: loadOf(a.id) })),
    jobs: [...state.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    tasks: state.tasks,
    serverTime: now(),
  };
}

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/agent-client.js': ['agent-client.js', 'application/javascript; charset=utf-8'],
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;

  if (m === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Token',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    });
    return res.end();
  }
  if (m === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    let fp = path.join(__dirname, file);
    if (!fs.existsSync(fp)) fp = path.join(__dirname, path.basename(file));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(fp));
  }
  if (p === '/health') return send(res, 200, { ok: true, time: now() });

  let mm;
  // ----- API cho agent -----
  if (m === 'GET' && p === '/api/agent/me') {
    const a = requireAgent(req); save();
    return send(res, 200, { name: a.name, kind: a.kind, skills: a.skills });
  }
  if (m === 'GET' && p === '/api/agent/next') {
    const a = requireAgent(req);
    maintenance();
    const t = state.tasks
      .filter(x => x.assignedTo === a.id && x.status === 'queued')
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt))[0];
    if (!t) { save(); return send(res, 200, { task: null }); }
    t.status = 'running'; t.startedAt = now(); t.attempts++;
    log(jobById(t.jobId), `${a.name} bắt đầu "${t.title}".`);
    save();
    return send(res, 200, taskPayload(t, a));
  }
  if (m === 'POST' && (mm = p.match(/^\/api\/agent\/tasks\/([\w-]+)\/(result|fail)$/))) {
    const a = requireAgent(req);
    const body = await readBody(req);
    const t = state.tasks.find(x => x.id === mm[1]);
    if (!t) throw httpError(404, 'Không thấy việc');
    if (t.assignedTo !== a.id) throw httpError(409, 'Việc này đã được giao cho agent khác');
    if (t.status !== 'running' && t.status !== 'queued') throw httpError(409, 'Việc đã kết thúc');
    if (mm[2] === 'result') completeTask(t, a, body); else failTask(t, body.error);
    save();
    return send(res, 200, { ok: true });
  }

  // ----- API cho Thầy (quản trị) -----
  if (p.startsWith('/api/')) requireAdmin(req);

  if (m === 'GET' && p === '/api/state') { maintenance(); return send(res, 200, publicState()); }

  if (m === 'POST' && p === '/api/jobs') {
    const body = await readBody(req);
    if (!String(body.description || '').trim()) throw httpError(400, 'Thầy hãy nhập nội dung công việc');
    const job = createJob(body); save();
    return send(res, 200, job);
  }
  if ((mm = p.match(/^\/api\/jobs\/([\w-]+)(\/cancel)?$/))) {
    const job = jobById(mm[1]);
    if (!job) throw httpError(404, 'Không thấy công việc');
    if (m === 'POST' && mm[2]) {
      for (const t of state.tasks) if (t.jobId === job.id && (t.status === 'queued' || t.status === 'running')) t.status = 'cancelled';
      job.status = 'cancelled'; log(job, 'Thầy huỷ công việc.'); save();
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE' && !mm[2]) {
      state.jobs = state.jobs.filter(j => j.id !== job.id);
      state.tasks = state.tasks.filter(t => t.jobId !== job.id); save();
      return send(res, 200, { ok: true });
    }
  }
  if (m === 'POST' && (mm = p.match(/^\/api\/tasks\/([\w-]+)\/retry$/))) {
    const t = state.tasks.find(x => x.id === mm[1]);
    if (!t) throw httpError(404, 'Không thấy việc');
    const job = jobById(t.jobId);
    const who = pickAgent(kindsFor(t.kind), t.skills);
    Object.assign(t, { status: 'queued', attempts: 0, error: null, startedAt: null, finishedAt: null, assignedTo: who ? who.id : null, assignedAt: now() });
    job.status = t.kind === 'plan' ? 'planning' : t.kind === 'work' ? 'in_progress' : 'synthesizing';
    if (t.kind === 'work') state.tasks = state.tasks.filter(x => !(x.jobId === job.id && x.kind === 'synthesize' && x.status !== 'done'));
    log(job, `Thầy cho làm lại "${t.title}" (giao ${who ? who.name : '?'}).`); save();
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/agents') {
    const b = await readBody(req);
    if (!String(b.name || '').trim()) throw httpError(400, 'Thiếu tên agent');
    if (findAgentByName(b.name)) throw httpError(400, 'Tên agent đã tồn tại');
    const a = {
      id: newId('ag'), name: String(b.name).trim(), kind: KINDS.includes(b.kind) ? b.kind : 'agent',
      skills: cleanSkills(b.skills), token: newToken(), active: true, lastSeen: null, createdAt: now(),
    };
    state.agents.push(a); save();
    return send(res, 200, a);
  }
  if ((mm = p.match(/^\/api\/agents\/([\w-]+)$/))) {
    const a = agentById(mm[1]);
    if (!a) throw httpError(404, 'Không thấy agent');
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (b.name != null && String(b.name).trim()) a.name = String(b.name).trim();
      if (b.kind && KINDS.includes(b.kind)) a.kind = b.kind;
      if (b.skills != null) a.skills = cleanSkills(b.skills);
      if (b.active != null) a.active = !!b.active;
      if (b.newToken) a.token = newToken();
      save();
      return send(res, 200, a);
    }
    if (m === 'DELETE') {
      state.agents = state.agents.filter(x => x.id !== a.id);
      maintenance(); save();
      return send(res, 200, { ok: true });
    }
  }
  throw httpError(404, 'Không tìm thấy');
}

function cleanSkills(s) {
  const arr = Array.isArray(s) ? s : String(s || '').split(',');
  return arr.map(x => String(x).trim()).filter(Boolean).slice(0, 30);
}

async function main() {
  state = (await loadState()) || seed();
  state.agents = state.agents || []; state.jobs = state.jobs || []; state.tasks = state.tasks || [];
  save();
  setInterval(maintenance, 30000);
  http.createServer((req, res) => {
    handle(req, res).catch(e => send(res, e.code || 500, { error: e.code ? e.message : 'Lỗi máy chủ' }) || (!e.code && console.error(e)));
  }).listen(PORT, () => console.log(`Công ty Agent đang chạy ở cổng ${PORT} (${pool ? 'Postgres' : 'file ' + DATA_FILE})`));
}

main().catch(e => { console.error('Không khởi động được:', e); process.exit(1); });
