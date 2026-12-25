'use strict';
// Công ty Agent – máy chủ điều phối (hub)
// - Thầy giao việc -> Muse chia việc -> agent làm -> Muse tổng hợp
// - Tin nhắn: Thầy chat với từng agent, agent trả lời kèm video/hình xem được trên điện thoại
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, 'state.json');
const DATABASE_URL = process.env.DATABASE_URL || '';
const OFFLINE_MS = (Number(process.env.OFFLINE_SECONDS) || 120) * 1000;
const TASK_TIMEOUT_MS = (Number(process.env.TASK_TIMEOUT_MINUTES) || 180) * 60000;
const MEDIA_MAX_BYTES = (Number(process.env.MEDIA_MAX_MB) || 95) * 1024 * 1024;
const MEDIA_TOTAL_BYTES = (Number(process.env.MEDIA_MAX_TOTAL_MB) || 350) * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_SUBTASKS = 20;
const KEEP_MESSAGES = 400; // mỗi agent

let ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(12).toString('hex');
  console.warn('⚠️  Chưa đặt ADMIN_TOKEN. Mật khẩu tạm thời: ' + ADMIN_TOKEN);
}

const CLIENT_FILE = path.join(__dirname, 'agent-client.js');
const CLIENT_VERSION = fs.existsSync(CLIENT_FILE)
  ? crypto.createHash('sha1').update(fs.readFileSync(CLIENT_FILE)).digest('hex').slice(0, 12) : '';

// ---------- Lưu trữ trạng thái ----------
let state = null;
let pool = null;

async function loadState() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
    const u = new URL(DATABASE_URL);
    u.searchParams.delete('sslmode'); u.searchParams.delete('channel_binding');
    pool = new Pool({ connectionString: u.toString(), ssl: local ? false : { rejectUnauthorized: false }, max: 4 });
    await pool.query('CREATE TABLE IF NOT EXISTS agent_company (id int PRIMARY KEY, data jsonb NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS agent_media_chunks (id text NOT NULL, seq int NOT NULL, data bytea NOT NULL, PRIMARY KEY (id, seq))');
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

// ---------- Lưu trữ tệp (video, hình) ----------
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const media = {
  async writeChunk(id, seq, buf) {
    if (pool) return pool.query('INSERT INTO agent_media_chunks (id, seq, data) VALUES ($1, $2, $3)', [id, seq, buf]);
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.appendFileSync(path.join(MEDIA_DIR, id), buf);
  },
  async read(id, start, end) { // end bao gồm
    if (pool) {
      const s = Math.floor(start / CHUNK), e = Math.floor(end / CHUNK);
      const r = await pool.query('SELECT seq, data FROM agent_media_chunks WHERE id = $1 AND seq BETWEEN $2 AND $3 ORDER BY seq', [id, s, e]);
      const buf = Buffer.concat(r.rows.map(x => x.data));
      return buf.subarray(start - s * CHUNK, end - s * CHUNK + 1);
    }
    const fd = fs.openSync(path.join(MEDIA_DIR, id), 'r');
    try {
      const buf = Buffer.alloc(end - start + 1);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf;
    } finally { fs.closeSync(fd); }
  },
  async remove(id) {
    if (pool) return pool.query('DELETE FROM agent_media_chunks WHERE id = $1', [id]);
    fs.rmSync(path.join(MEDIA_DIR, id), { force: true });
  },
};

const MIME = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', srt: 'text/plain; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const mimeOf = name => MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
const safeName = n => String(n || 'tep').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'tep';

async function storeUpload(req, owner, name) {
  const id = newId('md');
  let seq = 0, size = 0, buf = Buffer.alloc(0);
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MEDIA_MAX_BYTES) throw httpError(413, `Tệp quá lớn (tối đa ${Math.round(MEDIA_MAX_BYTES / 1048576)} MB)`);
      buf = Buffer.concat([buf, c]);
      while (buf.length >= CHUNK) {
        await media.writeChunk(id, seq++, buf.subarray(0, CHUNK));
        buf = buf.subarray(CHUNK);
      }
    }
    if (buf.length || seq === 0) await media.writeChunk(id, seq++, buf);
  } catch (e) {
    await media.remove(id).catch(() => {});
    throw e;
  }
  const m = { id, key: crypto.randomBytes(18).toString('base64url'), owner, name: safeName(name), mime: mimeOf(name), size, createdAt: now() };
  state.media.push(m);
  await enforceMediaCap();
  save();
  return m;
}

