// 🤹 Жонглёр моделей — SillyTavern extension
// Проверяет, какие модели на прокси отвечают; при ошибке, слишком долгом ответе или подмене модели («пале»)
// переключает профиль подключения и модель и сам повторяет запрос. Приоритетные модели (карбон, аргон) — первыми,
// на всех прокси по очереди, и только потом остальные.

const MJ = 'model_juggler';
const GEN_URL = '/api/backends/chat-completions/generate';

const DEFAULTS = {
    enabled: true,
    routes: [], // [{ profileId, model, think: true }] — порядок = приоритет
    priorityWords: 'carbon, argon',
    modelFilter: 'gemini',
    limitSec: 120, // дольше — снимаем и идём к следующей модели
    minThinkSec: 10, // «Thought for» меньше — подозрение на подмену модели
    palCheck: true,
    cooldownMin: 15, // упавшая модель столько минут не используется
    returnToPriority: true,
    autoCheckOnStart: false,
};

const state = {
    health: {}, // key → { ok, ms, err, at, until, pal }
    gen: null, // текущая генерация в чате: { id, type, routeKey, startedAt, failed, timer, stoppedByUs }
    turnTried: new Set(), // маршруты, уже испробованные на этот ответ
    probing: false,
    switching: false,
    log: [],
};
let genSeq = 0;

const ctx = () => SillyTavern.getContext();
function settings() {
    const es = ctx().extensionSettings;
    if (!es[MJ]) es[MJ] = {};
    const s = es[MJ];
    for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = Array.isArray(v) ? [...v] : v;
    return s;
}
function save() { ctx().saveSettingsDebounced(); }
const keyOf = r => `${r.profileId}::${r.model}`;
function profiles() { return ctx().extensionSettings?.connectionManager?.profiles || []; }
function profileById(id) { return profiles().find(p => p.id === id) || null; }
function profileName(id) { return profileById(id)?.name || '(профиль удалён)'; }
function routeLabel(r) { return `${r.model} · ${profileName(r.profileId)}`; }
function log(msg) {
    const t = new Date().toLocaleTimeString().slice(0, 5);
    state.log.unshift(`${t} ${msg}`);
    state.log = state.log.slice(0, 40);
    console.log('[model-juggler]', msg);
    renderLog();
}
function toast(kind, msg) { try { toastr[kind](msg, '🤹 Жонглёр моделей'); } catch (e) { /* ignore */ } }
async function slash(cmd) {
    const c = ctx();
    const run = c.executeSlashCommandsWithOptions || c.executeSlashCommands;
    if (typeof run !== 'function') throw new Error('эта версия Таверны не умеет запускать команды из расширений');
    return run(cmd);
}
const quote = s => `"${String(s).replace(/"/g, '\\"')}"`;

// ===== текущий маршрут и переключение =====
function currentProfileId() { return ctx().extensionSettings?.connectionManager?.selectedProfile || ''; }
function currentModel() {
    const cc = ctx().chatCompletionSettings || {};
    return cc.custom_model || cc.model || '';
}
function currentRoute() {
    const pid = currentProfileId();
    const m = currentModel();
    return settings().routes.find(r => r.profileId === pid && r.model === m) || null;
}
async function applyRoute(r) {
    if (!r) return false;
    state.switching = true;
    try {
        if (currentProfileId() !== r.profileId) {
            const p = profileById(r.profileId);
            if (!p) throw new Error('профиль не найден');
            await slash(`/profile ${quote(p.name)}`);
            await new Promise(res => setTimeout(res, 400));
        }
        if (r.model && currentModel() !== r.model) {
            try { await slash(`/model ${quote(r.model)}`); } catch (e) { /* ниже — запасной путь */ }
            await new Promise(res => setTimeout(res, 200));
            if (currentModel() !== r.model) { // запасной путь: поле «Enter a Model ID» у Custom
                const cc = ctx().chatCompletionSettings;
                if (cc) cc.custom_model = r.model;
                $('#custom_model_id').val(r.model).trigger('input').trigger('change');
                await new Promise(res => setTimeout(res, 200));
            }
            if (currentModel() !== r.model) throw new Error(`модель не переключилась (сейчас ${currentModel() || '—'})`);
        }
        renderChip();
        return true;
    } catch (e) {
        log(`не смогла переключиться на ${routeLabel(r)}: ${e?.message || e}`);
        return false;
    } finally { state.switching = false; }
}

