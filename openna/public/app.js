// Openna web client: plain ES module, no build step.
const $ = (sel) => document.querySelector(sel);

const state = {
  agents: [],
  providers: [],
  selectedId: localStorage.getItem("openna.selected") || null,
  messages: [],
  queue: { queue: [], retryable: [] },
  unread: new Set(),
  editingId: null,
};

const STATUS_TEXT = { running: "กำลังทำงาน", waiting: "รอคิว", paused: "หยุดชั่วคราว", idle: "ว่าง" };
const QUEUE_STATUS = { queued: "รอคิว", running: "กำลังทำ", failed: "ล้มเหลว", interrupted: "ถูกขัดจังหวะ", cancelled: "ยกเลิก" };
const SOURCE_TEXT = { user: "จากคุณ", agent: "จาก agent", reply: "คำตอบจาก agent" };
const PERMISSION_TEXT = {
  bypassPermissions: "เต็มสิทธิ์: อ่าน/เขียนไฟล์ รันคำสั่ง ใช้เน็ตได้ทันทีโดยไม่ถาม",
  acceptEdits: "แก้ไฟล์ได้ แต่คำสั่งอื่นที่ต้องขออนุญาตจะถูกปฏิเสธ",
  default: "ทำได้เฉพาะสิ่งที่ไม่ต้องขออนุญาต (ส่วนใหญ่อ่านอย่างเดียว)",
  plan: "วางแผนอย่างเดียว ไม่แก้ไขอะไร",
  "workspace-write": "เขียนได้เฉพาะในโฟลเดอร์งาน (sandbox ของ Codex)",
  "read-only": "อ่านอย่างเดียว (sandbox ของ Codex)",
};
const EMOJIS = ["🤖", "🧠", "🔎", "✍️", "🧑‍💻", "🎨", "📊", "🧪", "📚", "🛠️", "🚀", "🦊", "🐙", "🌱", "⚡"];
const TEMPLATES = [
  ["นักวิจัย", "🔎", "นักวิจัย: ค้นหาข้อมูลจากเว็บ ตรวจสอบหลายแหล่ง และสรุปเป็นภาษาไทยสั้นๆ พร้อมลิงก์อ้างอิง"],
  ["นักเขียน", "✍️", "นักเขียน: เขียนและเกลาบทความ โพสต์ และอีเมล ให้อ่านง่าย น้ำเสียงเป็นกันเอง"],
  ["โปรแกรมเมอร์", "🧑‍💻", "โปรแกรมเมอร์: เขียน แก้ และทดสอบโค้ดในโฟลเดอร์งาน อธิบายสิ่งที่เปลี่ยนสั้นๆ ทุกครั้ง"],
  ["หัวหน้าทีม", "🧠", "หัวหน้าทีม: รับงานจากผู้ใช้ แบ่งงานย่อย ส่งให้ agent ที่เหมาะสมด้วย send_message แล้วรวมผลลัพธ์ตอบผู้ใช้"],
];

// ---------------------------------------------------------------- API

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.reload();
    throw new Error("unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(message) {
  alert(message);
}

// ---------------------------------------------------------------- loading

async function loadState() {
  const data = await api("/api/state");
  state.agents = data.agents;
  state.providers = data.providers;
  if (state.selectedId && !state.agents.some((a) => a.id === state.selectedId)) state.selectedId = null;
  if (!state.selectedId && state.agents.length) state.selectedId = state.agents[0].id;
  renderSidebar();
  renderHeader();
}

async function selectAgent(id) {
  state.selectedId = id;
  localStorage.setItem("openna.selected", id);
  state.unread.delete(id);
  $("#app").classList.remove("nav-open");
  renderSidebar();
  renderHeader();
  await Promise.all([loadMessages(), loadQueue()]);
  $("#input").focus({ preventScroll: true });
}

async function loadMessages() {
  const id = state.selectedId;
  if (!id) return;
  const messages = await api(`/api/agents/${encodeURIComponent(id)}/messages`);
  if (id !== state.selectedId) return;
  state.messages = messages;
  renderMessages(true);
}

