/**
 * Пилюлькин День — VK Bot сервер на Cloudflare Workers.
 *
 * Эндпоинты:
 *   POST /api/vk/set-token    — { token } — сохранить токен сообщества
 *   POST /api/vk/load-users   — загрузить всех пользователей из VK
 *   POST /api/vk/test         — отправить тестовое сообщение всем
 *   POST /api/pills/save      — { pills, tzOffsetMin } — сохранить расписание
 *   GET  /api/health          — проверка
 *   GET  /api/debug           — отладка
 *
 * Cron: каждые 2 минуты проверяет расписание и шлёт VK-уведомления всем пользователям.
 */

const VK_API_VERSION = "5.199";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

// ===== VK Bot API =====
async function sendVKMessage(token, userId, text) {
  const url = "https://api.vk.com/method/messages.send";
  const params = new URLSearchParams({
    access_token: token,
    user_id: String(userId),
    message: text,
    v: VK_API_VERSION,
    random_id: String(Date.now() + Math.floor(Math.random() * 10000)),
  });
  
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}

// ===== Debug-кэш (в памяти) =====
let debugCache = {
  lastVKResult: null,
  cronError: null,
};

// ===== KV helpers =====
let kvLastWritten = {};
async function kvPutIfChanged(env, key, value) {
  const now = Date.now();
  const last = kvLastWritten[key];
  if (last && (now - last.time) < 300000 && last.value === value) return;
  try {
    await env.PILLS.put(key, value);
    kvLastWritten[key] = { time: now, value };
  } catch (e) {
    console.warn("KV put failed:", key, e.message);
  }
}