// ===== здоровье маршрутов =====
function health(r) { return state.health[keyOf(r)] || null; }
function isCooling(r) { const h = health(r); return !!(h?.until && Date.now() < h.until); }
function markBad(r, why, pal = false) {
    if (!r) return;
    const s = settings();
    state.health[keyOf(r)] = { ok: false, err: why, pal, at: Date.now(), until: Date.now() + (Number(s.cooldownMin) || 15) * 60000 };
    renderRoutes();
}
function markGood(r, ms) {
    if (!r) return;
    state.health[keyOf(r)] = { ok: true, ms, at: Date.now(), until: 0 };
    renderRoutes();
}
// Следующий маршрут: по порядку списка, минуя «остывающие» и уже испробованные на этот ответ
function nextRoute(exclude = new Set()) {
    const routes = settings().routes;
    return routes.find(r => !exclude.has(keyOf(r)) && !isCooling(r) && profileById(r.profileId))
        || routes.find(r => !exclude.has(keyOf(r)) && profileById(r.profileId)) // все остывают — берём неиспробованный
        || null;
}
function bestRoute() { return nextRoute(new Set()); }

// ===== проба: крошечный запрос модели =====
async function probeRoute(r, signal) {
    const svc = ctx().ConnectionManagerRequestService;
    if (!svc?.sendRequest) throw new Error('в этой Таверне нет ConnectionManagerRequestService');
    const t0 = Date.now();
    const res = await Promise.race([
        svc.sendRequest(r.profileId, [{ role: 'user', content: 'Reply with exactly: OK' }], 256, { stream: false, signal, extractData: false, includePreset: false, includeInstruct: false }, { model: r.model }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('нет ответа 60 с')), 60000)),
    ]);
    const ms = Date.now() - t0;
    const raw = res && typeof res === 'object' ? res : {};
    if (raw.error) throw new Error(String(raw.error?.message || raw.error));
    const msg = raw.choices?.[0]?.message || {};
    const text = String(msg.content ?? raw.content ?? (typeof res === 'string' ? res : '') ?? '');
    const reasoning = String(msg.reasoning_content || msg.reasoning || raw.reasoning || '');
    const answeredModel = String(raw.model || '');
    return { ms, text, reasoning, answeredModel };
}
// Проверить все маршруты. Для верного ключа на время проверки включаем профиль каждого прокси, потом возвращаем как было.
async function probeAll() {
    if (state.probing) return;
    if (state.gen) return toast('info', 'Сейчас идёт генерация — проверю, когда закончится');
    const routes = settings().routes.filter(r => profileById(r.profileId));
    if (!routes.length) return toast('info', 'Сначала добавь модели («🔍 Найти модели»)');
    state.probing = true;
    renderButtons();
    const back = { profileId: currentProfileId(), model: currentModel() };
    try {
        const byProfile = new Map();
        routes.forEach(r => { if (!byProfile.has(r.profileId)) byProfile.set(r.profileId, []); byProfile.get(r.profileId).push(r); });
        for (const [pid, list] of byProfile) {
            await applyRoute({ profileId: pid, model: '' });
            for (const r of list) {
                state.health[keyOf(r)] = { ...(health(r) || {}), checking: true };
                renderRoutes();
                try {
                    const p = await probeRoute(r);
                    const swapped = p.answeredModel && !p.answeredModel.toLowerCase().includes(r.model.toLowerCase().replace(/^.*\//, ''));
                    markGood(r, p.ms);
                    const h = health(r);
                    h.reasoning = !!p.reasoning;
                    h.answeredModel = p.answeredModel;
                    if (swapped) h.warn = `ответила ${p.answeredModel}`;
                    log(`✅ ${routeLabel(r)} — ${(p.ms / 1000).toFixed(1)} с${swapped ? ` (назвалась ${p.answeredModel})` : ''}`);
                } catch (e) {
                    const m = String(e?.cause?.message || e?.message || e).slice(0, 160);
                    markBad(r, m);
                    log(`❌ ${routeLabel(r)} — ${m}`);
                }
                renderRoutes();
            }
        }
    } finally {
        if (back.profileId) await applyRoute({ profileId: back.profileId, model: back.model });
        state.probing = false;
        renderButtons();
    }
    const b = bestRoute();
    if (b && settings().returnToPriority) await applyRoute(b);
    renderChip();
}

// ===== поиск моделей у прокси =====
async function listModelsFor(profile) {
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : { 'Content-Type': 'application/json' };
    const res = await fetch('/api/backends/chat-completions/status', {
        method: 'POST', headers,
        body: JSON.stringify({ chat_completion_source: 'custom', custom_url: profile['api-url'] || '', custom_include_headers: '' }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [];
    return arr.map(x => String(x?.id || x)).filter(Boolean);
}
// Порядок: сначала приоритетные слова (карбон, аргон) — на всех прокси подряд, затем остальные по «новизне»
function sortRoutes(routes) {
    const words = String(settings().priorityWords || '').toLowerCase().split(/[,;\s]+/).filter(Boolean);
    const prio = m => { const i = words.findIndex(w => m.toLowerCase().includes(w)); return i < 0 ? 99 : i; };
    const ver = m => Number((m.match(/(\d+(?:\.\d+)?)/) || [])[1]) || 0;
    const pOrder = new Map(profiles().map((p, i) => [p.id, i]));
    return [...routes].sort((a, b) => prio(a.model) - prio(b.model) || ver(b.model) - ver(a.model) || a.model.localeCompare(b.model) || (pOrder.get(a.profileId) ?? 0) - (pOrder.get(b.profileId) ?? 0));
}
async function findModels() {
    if (state.gen || state.probing) return toast('info', 'Подожди, пока закончится генерация или проверка');
    const custom = profiles().filter(p => p.api === 'openai' && String(p['api-url'] || '').trim());
    if (!custom.length) return toast('warning', 'Не нашла профилей подключения с «Custom (OpenAI-compatible)». Сохрани каждый прокси как профиль (Connection Profile).');
    const back = { profileId: currentProfileId(), model: currentModel() };
    const filter = String(settings().modelFilter || '').toLowerCase().trim();
    const found = [];
    state.probing = true; renderButtons();
    try {
        for (const p of custom) {
            try {
                await applyRoute({ profileId: p.id, model: '' });
                const models = (await listModelsFor(p)).filter(m => !filter || m.toLowerCase().includes(filter));
                models.forEach(m => found.push({ profileId: p.id, model: m }));
                log(`🔍 ${p.name}: ${models.length} моделей${filter ? ` с «${filter}»` : ''}`);
            } catch (e) { log(`🔍 ${p.name}: список моделей не получен — ${e?.message || e}`); }
        }
    } finally {
        if (back.profileId) await applyRoute(back);
        state.probing = false; renderButtons();
    }
    if (!found.length) return toast('warning', 'Прокси не отдали список моделей — добавь модели вручную («+ Модель»)');
    openPickModels(sortRoutes(found));
}

// ===== слежка за генерацией в чате =====
function isChatGenType(type) { return !['quiet', 'impersonate', 'continue'].includes(String(type || 'normal')); }
function chatSnap() {
    const chat = ctx().chat || [];
    const last = chat[chat.length - 1];
    return { len: chat.length, swipes: last?.swipes?.length || 0, mes: String(last?.mes || '').slice(0, 200), user: !!last?.is_user };
}
function onGenStarted(type, params, dryRun) {
    if (dryRun || !settings().enabled || state.probing || !isChatGenType(type) || !settings().routes.length) return;
    const r = currentRoute();
    clearTimeout(state.gen?.timer);
    const id = ++genSeq;
    state.gen = { id, type: String(type || 'normal'), routeKey: r ? keyOf(r) : '', route: r, startedAt: Date.now(), failed: false, reqSeen: false, snap: chatSnap() };
    const limit = (Number(settings().limitSec) || 120) * 1000;
    state.gen.timer = setTimeout(() => onTimeout(id), limit);
    renderChip();
}
function streamingHasText() {
    const last = $('#chat .mes').last();
    if (!last.length || last.attr('is_user') === 'true') return false;
    return String(last.find('.mes_text').text() || '').trim().length > 0;
}
async function onTimeout(id) {
    const g = state.gen;
    if (!g || g.id !== id || g.failed) return;
    if (streamingHasText()) return; // ответ уже пишется — не обрываем
    g.stoppedByUs = true;
    try { (ctx().stopGeneration || (() => $('#mes_stop').trigger('click')))(); } catch (e) { $('#mes_stop').trigger('click'); }
    await failAndRetry(`нет ответа дольше ${settings().limitSec} с`);
}
// Ответ пришёл: проверяем, что модель действительно думала (иначе это, скорее всего, подмена)
async function onMessageReceived(mesId, type) {
    const g = state.gen;
    if (!g || g.failed || !settings().enabled) return;
    if (type && !isChatGenType(type)) return;
    const chat = ctx().chat || [];
    const msg = chat[Number.isFinite(Number(mesId)) ? Number(mesId) : chat.length - 1];
    if (!msg || msg.is_user) return;
    clearTimeout(g.timer);
    const r = g.route;
    const totalMs = Date.now() - g.startedAt;
    const reasoning = String(msg.extra?.reasoning || '');
    const dur = Number(msg.extra?.reasoning_duration);
    const s = settings();
    msg.extra = msg.extra || {};
    msg.extra.juggler = { model: r?.model || currentModel(), profile: r ? profileName(r.profileId) : '', ms: totalMs };
    const minMs = (Number(s.minThinkSec) || 10) * 1000;
    const thinkTooShort = !reasoning || (Number.isFinite(dur) && dur > 0 ? dur < minMs : totalMs < minMs);
    if (r && r.think !== false && s.palCheck && thinkTooShort) {
        msg.extra.juggler.pal = true;
        g.failed = true;
        markBad(r, `подозрение на подмену: ${reasoning ? `думала ${(dur / 1000 || totalMs / 1000).toFixed(0)} с` : 'нет размышления'}`, true);
        log(`🎭 ${routeLabel(r)} — похоже на подмену модели (${reasoning ? 'думала слишком мало' : 'нет размышления'}), пробую следующую`);
        state.turnTried.add(keyOf(r));
        state.gen = null;
        await retryWith('swipe');
        return;
    }
    if (r) markGood(r, totalMs);
    state.gen = null;
    state.turnTried.clear();
    renderChip();
    // вернуться на приоритетную модель к следующему сообщению, если она снова доступна
    if (s.returnToPriority) {
        const b = bestRoute();
        if (b && (!r || keyOf(b) !== keyOf(r))) setTimeout(() => { if (!state.gen) applyRoute(b).then(() => log(`↩️ следующий ответ — снова ${routeLabel(b)}`)); }, 600);
    }
}
async function failAndRetry(why) {
    const g = state.gen;
    if (!g || g.failed) return;
    g.failed = true;
    clearTimeout(g.timer);
    const r = g.route;
    if (r) { markBad(r, why); state.turnTried.add(keyOf(r)); }
    log(`⚠️ ${r ? routeLabel(r) : 'текущая модель'} — ${why}`);
    const type = g.type;
    state.gen = null;
    await new Promise(res => setTimeout(res, 900)); // даём Таверне закончить свою обработку ошибки
    await retryWith(type === 'swipe' ? 'swipe' : 'trigger');
}
async function retryWith(how) {
    const s = settings();
    if (state.turnTried.size >= s.routes.length) {
        toast('error', 'Все модели из списка не ответили. Проверь прокси или добавь модели.');
        log('⛔ все маршруты испробованы');
        state.turnTried.clear();
        return;
    }
    const next = nextRoute(state.turnTried);
    if (!next) { toast('error', 'Нет доступных моделей в списке'); return; }
    const ok = await applyRoute(next);
    if (!ok) { state.turnTried.add(keyOf(next)); return retryWith(how); }
    toast('info', `Повторяю через ${routeLabel(next)}`);
    log(`🔁 повтор через ${routeLabel(next)}`);
    await new Promise(res => setTimeout(res, 300));
    if (how === 'swipe') {
        const btn = $('#chat .mes.last_mes .swipe_right, #chat .last_mes .swipe_right').last();
        if (btn.length) { btn.trigger('click'); return; }
    }
    try { await slash('/trigger'); } catch (e) { log(`не смогла запустить повтор: ${e?.message || e}`); }
}
function onGenStopped() {
    const g = state.gen;
    if (!g) return;
    if (g.stoppedByUs) return;
    clearTimeout(g.timer);
    state.gen = null; // остановила сама игрок — ничего не повторяем
    renderChip();
}
async function onGenEnded() {
    const g = state.gen;
    if (!g || g.failed) return;
    const id = g.id;
    // ответ мог прийти чуть позже события; если сообщения так и нет — это ошибка или пустой ответ
    await new Promise(res => setTimeout(res, 1500));
    const cur = state.gen;
    if (!cur || cur.id !== id || cur.failed) return;
    const now = chatSnap();
    const changed = !now.user && (now.len !== cur.snap.len || now.swipes !== cur.snap.swipes || now.mes !== cur.snap.mes);
    if (changed) return onMessageReceived((ctx().chat || []).length - 1); // ответ есть, просто событие не пришло
    await failAndRetry('ответ не пришёл (ошибка или пустой ответ)');
}
function onUserSent() { state.turnTried.clear(); }

// Ошибки HTTP основного запроса чата: смотрим копию ответа, сам запрос не трогаем
function installFetchWatch() {
    if (window.__mjFetchWrapped) return;
    window.__mjFetchWrapped = true;
    const orig = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input?.url || '');
        const watch = url.includes(GEN_URL) && state.gen && !state.gen.reqSeen && !state.probing;
        const g = watch ? state.gen : null;
        if (g) g.reqSeen = true;
        const res = await orig(input, init);
        if (g && !res.ok) {
            let txt = '';
            try { txt = (await res.clone().text()).slice(0, 300); } catch (e) { /* ignore */ }
            let msg = `HTTP ${res.status}`;
            try { const j = JSON.parse(txt); msg += `: ${j?.error?.message || j?.message || ''}`; } catch (e) { if (txt) msg += `: ${txt.replace(/<[^>]+>/g, ' ').trim().slice(0, 120)}`; }
            setTimeout(() => { if (state.gen === g) failAndRetry(msg); }, 50);
        }
        return res;
    };
}

// ===== интерфейс =====
const PANEL = `
<div class="model-juggler-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>🤹 Жонглёр моделей</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content mj-scope">
      <label class="checkbox_label"><input type="checkbox" id="mj_enabled"> Включить: при ошибке, долгом ответе или подмене модели — сам переключаю и повторяю</label>
      <div class="mj-sub">Модели проверяются сверху вниз. Приоритетные (по словам ниже) идут первыми на всех прокси подряд, потом остальные. Каждый прокси должен быть сохранён как профиль подключения (Connection Profile).</div>
      <div id="mj_routes"></div>
      <div class="mj-btns" id="mj_btns"></div>
      <details><summary>⚙️ Настройки</summary>
        <div class="mj-grid">
          <span>Приоритетные модели (слова через запятую)</span><input id="mj_prio" class="text_pole" style="width:160px">
          <span>Искать модели со словом</span><input id="mj_filter" class="text_pole" style="width:160px">
          <span>Ответ дольше, сек → следующая модель</span><input id="mj_limit" type="number" min="20" class="text_pole">
          <span>Думала меньше, сек → подозрение на подмену</span><input id="mj_think" type="number" min="0" class="text_pole">
          <span>Упавшая модель отдыхает, мин</span><input id="mj_cool" type="number" min="1" class="text_pole">
        </div>
        <label class="checkbox_label"><input type="checkbox" id="mj_pal"> Проверять подмену модели (нет блока «Thought for» или он короче порога)</label>
        <label class="checkbox_label"><input type="checkbox" id="mj_return"> После удачного ответа возвращаться на приоритетную модель</label>
        <label class="checkbox_label"><input type="checkbox" id="mj_autostart"> Проверять все модели при запуске Таверны</label>
        <div class="mj-sub">Для проверки подмены в Таверне должно быть включено «Request model reasoning» (иначе размышления не приходят, и каждый ответ будет казаться подменой). У моделей без размышлений сними галочку 🧠 в списке.</div>
      </details>
      <details><summary>📜 Журнал</summary><div class="mj-log" id="mj_log"></div></details>
    </div>
  </div>
</div>`;

function badge(r) {
    const h = health(r);
    if (!profileById(r.profileId)) return '⚠️ нет профиля';
    if (!h) return '·';
    if (h.checking) return '⏳';
    if (h.until && Date.now() < h.until) {
        const left = Math.ceil((h.until - Date.now()) / 60000);
        return `${h.pal ? '🎭' : '❌'} отдыхает ${left} мин`;
    }
    if (h.ok) return `✅ ${(h.ms / 1000).toFixed(1)} с${h.warn ? ' ⚠️' : ''}`;
    return h.pal ? '🎭' : '❌';
}
function renderRoutes() {
    const box = $('#mj_routes');
    if (!box.length) return;
    const s = settings();
    box.empty();
    if (!s.routes.length) { box.append('<div class="mj-sub">Список пуст. Нажми «🔍 Найти модели» — я соберу модели со всех прокси.</div>'); return; }
    const cur = currentRoute();
    s.routes.forEach((r, i) => {
        const h = health(r);
        const row = $('<div class="mj-row"></div>').toggleClass('mj-current', !!cur && keyOf(cur) === keyOf(r));
        row.attr('title', [h?.err, h?.warn, h?.answeredModel ? `модель в ответе: ${h.answeredModel}` : ''].filter(Boolean).join('\n'));
        row.append($('<span></span>').text(`${i + 1}.`));
        row.append($('<span class="mj-name"></span>').text(routeLabel(r)));
        row.append($('<span class="mj-badge"></span>').text(badge(r)));
        row.append($(`<i class="fa-solid fa-brain" title="Модель думает (проверять подмену по размышлению)"></i>`).css('opacity', r.think === false ? 0.2 : 0.85).on('click', () => { r.think = r.think === false; save(); renderRoutes(); }));
        row.append($('<i class="fa-solid fa-play" title="Переключиться на эту модель сейчас"></i>').on('click', async () => { await applyRoute(r); renderRoutes(); }));
        row.append($('<i class="fa-solid fa-arrow-up" title="Выше"></i>').on('click', () => { if (i > 0) { [s.routes[i - 1], s.routes[i]] = [s.routes[i], s.routes[i - 1]]; save(); renderRoutes(); } }));
        row.append($('<i class="fa-solid fa-arrow-down" title="Ниже"></i>').on('click', () => { if (i < s.routes.length - 1) { [s.routes[i + 1], s.routes[i]] = [s.routes[i], s.routes[i + 1]]; save(); renderRoutes(); } }));
        row.append($('<i class="fa-solid fa-xmark" title="Убрать"></i>').on('click', () => { s.routes.splice(i, 1); save(); renderRoutes(); }));
        box.append(row);
    });
}
function renderButtons() {
    const box = $('#mj_btns');
    if (!box.length) return;
    box.empty();
    const b = (txt, fn, title = '') => $('<div class="menu_button"></div>').text(txt).attr('title', title).on('click', fn).toggleClass('disabled', state.probing);
    box.append(b(state.probing ? '⏳ Проверяю…' : '🩺 Проверить все', () => !state.probing && probeAll(), 'Крошечный запрос каждой модели: кто отвечает и за сколько'));
    box.append(b('🔍 Найти модели', () => !state.probing && findModels(), 'Собрать модели со всех прокси (профилей Custom)'));
    box.append(b('+ Модель', addRouteManually));
    box.append(b('↕️ Упорядочить', () => { settings().routes = sortRoutes(settings().routes); save(); renderRoutes(); }, 'Приоритетные — первыми, на всех прокси подряд, потом остальные'));
    box.append(b('🧹 Сбросить отдых', () => { state.health = {}; renderRoutes(); }));
}
function renderLog() { $('#mj_log').text(state.log.join('\n')); }
function renderChip() {
    let chip = $('#mj_chip');
    if (!chip.length) {
        const host = $('#leftSendForm, #send_form .flex-container').first();
        if (!host.length) return;
        chip = $('<span id="mj_chip" title="Жонглёр моделей: текущая модель (нажми — открыть настройки)"></span>').on('click', () => {
            $('#extensions-settings-button .drawer-toggle, #extensions-settings-button').first().trigger('click');
        });
        host.append(chip);
    }
    const r = currentRoute();
    chip.text(settings().enabled ? `🤹 ${r ? r.model.replace(/^gemini-/, '') : currentModel().replace(/^gemini-/, '')}${state.gen ? ' …' : ''}` : '');
}
function bindSettings() {
    const s = settings();
    $('#mj_enabled').prop('checked', !!s.enabled).on('change', function () { s.enabled = this.checked; save(); renderChip(); });
    $('#mj_prio').val(s.priorityWords).on('change', function () { s.priorityWords = String($(this).val() || ''); save(); });
    $('#mj_filter').val(s.modelFilter).on('change', function () { s.modelFilter = String($(this).val() || ''); save(); });
    $('#mj_limit').val(s.limitSec).on('change', function () { s.limitSec = Math.max(20, Number($(this).val()) || 120); save(); });
    $('#mj_think').val(s.minThinkSec).on('change', function () { s.minThinkSec = Math.max(0, Number($(this).val()) || 0); save(); });
    $('#mj_cool').val(s.cooldownMin).on('change', function () { s.cooldownMin = Math.max(1, Number($(this).val()) || 15); save(); });
    $('#mj_pal').prop('checked', !!s.palCheck).on('change', function () { s.palCheck = this.checked; save(); });
    $('#mj_return').prop('checked', !!s.returnToPriority).on('change', function () { s.returnToPriority = this.checked; save(); });
    $('#mj_autostart').prop('checked', !!s.autoCheckOnStart).on('change', function () { s.autoCheckOnStart = this.checked; save(); });
}
async function popup(el) {
    const c = ctx();
    if (typeof c.callGenericPopup === 'function' && c.POPUP_TYPE) return c.callGenericPopup(el[0], c.POPUP_TYPE.TEXT, '', { okButton: 'Готово', wide: true, allowVerticalScrolling: true });
    return null;
}
async function openPickModels(found) {
    const s = settings();
    const have = new Set(s.routes.map(keyOf));
    const el = $('<div class="mj-scope"><h3>🔍 Модели у прокси</h3><div class="mj-sub">Отметь, какие использовать. Порядок: приоритетные первыми (на всех прокси подряд), потом остальные. Его можно поменять стрелками.</div></div>');
    const list = $('<div style="max-height:55vh; overflow:auto;"></div>');
    found.forEach(f => {
        const k = keyOf(f);
        const row = $('<label class="mj-row" style="cursor:pointer;"><input type="checkbox"><span class="mj-name"></span></label>');
        row.find('input').prop('checked', have.has(k) || /carbon|argon|neon|hydrogen|flash/i.test(f.model)).data('route', f);
        row.find('.mj-name').text(routeLabel(f));
        list.append(row);
    });
    el.append(list);
    await popup(el);
    const chosen = list.find('input:checked').map(function () { return $(this).data('route'); }).get();
    const keep = s.routes.filter(r => !found.some(f => keyOf(f) === keyOf(r))); // модели, добавленные руками и не найденные
    s.routes = sortRoutes([...keep, ...chosen.map(r => ({ ...r, think: s.routes.find(x => keyOf(x) === keyOf(r))?.think ?? !/flash-lite|nano/i.test(r.model) }))]);
    save();
    renderRoutes();
    log(`список: ${s.routes.length} моделей`);
}
async function addRouteManually() {
    const ps = profiles();
    if (!ps.length) return toast('warning', 'Нет профилей подключения. Сохрани каждый прокси как Connection Profile.');
    const el = $('<div class="mj-scope"><h3>+ Модель</h3></div>');
    const sel = $('<select class="text_pole" style="width:100%; margin:4px 0;"></select>');
    ps.forEach(p => sel.append($('<option></option>').val(p.id).text(`${p.name}${p['api-url'] ? ` — ${p['api-url']}` : ''}`)));
    sel.val(currentProfileId());
    const inp = $('<input class="text_pole" style="width:100%; margin:4px 0;" placeholder="ID модели, например gemini-4-carbon">').val(currentModel());
    el.append('<div class="mj-sub">Прокси (профиль подключения):</div>', sel, '<div class="mj-sub">Модель:</div>', inp);
    await popup(el);
    const model = String(inp.val() || '').trim();
    if (!model) return;
    const r = { profileId: String(sel.val()), model, think: true };
    const s = settings();
    if (!s.routes.some(x => keyOf(x) === keyOf(r))) s.routes.push(r);
    save();
    renderRoutes();
}

function init() {
    const c = ctx();
    settings();
    const host = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
    host.append(PANEL);
    bindSettings();
    renderRoutes();
    renderButtons();
    renderLog();
    installFetchWatch();
    const ev = c.eventTypes || c.event_types || {};
    const on = (name, fn) => { if (ev[name]) c.eventSource.on(ev[name], fn); };
    on('GENERATION_STARTED', onGenStarted);
    on('MESSAGE_RECEIVED', onMessageReceived);
    on('GENERATION_STOPPED', onGenStopped);
    on('GENERATION_ENDED', onGenEnded);
    on('MESSAGE_SENT', onUserSent);
    on('CHAT_CHANGED', () => { state.gen = null; state.turnTried.clear(); renderChip(); });
    on('SETTINGS_UPDATED', () => { renderChip(); renderRoutes(); });
    on('CONNECTION_PROFILE_LOADED', () => { renderChip(); renderRoutes(); });
    setInterval(() => { renderRoutes(); renderChip(); }, 60000);
    setTimeout(renderChip, 1500);
    const menu = $('#extensionsMenu');
    if (menu.length && !$('#mj_menu_check').length) {
        const item = $('<div id="mj_menu_check" class="list-group-item flex-container flexGap5 interactable" tabindex="0"><div class="fa-solid fa-heart-pulse extensionsMenuExtensionButton"></div><span>🤹 Проверить модели прокси</span></div>');
        item.on('click', () => probeAll());
        menu.append(item);
    }
    if (settings().autoCheckOnStart) setTimeout(() => probeAll(), 5000);
}

jQuery(() => { try { init(); } catch (e) { console.error('[model-juggler] init failed', e); } });