async function loadQueue() {
  const id = state.selectedId;
  if (!id) return;
  const queue = await api(`/api/agents/${encodeURIComponent(id)}/queue`);
  if (id !== state.selectedId) return;
  state.queue = queue;
  renderQueue();
}

// ---------------------------------------------------------------- rendering

const agentById = (id) => state.agents.find((a) => a.id === id);
const current = () => agentById(state.selectedId);

function avatarEl(agent, small = false, withDot = false) {
  const el = document.createElement("div");
  el.className = `avatar${small ? " sm" : ""}`;
  el.style.background = agent ? hexToTint(agent.color) : "#333";
  el.textContent = agent?.avatar ?? "👤";
  if (withDot && agent) {
    const dot = document.createElement("span");
    dot.className = `dot ${agent.status}`;
    el.append(dot);
  }
  return el;
}

function hexToTint(hex) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.28)`;
}

function renderSidebar() {
  const list = $("#agentList");
  list.replaceChildren();
  for (const agent of state.agents) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `agent-item${agent.id === state.selectedId ? " active" : ""}`;
    btn.onclick = () => selectAgent(agent.id);
    const meta = document.createElement("div");
    meta.className = "meta";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = agent.name;
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = `${STATUS_TEXT[agent.status]}${agent.queued ? ` · คิว ${agent.queued}` : ""} · ${providerLabel(agent.provider)}`;
    meta.append(name, sub);
    btn.append(avatarEl(agent, false, true), meta);
    if (state.unread.has(agent.id)) {
      const u = document.createElement("span");
      u.className = "unread";
      u.title = "มีข้อความใหม่";
      btn.append(u);
    }
    list.append(btn);
  }
  const has = state.agents.length > 0;
  $("#emptyState").classList.toggle("hidden", has && !!state.selectedId);
  $("#chat").classList.toggle("hidden", !(has && state.selectedId));
}

function providerLabel(id) {
  return state.providers.find((p) => p.id === id)?.label ?? id;
}

function renderHeader() {
  const agent = current();
  if (!agent) return;
  const title = $("#chatTitle");
  const text = document.createElement("div");
  text.style.minWidth = "0";
  const t = document.createElement("div");
  t.className = "t";
  t.textContent = agent.name;
  const s = document.createElement("div");
  s.className = "s";
  s.textContent = `${STATUS_TEXT[agent.status]} · ${providerLabel(agent.provider)}${agent.model ? ` (${agent.model})` : ""} · ${agent.workspace}`;
  s.title = agent.workspace;
  text.append(t, s);
  title.replaceChildren(avatarEl(agent, false, true), text);
  $("#pauseBtn").textContent = agent.paused ? "ทำคิวต่อ" : "หยุดคิว";
  $("#queueToggleBtn").textContent = agent.queued ? `คิว (${agent.queued})` : "คิว";
  renderTyping();
}

function renderMessages(scrollToEnd = false) {
  const box = $("#messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.replaceChildren(...state.messages.map(messageEl));
  renderTyping();
  if (scrollToEnd || nearBottom) box.scrollTop = box.scrollHeight;
}

function appendMessage(message) {
  if (state.messages.some((m) => m.id === message.id)) return;
  state.messages.push(message);
  const box = $("#messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.querySelector(".typing")?.remove();
  box.append(messageEl(message));
  renderTyping();
  if (nearBottom || message.role === "user") box.scrollTop = box.scrollHeight;
}

function renderTyping() {
  const box = $("#messages");
  box.querySelector(".typing")?.remove();
  const agent = current();
  if (agent?.status !== "running") return;
  const el = document.createElement("div");
  el.className = "typing";
  el.innerHTML = `${escapeHtml(agent.name)} กำลังทำงาน<span>…</span>`;
  box.append(el);
}

function messageEl(m) {
  if (m.role === "activity") {
    const el = document.createElement("div");
    el.className = "activity";
    el.textContent = m.text;
    el.title = m.text;
    return el;
  }
  const row = document.createElement("div");
  row.className = `msg ${m.role}`;
  if (m.role === "system") {
    row.textContent = m.text;
    return row;
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (m.role === "user") {
    bubble.textContent = m.text;
    row.append(bubble);
    return row;
  }
  if (m.role === "error") {
    bubble.textContent = `⚠ ${m.text}`;
    row.append(avatarEl(current(), true), bubble);
    return row;
  }
  if (m.role === "peer") {
    const from = agentById(m.fromAgentId);
    const label = document.createElement("div");
    label.className = "from";
    label.textContent = `${from ? `${from.avatar} ${from.name}` : "agent ที่ถูกลบ"} ส่งมา`;
    const body = document.createElement("div");
    body.innerHTML = renderMarkdown(m.text);
    bubble.append(label, body);
    row.append(avatarEl(from, true), bubble);
    return row;
  }
  bubble.innerHTML = renderMarkdown(m.text);
  row.append(avatarEl(current(), true), bubble);
  return row;
}

function renderQueue() {
  const list = $("#queueList");
  list.replaceChildren();
  const { queue, retryable } = state.queue;
  if (!queue.length) {
    const e = document.createElement("div");
    e.className = "q-empty";
    e.textContent = "ไม่มีงานในคิว";
    list.append(e);
  }
  for (const item of queue) list.append(queueItemEl(item));
  if (retryable.length) {
    const l = document.createElement("div");
    l.className = "q-label";
    l.textContent = "ไม่สำเร็จล่าสุด";
    list.append(l);
    for (const item of retryable) list.append(queueItemEl(item));
  }
}

function queueItemEl(item) {
  const el = document.createElement("div");
  el.className = "q-item";
  const top = document.createElement("div");
  top.className = "q-top";
  const badge = document.createElement("span");
  badge.className = `badge ${item.status}`;
  badge.textContent = QUEUE_STATUS[item.status] ?? item.status;
  const src = document.createElement("span");
  src.className = "badge";
  const from = agentById(item.fromAgentId);
  src.textContent = item.source === "user" ? SOURCE_TEXT.user : `${SOURCE_TEXT[item.source]} ${from?.name ?? ""}`.trim();
  const left = document.createElement("div");
  left.style.display = "flex";
  left.style.gap = "4px";
  left.append(badge, src);
  const action = document.createElement("button");
  action.type = "button";
  action.className = "link-btn";
  if (item.status === "queued" || item.status === "running") {
    action.textContent = "ยกเลิก";
    action.onclick = () => api(`/api/queue/${item.id}/cancel`, { method: "POST", body: {} }).catch((e) => toast(e.message));
  } else {
    action.textContent = "ลองใหม่";
    action.onclick = () => api(`/api/queue/${item.id}/retry`, { method: "POST", body: {} }).catch((e) => toast(e.message));
  }
  top.append(left, action);
  const text = document.createElement("div");
  text.className = "q-text";
  text.textContent = item.prompt;
  el.append(top, text);
  if (item.error) {
    const err = document.createElement("div");
    err.className = "q-err";
    err.textContent = item.error;
    el.append(err);
  }
  return el;
}

// ---------------------------------------------------------------- markdown (safe subset)

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function inline(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
}

export function renderMarkdown(src) {
  const out = [];
  const parts = String(src).split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      out.push(`<pre><code>${escapeHtml(part.replace(/\n$/, ""))}</code></pre>`);
      return;
    }
    let list = null;
    let para = [];
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
      para = [];
    };
    const flushList = () => {
      if (list) out.push(`<${list.type}>${list.items.map((x) => `<li>${inline(x)}</li>`).join("")}</${list.type}>`);
      list = null;
    };
    for (const line of part.split("\n")) {
      const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        flushPara();
        const type = bullet ? "ul" : "ol";
        if (list?.type !== type) flushList();
        list ??= { type, items: [] };
        list.items.push((bullet ?? numbered)[1]);
      } else if (heading) {
        flushPara();
        flushList();
        out.push(`<h3>${inline(heading[1])}</h3>`);
      } else if (!line.trim()) {
        flushPara();
        flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara();
    flushList();
  });
  return out.join("");
}

// ---------------------------------------------------------------- agent dialog

function openAgentDialog(agent = null) {
  state.editingId = agent?.id ?? null;
  const form = $("#agentForm");
  form.reset();
  $("#agentFormError").textContent = "";
  $("#agentDialogTitle").textContent = agent ? `แก้ไข ${agent.name}` : "สร้าง agent";
  $("#agentSaveBtn").textContent = agent ? "บันทึก" : "สร้าง";

  const providerSelect = $("#providerSelect");
  providerSelect.replaceChildren(...state.providers.map((p) => new Option(p.label, p.id)));
  form.avatar.value = agent?.avatar ?? EMOJIS[state.agents.length % EMOJIS.length];
  form.name.value = agent?.name ?? "";
  form.color.value = agent?.color ?? ["#7c6cff", "#4fd1c5", "#f5b84a", "#ff6b7a", "#4fd18b"][state.agents.length % 5];
  form.provider.value = agent?.provider ?? "claude";
  form.model.value = agent?.model ?? "";
  form.instructions.value = agent?.instructions ?? "";
  form.workspace.value = agent?.workspace ?? "";
  form.workspace.placeholder = agent ? "" : "สร้างให้อัตโนมัติ";
  syncProviderFields(agent?.permissionMode);
  $("#agentDialog").showModal();
  if (!agent) form.name.focus();
}

function syncProviderFields(selectedMode) {
  const form = $("#agentForm");
  const provider = state.providers.find((p) => p.id === form.provider.value);
  if (!provider) return;
  $("#modelList").replaceChildren(...provider.models.filter(Boolean).map((m) => new Option(m)));
  const perm = $("#permissionSelect");
  perm.replaceChildren(...provider.permissionModes.map((m) => new Option(m, m)));
  perm.value = provider.permissionModes.includes(selectedMode) ? selectedMode : provider.permissionModes[0];
  syncPermissionHint();
}

function syncPermissionHint() {
  const mode = $("#permissionSelect").value;
  const hint = $("#permissionHint");
  hint.textContent = PERMISSION_TEXT[mode] ?? "";
  hint.classList.toggle("warn", mode === "bypassPermissions");
}

async function saveAgent(event) {
  const form = $("#agentForm");
  if (event.submitter?.value !== "save") return;
  event.preventDefault();
  const body = {
    name: form.name.value,
    avatar: form.avatar.value,
    color: form.color.value,
    provider: form.provider.value,
    model: form.model.value,
    permissionMode: form.permissionMode.value,
    instructions: form.instructions.value,
    workspace: form.workspace.value,
  };
  const btn = $("#agentSaveBtn");
  btn.disabled = true;
  try {
    const agent = state.editingId
      ? await api(`/api/agents/${encodeURIComponent(state.editingId)}`, { method: "PATCH", body })
      : await api("/api/agents", { method: "POST", body });
    $("#agentDialog").close();
    await loadState();
    await selectAgent(agent.id);
  } catch (err) {
    $("#agentFormError").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- live updates

let refreshTimer = null;
function scheduleStateRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => loadState().catch(() => {}), 120);
}

let queueTimer = null;
function scheduleQueueRefresh() {
  clearTimeout(queueTimer);
  queueTimer = setTimeout(() => loadQueue().catch(() => {}), 120);
}

function connectEvents() {
  const foot = $("#connState");
  const es = new EventSource("/api/events");
  es.onopen = () => {
    foot.textContent = "เชื่อมต่อแล้ว";
    foot.className = "sidebar-foot ok";
    // Catch up on anything missed while disconnected.
    loadState().then(() => Promise.all([loadMessages(), loadQueue()])).catch(() => {});
  };
  es.onerror = () => {
    foot.textContent = "ขาดการเชื่อมต่อ กำลังลองใหม่…";
    foot.className = "sidebar-foot bad";
  };
  es.onmessage = (e) => {
    const event = JSON.parse(e.data);
    if (event.type === "agents") scheduleStateRefresh();
    else if (event.type === "queue") {
      scheduleStateRefresh();
      if (event.agentId === state.selectedId) scheduleQueueRefresh();
    } else if (event.type === "message") {
      if (event.agentId === state.selectedId) appendMessage(event.message);
      else if (event.message.role !== "activity") {
        state.unread.add(event.agentId);
        renderSidebar();
      }
    }
  };
}

// ---------------------------------------------------------------- wiring

function autosize() {
  const ta = $("#input");
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
}

async function send(event) {
  event?.preventDefault();
  const ta = $("#input");
  const text = ta.value.trim();
  if (!text || !state.selectedId) return;
  ta.value = "";
  autosize();
  try {
    await api(`/api/agents/${encodeURIComponent(state.selectedId)}/messages`, { method: "POST", body: { text } });
  } catch (err) {
    ta.value = text;
    autosize();
    toast(err.message);
  }
}

function init() {
  $("#newAgentBtn").onclick = () => openAgentDialog();
  $("#emptyCreateBtn").onclick = () => openAgentDialog();
  $("#agentForm").addEventListener("submit", saveAgent);
  $("#providerSelect").onchange = () => syncProviderFields();
  $("#permissionSelect").onchange = syncPermissionHint;
  $("#emojiRow").append(
    ...EMOJIS.map((e) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = e;
      b.onclick = () => ($("#agentForm").avatar.value = e);
      return b;
    }),
  );
  $("#templates").append(
    ...TEMPLATES.map(([label, emoji, text]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = `+ ${label}`;
      b.onclick = () => {
        const form = $("#agentForm");
        form.instructions.value = text;
        if (!form.name.value) form.name.value = label;
        form.avatar.value = emoji;
      };
      return b;
    }),
  );

  $("#composer").addEventListener("submit", send);
  $("#input").addEventListener("input", autosize);
  $("#input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) send(e);
  });

  $("#menuBtn").onclick = () => $("#app").classList.toggle("nav-open");
  $("#main").addEventListener("click", (e) => {
    if (e.target.closest("#menuBtn")) return;
    $("#app").classList.remove("nav-open");
  });
  $("#queueToggleBtn").onclick = () => $("#queuePanel").classList.toggle("hidden");
  $("#queueCloseBtn").onclick = () => $("#queuePanel").classList.add("hidden");
  $("#pauseBtn").onclick = () => {
    const agent = current();
    if (!agent) return;
    api(`/api/agents/${encodeURIComponent(agent.id)}/${agent.paused ? "resume" : "pause"}`, { method: "POST", body: {} }).catch((e) =>
      toast(e.message),
    );
  };
  $("#moreBtn").onclick = (e) => {
    e.stopPropagation();
    $("#moreMenu").classList.toggle("hidden");
  };
  document.addEventListener("click", () => $("#moreMenu").classList.add("hidden"));
  $("#moreMenu").onclick = async (e) => {
    const action = e.target.closest("button")?.dataset.action;
    const agent = current();
    if (!action || !agent) return;
    $("#moreMenu").classList.add("hidden");
    try {
      if (action === "edit") openAgentDialog(agent);
      if (action === "reset" && confirm(`เริ่มบทสนทนาใหม่กับ ${agent.name}? AI จะไม่จำข้อความก่อนหน้า (ประวัติแชตยังอยู่)`)) {
        await api(`/api/agents/${encodeURIComponent(agent.id)}/reset-session`, { method: "POST", body: {} });
      }
      if (action === "delete" && confirm(`ลบ ${agent.name}? ประวัติแชตและคิวจะหายไป (ไฟล์ในโฟลเดอร์งานยังอยู่)`)) {
        await api(`/api/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
        state.selectedId = null;
        await loadState();
        if (state.selectedId) await selectAgent(state.selectedId);
      }
    } catch (err) {
      toast(err.message);
    }
  };

  loadState()
    .then(() => state.selectedId && selectAgent(state.selectedId))
    .catch((err) => toast(err.message));
  connectEvents();
}

init();