async function enforceMediaCap() {
  let total = state.media.reduce((s, m) => s + m.size, 0);
  while (total > MEDIA_TOTAL_BYTES && state.media.length > 1) {
    const old = state.media.shift();
    total -= old.size;
    await media.remove(old.id).catch(() => {});
  }
}

const mediaById = id => state.media.find(m => m.id === id);
function attachInfo(ids) {
  return (Array.isArray(ids) ? ids : []).slice(0, 20).map(id => {
    const m = mediaById(id);
    return m ? { id: m.id, name: m.name, mime: m.mime, size: m.size, url: `/media/${m.id}/${m.key}/${encodeURIComponent(m.name)}` } : null;
  }).filter(Boolean);
}
// Đánh dấu tệp đã bị xoá để tiết kiệm chỗ
function liveAttachments(list) {
  return (list || []).map(a => (mediaById(a.id) ? a : { ...a, url: null, expired: true }));
}

async function serveMedia(req, res, id, key) {
  const m = mediaById(id);
  if (!m || !safeEq(m.key, key)) { res.writeHead(404); return res.end('Không tìm thấy tệp'); }
  const headers = {
    'Content-Type': m.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(m.name)}`,
  };
  if (m.size === 0) { res.writeHead(200, { ...headers, 'Content-Length': 0 }); return res.end(); }
  let start = 0, end = m.size - 1, status = 200;
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (range) {
    if (range[1] === '') { start = Math.max(0, m.size - Number(range[2])); }
    else { start = Number(range[1]); if (range[2] !== '') end = Math.min(end, Number(range[2])); }
    if (start > end || start >= m.size) { res.writeHead(416, { 'Content-Range': `bytes */${m.size}` }); return res.end(); }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${m.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  for (let pos = start; pos <= end; pos += 8 * CHUNK) {
    const part = await media.read(m.id, pos, Math.min(end, pos + 8 * CHUNK - 1));
    if (!res.write(part)) await new Promise(r => res.once('drain', r));
  }
  res.end();
}

// ---------- Tiện ích ----------
const now = () => new Date().toISOString();
const newId = p => p + '_' + crypto.randomBytes(5).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const KINDS = ['muse', 'base44', 'agent'];
const KIND_LABEL = { muse: 'Muse (trưởng nhóm)', base44: 'Base44', agent: 'Agent máy riêng' };
const timeVN = iso => new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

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
    agents: defs.map(([name, kind, skills]) => newAgent({ name, kind, skills })),
    jobs: [], tasks: [], messages: [], media: [],
  };
}

function newAgent({ name, kind, skills, role }) {
  return {
    id: newId('ag'), name: String(name).trim(), kind: KINDS.includes(kind) ? kind : 'agent',
    skills: cleanSkills(skills), role: String(role || '').slice(0, 2000), wakeEmail: '',
    token: newToken(), active: true, lastSeen: null, clientVersion: null, createdAt: now(),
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
    id: newId('tk'), jobId: job ? job.id : null, kind,
    title: fields.title || '', description: fields.description || '', skills: fields.skills || [],
    messageIds: fields.messageIds || undefined,
    assignedTo: assignee ? assignee.id : null, assignedAt: now(),
    status: 'queued', attempts: 0, result: null, error: null, attachments: [],
    createdAt: now(), startedAt: null, finishedAt: null,
  };
  state.tasks.push(t);
  return t;
}

// ---------- Thông báo điện thoại (Web Push) ----------
let webpush = null;
try { webpush = require('web-push'); } catch { console.warn('Chưa cài web-push: không gửi được thông báo.'); }
function pushReady() {
  if (!webpush) return false;
  if (!state.vapid) { state.vapid = webpush.generateVAPIDKeys(); save(); }
  webpush.setVapidDetails('mailto:cong-ty-agent@example.com', state.vapid.publicKey, state.vapid.privateKey);
  return true;
}
function totalUnread() { return state.messages.filter(m => !m.read).length; }
async function notifyPhone(title, body, url, tag) {
  if (!state.pushSubs.length || !pushReady()) return;
  const payload = JSON.stringify({ title, body: String(body || '').slice(0, 180), url, tag, badge: totalUnread() });
  for (const sub of [...state.pushSubs]) {
    try { await webpush.sendNotification(sub, payload, { TTL: 86400, urgency: 'high' }); }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { state.pushSubs = state.pushSubs.filter(x => x.endpoint !== sub.endpoint); save(); }
      else console.error('Gửi thông báo lỗi:', e.statusCode || e.message);
    }
  }
}

// ---------- Đánh thức agent qua email (cho Muse của Meta) ----------
async function wakeAgent(agent, task) {
  const hook = state.settings.mailWebhook;
  if (!agent.wakeEmail || !hook) return;
  const msgs = state.messages.filter(m => (task.messageIds || []).includes(m.id));
  const body = `Thầy vừa nhắn cho ${agent.name} trong Công ty Agent:\n\n${msgs.map(m => '- ' + m.text).join('\n')}\n\n` +
    `Hãy làm theo quy tắc đã được dặn: lấy việc bằng GET ${state.settings.publicUrl || ''}/api/agent/next (header Authorization: Bearer <mã của bạn>), làm xong thì gửi kết quả về Công ty Agent. Không cần trả lời email này.`;
  try {
    const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, redirect: 'follow',
      body: JSON.stringify({ secret: state.settings.mailSecret, to: agent.wakeEmail, subject: `[Công ty Agent] Việc mới cho ${agent.name}`, body }) });
    const txt = await r.text();
    task.wokeAt = now(); task.wakeResult = r.ok && /ok/i.test(txt) ? 'ok' : `lỗi ${r.status}`;
  } catch (e) { task.wakeResult = 'lỗi: ' + e.message; }
  save();
}

// ---------- Tin nhắn ----------
function addMessage(agentId, from, text, attachments, extra = {}) {
  const m = {
    id: newId('ms'), agentId, from, text: String(text || '').slice(0, 20000),
    attachments: attachments || [], createdAt: now(), read: from === 'thay', ...extra,
  };
  state.messages.push(m);
  const mine = state.messages.filter(x => x.agentId === agentId);
  if (mine.length > KEEP_MESSAGES) {
    const drop = new Set(mine.slice(0, mine.length - KEEP_MESSAGES).map(x => x.id));
    state.messages = state.messages.filter(x => !drop.has(x.id));
  }
  if (from !== 'thay') {
    const a = agentById(agentId);
    const files = m.attachments.length ? `📎 ${m.attachments.length} tệp · ` : '';
    notifyPhone(a ? a.name : 'Công ty Agent', files + (m.text || 'Đã gửi tệp'), `/?chat=${agentId}`, agentId).catch(() => {});
  }
  return m;
}

function sendToAgent(agent, text, attachmentIds) {
  const msg = addMessage(agent.id, 'thay', text, attachInfo(attachmentIds), { status: 'waiting' });
  // Gộp các tin nhắn gửi lúc agent chưa kịp làm vào một lượt
  const pending = state.tasks.find(t => t.kind === 'chat' && t.assignedTo === agent.id && t.status === 'queued');
  if (pending) pending.messageIds.push(msg.id);
  else wakeAgent(agent, createTask(null, 'chat', { title: 'Tin nhắn của Thầy', messageIds: [msg.id] }, agent)).catch(() => {});
  return msg;
}

function setMsgStatus(ids, status) {
  for (const m of state.messages) if (ids.includes(m.id)) m.status = status;
}

// ---------- Prompt gửi cho agent ----------
const FILE_NOTE = 'Nếu bạn tạo ra video, hình ảnh, âm thanh hay tệp nào muốn Thầy xem, hãy LƯU (hoặc chép) chúng vào thư mục: %%OUT_DIR%%\nỨng dụng sẽ tự gửi các tệp trong thư mục đó lên để Thầy xem trên điện thoại.';

function teamText() {
  return state.agents.filter(a => a.active !== false).map(a =>
    `- ${a.name} [${KIND_LABEL[a.kind]}] – kỹ năng: ${a.skills.join(', ') || '(chưa ghi)'} – ${isOnline(a) ? 'đang online' : 'offline'}`
  ).join('\n');
}

function identity(agent) {
  return `Bạn là ${agent.name}.` + (agent.role ? `\nNHIỆM VỤ CỦA BẠN: ${agent.role}` : '') +
    (agent.skills.length ? `\nĐiểm mạnh: ${agent.skills.join(', ')}.` : '');
}

function chatPrompt(t, agent) {
  const ids = new Set(t.messageIds || []);
  const thread = state.messages.filter(m => m.agentId === agent.id);
  const firstNew = thread.findIndex(m => ids.has(m.id));
  const history = thread.slice(Math.max(0, firstNew - 12), firstNew < 0 ? thread.length : firstNew);
  const line = m => `[${m.from === 'thay' ? 'Thầy' : m.from === 'agent' ? 'Bạn' : 'Hệ thống'} ${timeVN(m.createdAt)}] ${m.text.slice(0, 1500)}` +
    (m.attachments.length ? `\n  (kèm: ${m.attachments.map(a => a.name).join(', ')})` : '');
  const newMsgs = thread.filter(m => ids.has(m.id));
  const files = newMsgs.flatMap(m => m.attachments);
  return `${identity(agent)}
Bạn đang nhắn tin với Thầy (chủ của bạn) qua ứng dụng Công ty Agent. Thầy đọc trên điện thoại.
${history.length ? `\nLỊCH SỬ TRÒ CHUYỆN GẦN ĐÂY:\n${history.map(line).join('\n')}\n` : ''}
TIN NHẮN MỚI CỦA THẦY:
${newMsgs.map(line).join('\n')}
${files.length ? `\nTệp Thầy gửi kèm đã được tải về thư mục: %%IN_DIR%%\n` : ''}
Hãy làm theo yêu cầu của Thầy, dùng mọi công cụ bạn có trên máy như bình thường. Xong việc thì trả lời Thầy bằng tiếng Việt, ngắn gọn, dễ đọc trên điện thoại: đã làm gì, kết quả ra sao, có gì cần Thầy quyết định.
${FILE_NOTE}`;
}

function buildPrompt(t, agent, job) {
  if (t.kind === 'chat') return chatPrompt(t, agent);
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
    return `${identity(agent)}
Bạn là một thành viên trong công ty AI agent, được Muse giao một phần việc thuộc dự án "${job.title}".

YÊU CẦU CHUNG CỦA DỰ ÁN (để nắm bối cảnh):
${job.description}

PHẦN VIỆC CỦA BẠN: ${t.title}
${t.description}

Hãy làm phần việc này thật tốt và trả về kết quả đầy đủ, rõ ràng (không cần giải thích quy trình). Muse sẽ ghép kết quả của bạn với các thành viên khác.
${FILE_NOTE}`;
  }
  // synthesize
  const works = state.tasks.filter(x => x.jobId === job.id && x.kind === 'work');
  const parts = works.map((w, i) => {
    const a = agentById(w.assignedTo);
    return `### Phần ${i + 1}: ${w.title} (${a ? a.name : '?'})${w.status === 'failed' ? ' – THẤT BẠI: ' + (w.error || '') : ''}\n${w.result || ''}` +
      (w.attachments && w.attachments.length ? `\n(Tệp đính kèm: ${w.attachments.map(x => x.name).join(', ')})` : '');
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
  const job = t.jobId ? jobById(t.jobId) : null;
  const inputs = t.kind === 'chat'
    ? state.messages.filter(m => (t.messageIds || []).includes(m.id)).flatMap(m => liveAttachments(m.attachments)).filter(a => a.url)
    : [];
  return {
    task: { id: t.id, kind: t.kind, title: t.title, description: t.description, skills: t.skills, attempts: t.attempts },
    job: job ? { id: job.id, title: job.title, description: job.description } : null,
    you: { name: agent.name, kind: agent.kind, skills: agent.skills, role: agent.role },
    team: state.agents.filter(a => a.active !== false).map(a => ({ name: a.name, kind: a.kind, skills: a.skills, online: isOnline(a) })),
    inputs,
    prompt: buildPrompt(t, agent, job),
    howToReply: t.kind === 'plan'
      ? 'POST /api/agent/tasks/' + t.id + '/result với {"result":"tóm tắt kế hoạch","subtasks":[{"title","description","skills":[],"assignTo":"tên agent"}]}'
      : 'Tải tệp lên bằng POST /api/agent/media?name=ten.mp4 (thân là nội dung tệp), rồi POST /api/agent/tasks/' + t.id + '/result với {"result":"...","attachments":["md_..."]}',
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

function finishJob(job, agent, result) {
  job.finalResult = result;
  job.status = 'done';
  job.finishedAt = now();
  const files = state.tasks.filter(t => t.jobId === job.id).flatMap(t => t.attachments || []);
  addMessage(job.museId || agent.id, 'agent', `✅ Đã xong việc "${job.title}".\n\n${result}`, files.slice(0, 20), { jobId: job.id });
}

function completeTask(t, agent, body) {
  let result = body.result;
  if (result != null && typeof result !== 'string') result = JSON.stringify(result, null, 2);
  t.result = result || '';
  t.attachments = attachInfo(body.attachments);
  t.status = 'done';
  t.finishedAt = now();

  if (t.kind === 'chat') {
    addMessage(agent.id, 'agent', t.result || (t.attachments.length ? '' : '(Không có nội dung)'), t.attachments, { taskId: t.id });
    setMsgStatus(t.messageIds || [], 'answered');
    return;
  }
  const job = jobById(t.jobId);
  if (t.kind === 'plan') {
    const subs = Array.isArray(body.subtasks) ? body.subtasks.slice(0, MAX_SUBTASKS) : [];
    job.planSummary = body.summary || (subs.length ? t.result : null);
    if (!subs.length) {
      log(job, `${agent.name} tự làm xong, không cần chia việc.`);
      finishJob(job, agent, t.result);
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
  log(job, `${agent.name} đã tổng hợp xong. Hoàn thành!`);
  finishJob(job, agent, t.result);
}

function failTask(t, reason) {
  t.error = String(reason || 'Không rõ lỗi').slice(0, 2000);
  const prev = agentById(t.assignedTo);
  if (t.kind === 'chat') { // tin nhắn thuộc riêng agent đó, không chuyển cho người khác
    if (t.attempts < MAX_ATTEMPTS) { t.status = 'queued'; t.startedAt = null; t.assignedAt = now(); return; }
    t.status = 'failed'; t.finishedAt = now();
    setMsgStatus(t.messageIds || [], 'failed');
    if (prev) addMessage(prev.id, 'system', `⚠️ ${prev.name} chưa làm được yêu cầu này: ${t.error.slice(0, 300)}`, []);
    return;
  }
  const job = jobById(t.jobId);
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
    } else if (t.status === 'queued' && t.kind !== 'chat') {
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
  // Dọn việc chat đã xong lâu ngày
  const before = state.tasks.length;
  const cutoff = t0 - 14 * 86400000;
  state.tasks = state.tasks.filter(t => !(t.kind === 'chat' && t.finishedAt && Date.parse(t.finishedAt) < cutoff));
  if (changed || before !== state.tasks.length) save();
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
  if (req.headers['x-client-version']) a.clientVersion = String(req.headers['x-client-version']).slice(0, 20);
  return a;
}

function agentSummary(a) {
  const mine = state.messages.filter(m => m.agentId === a.id);
  const last = mine[mine.length - 1];
  const running = state.tasks.find(t => t.assignedTo === a.id && t.kind === 'chat' && t.status === 'running');
  return {
    ...a, online: isOnline(a), load: loadOf(a.id),
    unread: mine.filter(m => !m.read).length,
    waiting: mine.filter(m => m.from === 'thay' && m.status === 'waiting').length,
    working: !!running,
    wakeSent: (() => { const t = state.tasks.find(x => x.assignedTo === a.id && x.kind === 'chat' && x.status === 'queued'); return t ? (t.wakeResult || null) : null; })(),
    lastMessage: last ? { from: last.from, text: last.text.slice(0, 120), files: last.attachments.length, createdAt: last.createdAt } : null,
  };
}

function publicState() {
  const used = state.media.reduce((s, m) => s + m.size, 0);
  return {
    agents: state.agents.map(agentSummary),
    jobs: [...state.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    tasks: state.tasks.filter(t => t.kind !== 'chat'),
    storage: { usedMB: Math.round(used / 104857.6) / 10, maxMB: Math.round(MEDIA_TOTAL_BYTES / 1048576) },
    clientVersion: CLIENT_VERSION,
    settings: { mailWebhook: state.settings.mailWebhook || '', mailSecret: state.settings.mailSecret, publicUrl: state.settings.publicUrl || '' },
    push: { devices: state.pushSubs.length },
    serverTime: now(),
  };
}

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/agent-client.js': ['agent-client.js', 'application/javascript; charset=utf-8'],
  '/manifest.json': ['public/manifest.json', 'application/manifest+json'],
  '/icon.svg': ['public/icon.svg', 'image/svg+xml'],
  '/icon-180.png': ['public/icon-180.png', 'image/png'],
  '/icon-512.png': ['public/icon-512.png', 'image/png'],
  '/sw.js': ['public/sw.js', 'application/javascript; charset=utf-8'],
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;

  if (m === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Token, X-Client-Version',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    });
    return res.end();
  }
  if ((m === 'GET' || m === 'HEAD') && STATIC[p]) {
    const [file, type] = STATIC[p];
    let fp = path.join(__dirname, file);
    if (!fs.existsSync(fp)) fp = path.join(__dirname, path.basename(file));
    if (!fs.existsSync(fp)) throw httpError(404, 'Không tìm thấy');
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(m === 'HEAD' ? undefined : fs.readFileSync(fp));
  }
  if (p === '/health') return send(res, 200, { ok: true, time: now() });

  let mm;
  if ((m === 'GET' || m === 'HEAD') && (mm = p.match(/^\/media\/([\w-]+)\/([\w-]+)(\/.*)?$/))) return serveMedia(req, res, mm[1], mm[2]);

  // ----- API cho agent -----
  if (m === 'GET' && p === '/api/agent/me') {
    const a = requireAgent(req); save();
    return send(res, 200, { name: a.name, kind: a.kind, skills: a.skills, role: a.role, clientVersion: CLIENT_VERSION });
  }
  if (m === 'GET' && p === '/api/agent/next') {
    const a = requireAgent(req);
    maintenance();
    const t = state.tasks
      .filter(x => x.assignedTo === a.id && x.status === 'queued')
      .sort((x, y) => (x.kind === 'chat' ? 0 : 1) - (y.kind === 'chat' ? 0 : 1) || x.createdAt.localeCompare(y.createdAt))[0];
    // Agent hỏi việc mới nghĩa là nó đang rảnh: việc nào còn ghi "đang làm" của nó là việc bị bỏ dở
    // (máy tắt ngang, Muse quên trả lời...) → giao lại chính việc đó thay vì để treo.
    const stale = t ? null : state.tasks
      .filter(x => x.assignedTo === a.id && x.status === 'running')
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt))[0];
    if (stale && stale.attempts >= 3) {
      failTask(stale, 'Làm 3 lần không xong');
      save();
      return send(res, 200, { task: null, clientVersion: CLIENT_VERSION });
    }
    if (stale) {
      stale.startedAt = now(); stale.attempts++;
      save();
      return send(res, 200, { ...taskPayload(stale, a), clientVersion: CLIENT_VERSION });
    }
    if (!t) { save(); return send(res, 200, { task: null, clientVersion: CLIENT_VERSION }); }
    t.status = 'running'; t.startedAt = now(); t.attempts++;
    if (t.kind === 'chat') setMsgStatus(t.messageIds || [], 'working');
    else log(jobById(t.jobId), `${a.name} bắt đầu "${t.title}".`);
    save();
    return send(res, 200, { ...taskPayload(t, a), clientVersion: CLIENT_VERSION });
  }
  if (m === 'POST' && p === '/api/agent/media') {
    const a = requireAgent(req);
    const md = await storeUpload(req, a.id, url.searchParams.get('name') || 'tep');
    return send(res, 200, { id: md.id, name: md.name, size: md.size });
  }
  if (m === 'POST' && p === '/api/agent/messages') {
    const a = requireAgent(req);
    const b = await readBody(req);
    const files = attachInfo(b.attachments);
    if (!String(b.text || '').trim() && !files.length) throw httpError(400, 'Tin nhắn trống');
    const msg = addMessage(a.id, 'agent', b.text, files);
    save();
    return send(res, 200, { id: msg.id });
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

  const origin = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
  if (state.settings.publicUrl !== origin && !/localhost|127\.0\.0\.1/.test(origin)) { state.settings.publicUrl = origin; save(); }

  if (m === 'GET' && p === '/api/state') { maintenance(); return send(res, 200, publicState()); }

  if (m === 'GET' && p === '/api/push/key') {
    if (!pushReady()) throw httpError(500, 'Máy chủ chưa hỗ trợ thông báo');
    return send(res, 200, { publicKey: state.vapid.publicKey });
  }
  if (m === 'POST' && p === '/api/push/subscribe') {
    const b = await readBody(req);
    const sub = b.subscription;
    if (!sub || !sub.endpoint || !sub.keys) throw httpError(400, 'Thiếu thông tin đăng ký');
    state.pushSubs = state.pushSubs.filter(x => x.endpoint !== sub.endpoint);
    state.pushSubs.push({ endpoint: sub.endpoint, keys: sub.keys, createdAt: now() });
    save();
    notifyPhone('Công ty Agent', 'Đã bật thông báo! Khi các con AI làm xong, điện thoại sẽ báo ở đây.', '/', 'test').catch(() => {});
    return send(res, 200, { ok: true, devices: state.pushSubs.length });
  }
  if (m === 'POST' && p === '/api/push/test') {
    await notifyPhone('Công ty Agent', 'Thông báo thử: điện thoại đã nhận được 👍', '/', 'test');
    return send(res, 200, { ok: true, devices: state.pushSubs.length });
  }
  if (m === 'POST' && p === '/api/settings') {
    const b = await readBody(req);
    if (b.mailWebhook != null) state.settings.mailWebhook = String(b.mailWebhook).trim().slice(0, 500);
    save();
    return send(res, 200, { ok: true });
  }

  if ((mm = p.match(/^\/api\/agents\/([\w-]+)\/messages$/))) {
    const a = agentById(mm[1]);
    if (!a) throw httpError(404, 'Không thấy agent');
    if (m === 'GET') {
      const list = state.messages.filter(x => x.agentId === a.id).slice(-Number(url.searchParams.get('limit') || 150))
        .map(x => ({ ...x, attachments: liveAttachments(x.attachments) }));
      return send(res, 200, { messages: list, agent: agentSummary(a) });
    }
    if (m === 'POST') {
      const b = await readBody(req);
      if (!String(b.text || '').trim() && !(b.attachments || []).length) throw httpError(400, 'Thầy chưa nhập tin nhắn');
      const msg = sendToAgent(a, b.text, b.attachments);
      save();
      return send(res, 200, msg);
    }
  }
  if (m === 'POST' && (mm = p.match(/^\/api\/agents\/([\w-]+)\/read$/))) {
    for (const x of state.messages) if (x.agentId === mm[1]) x.read = true;
    save();
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/media') {
    const md = await storeUpload(req, 'thay', url.searchParams.get('name') || 'tep');
    return send(res, 200, { id: md.id, name: md.name, size: md.size });
  }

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
    const a = newAgent(b);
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
      if (b.role != null) a.role = String(b.role).slice(0, 2000);
      if (b.wakeEmail != null) a.wakeEmail = String(b.wakeEmail).trim().slice(0, 200);
      if (b.active != null) a.active = !!b.active;
      if (b.newToken) a.token = newToken();
      save();
      return send(res, 200, a);
    }
    if (m === 'DELETE') {
      state.agents = state.agents.filter(x => x.id !== a.id);
      state.tasks = state.tasks.filter(t => !(t.kind === 'chat' && t.assignedTo === a.id));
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
  for (const k of ['agents', 'jobs', 'tasks', 'messages', 'media', 'pushSubs']) state[k] = state[k] || [];
  state.settings = state.settings || {};
  if (!state.settings.mailSecret) state.settings.mailSecret = crypto.randomBytes(12).toString('hex');
  for (const a of state.agents) { if (a.role == null) a.role = ''; if (a.wakeEmail == null) a.wakeEmail = ''; }
  // Xoá phần tệp mồ côi (tệp không còn trong danh sách)
  const keep = state.media.map(m => m.id);
  try {
    if (pool) await pool.query('DELETE FROM agent_media_chunks WHERE NOT (id = ANY($1::text[]))', [keep]);
    else if (fs.existsSync(MEDIA_DIR)) for (const f of fs.readdirSync(MEDIA_DIR)) if (!keep.includes(f)) fs.rmSync(path.join(MEDIA_DIR, f), { force: true });
  } catch (e) { console.error('Dọn tệp lỗi:', e.message); }
  save();
  setInterval(maintenance, 30000);
  // Render tắt/khởi động lại máy chủ: lưu nốt trước khi thoát
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; const snap = JSON.stringify(state); saveChain = saveChain.then(() => persist(snap)); }
      await saveChain.catch(() => {});
      process.exit(0);
    });
  }
  http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (!e.code) console.error(e);
      if (res.headersSent) return res.destroy();
      send(res, e.code || 500, { error: e.code ? e.message : 'Lỗi máy chủ' });
    });
  }).listen(PORT, () => console.log(`Công ty Agent đang chạy ở cổng ${PORT} (${pool ? 'Postgres' : 'file ' + DATA_FILE})`));
}

main().catch(e => { console.error('Không khởi động được:', e); process.exit(1); });