// ===== HTTP-обработчик =====
async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/health") {
    return json({ ok: true, time: new Date().toISOString() });
  }

  // Сохранение токена VK сообщества
  if (url.pathname === "/api/vk/set-token" && request.method === "POST") {
    try {
      const body = await request.json();
      const token = body.token;
      if (!token) return json({ error: "missing token" }, 400);

      await kvPutIfChanged(env, "vk:token", token);

      return json({ ok: true, msg: "Токен сохранён!" });
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  }

  // Загрузка всех пользователей из VK
  if (url.pathname === "/api/vk/load-users" && request.method === "POST") {
    try {
      const token = await env.PILLS.get("vk:token");
      if (!token) return json({ error: "Сначала сохрани токен" }, 400);

      // Получаем всех, кто писал в сообщество
      const url = "https://api.vk.com/method/messages.getConversations";
      const params = new URLSearchParams({
        access_token: token,
        count: "200",
        v: VK_API_VERSION,
      });
      
      const resp = await fetch(url + "?" + params.toString());
      const data = await resp.json().catch(() => ({}));
      
      if (data.error) {
        return json({ error: data.error.error_msg || "VK API error" }, 400);
      }

      if (!data.response || !data.response.items) {
        return json({ ok: true, users: [], msg: "Нет диалогов" });
      }

      // Сохраняем user_id всех пользователей
      const userCount = data.response.items.length;
      const userIds = [];
      
      for (const item of data.response.items) {
        const peerId = item.conversation.peer.id;
        // peer.id может быть user_id или group_id (отрицательный для групп)
        // Нас интересуют только положительные числа (пользователи)
        if (peerId > 0) {
          const userId = String(peerId);
          await kvPutIfChanged(env, "vk:user:" + userId, userId);
          userIds.push(userId);
        }
      }

      await kvPutIfChanged(env, "vk:userCount", String(userCount));

      return json({ 
        ok: true, 
        users: userIds,
        count: userCount,
        msg: "Загружено " + userCount + " пользователей"
      });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  // Тестовое сообщение всем пользователям
  if (url.pathname === "/api/vk/test" && request.method === "POST") {
    try {
      const token = await env.PILLS.get("vk:token");
      if (!token) return json({ error: "Бот не подключён" }, 404);

      // Получаем всех пользователей
      const list = await env.PILLS.list({ prefix: "vk:user:" });
      const userIds = [];
      
      for (const item of list.keys) {
        const userId = await env.PILLS.get(item.name);
        if (userId) userIds.push(userId);
      }

      if (userIds.length === 0) {
        return json({ ok: false, error: "Нет пользователей" });
      }

      // Отправляем каждому
      let sentCount = 0;
      for (const userId of userIds) {
        const result = await sendVKMessage(token, userId, "🎉 Пилюлькин подключён! Уведомления работают!");
        if (result.data && result.data.response !== undefined) {
          sentCount++;
        }
      }

      return json({ ok: true, sent: sentCount, total: userIds.length });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  // Сохранение расписания
  if (url.pathname === "/api/pills/save" && request.method === "POST") {
    try {
      const body = await request.json();
      const pills = body.pills || [];
      const tzOffsetMin = body.tzOffsetMin || 0;

      const record = { pills, tzOffsetMin, notifiedToday: {}, updatedAt: Date.now() };
      await kvPutIfChanged(env, "user:pills", JSON.stringify(record));

      return json({ ok: true, saved: pills.length });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  // Debug
  if (url.pathname === "/api/debug" && request.method === "GET") {
    const token = await env.PILLS.get("vk:token");
    const userCount = await env.PILLS.get("vk:userCount");
    
    const list = await env.PILLS.list({ prefix: "vk:user:" });
    const count = list.keys.length;

    return json({
      ok: true,
      vkConnected: !!token,
      userCount: count,
      lastVKResult: debugCache.lastVKResult,
      cronError: debugCache.cronError,
    });
  }

  return json({ error: "not found" }, 404);
}

// ===== Cron: проверка напоминаний =====
async function checkReminders(env) {
  const now = new Date();
  const token = await env.PILLS.get("vk:token");
  if (!token) return;

  const raw = await env.PILLS.get("user:pills");
  if (!raw) return;

  let rec;
  try { rec = JSON.parse(raw); } catch { return; }

  const offset = rec.tzOffsetMin || 0;
  const userNow = new Date(now.getTime() - offset * 60000);
  const todayKey = userNow.getFullYear() + "-" +
    String(userNow.getMonth() + 1).padStart(2, "0") + "-" +
    String(userNow.getDate()).padStart(2, "0");
  const userHHMM = String(userNow.getHours()).padStart(2, "0") + ":" +
    String(userNow.getMinutes()).padStart(2, "0");

  rec.notifiedToday = rec.notifiedToday || {};
  let changed = false;

  for (const pill of (rec.pills || [])) {
    if (!pill.time) continue;
    if (pill.dateStart && todayKey < pill.dateStart) continue;
    if (pill.dateEnd && todayKey > pill.dateEnd) continue;
    if (pill.takenDates && pill.takenDates[todayKey]) continue;
    if (pill.time > userHHMM) continue;
    const nk = pill.id + ":" + todayKey;
    if (rec.notifiedToday[nk]) continue;

    const msg = "💊 " + (pill.name || "Лекарство") +
      (pill.dose ? " — " + pill.dose : "") +
      ". Не забывай, а то они обидятся! 😄";

    // Получаем всех пользователей
    const list = await env.PILLS.list({ prefix: "vk:user:" });
    for (const item of list.keys) {
      const userId = await env.PILLS.get(item.name);
      if (userId) {
        const result = await sendVKMessage(token, userId, msg);
        if (result.data && result.data.response !== undefined) {
          rec.notifiedToday[nk] = Date.now();
          changed = true;
        } else {
          debugCache.lastVKResult = { error: JSON.stringify(result.data).slice(0, 200), time: new Date().toISOString() };
        }
      }
    }
  }

  // Чистим старые флаги (оставляем только сегодня)
  const cleaned = {};
  for (const k in rec.notifiedToday) {
    if (k.endsWith(":" + todayKey)) cleaned[k] = rec.notifiedToday[k];
  }
  rec.notifiedToday = cleaned;

  if (changed) {
    await kvPutIfChanged(env, "user:pills", JSON.stringify(rec));
  }
}

// ===== Точка входа =====
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }
    return handleRequest(request, env);
  },
  async scheduled(event, env) {
    await checkReminders(env);
  },
};
