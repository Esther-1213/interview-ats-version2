/* 웹사이트로 열었을 때 쓰는 연결: AI 서버, 브라우저 음성 인식, 브라우저 저장.
   Claude 안에서 열면 아무것도 하지 않습니다. */
(() => {
  if (window.claude?.use) return;
  window.WEBAPP = true;
  const P = 'hiring:', CODE = P + 'code', err = (code, m) => Object.assign(new Error(code), { code, m });
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } };

  /* 체험 코드: 링크 뒤 #code=... 로 받거나, AI를 처음 쓸 때 묻는다 */
  let code = get(CODE) || '';
  const h = new URLSearchParams(location.hash.slice(1)).get('code');
  if (h) { code = h.trim(); put(CODE, code); history.replaceState(null, '', location.pathname + location.search); }
  let asking = null;
  const askCode = (wrong) => asking ??= new Promise((ok) => {
    const d = document.createElement('dialog');
    d.setAttribute('aria-labelledby', 'wc-t');
    d.style.cssText = 'border:0;border-radius:20px;padding:28px;width:min(400px,calc(100vw - 32px));color:#191b20';
    d.innerHTML = '<form method="dialog" class="stack"><div><h2 id="wc-t">체험 코드를 넣어 주세요</h2><p class="sub"></p></div><label class="f">체험 코드<input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required></label><div class="row"><button class="p" value="ok">확인</button><button value="" formnovalidate>닫기</button></div></form>';
    d.querySelector('.sub').textContent = wrong ? '코드가 맞지 않아요. 초대한 분께 다시 확인해 주세요.' : 'AI 기능은 초대받은 분만 쓸 수 있어요.';
    d.onclose = () => { const v = d.returnValue === 'ok' ? d.querySelector('input').value.trim() : ''; d.remove(); asking = null; ok(v); };
    for (const t of ['submit', 'click', 'input', 'change', 'keydown']) d.addEventListener(t, (e) => e.stopPropagation()); // 앱의 입력 처리와 섞이지 않게
    document.body.append(d); d.showModal();
  });

  const MSG = {
    not_ready: 'AI가 아직 연결되지 않았어요. 사이트 관리자에게 알려 주세요',
    daily_limit: '오늘 체험할 수 있는 횟수를 모두 썼어요. 내일 다시 이용해 주세요',
    too_long: '내용이 너무 길어요. 조금 줄여서 다시 시도해 주세요',
    rate_limited: 'AI를 쓰는 사람이 많아요. 잠시 후 다시 시도해 주세요',
  };
  const send = async (body, signal) => {
    for (let wrong = false; ;) {
      if (!code) { code = await askCode(wrong); if (!code) throw err('no_code', '체험 코드를 넣으면 AI를 쓸 수 있어요'); }
      let r;
      try { r = await fetch('api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, code }), signal }); }
      catch { throw signal?.aborted ? err('cancelled') : err('network', '인터넷 연결을 확인한 뒤 다시 시도해 주세요'); }
      const v = await r.json().catch(() => ({}));
      if (r.status === 401) { code = ''; try { localStorage.removeItem(CODE); } catch {} wrong = true; continue; }
      if (!r.ok) throw err(v.code || 'upstream', MSG[v.code]);
      put(CODE, code);
      return v;
    }
  };
  const textOf = (v) => (v.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const effort = (o) => o.effort || (o.modelTier === 'quick' ? 'low' : 'medium');
  const sample = async (input, o = {}) => {
    const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input.map((m) => ({ ...m }));
    const tools = o.tools?.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema || { type: 'object', properties: {} } }));
    for (let i = 0; i < 8; i++) {
      const v = await send({ messages, tools, effort: effort(o) }, o.signal);
      if (v.stop_reason !== 'tool_use') {
        const text = textOf(v);
        if (!text) throw err('empty');
        o.onText?.({ text, delta: text });
        return { text, truncated: v.stop_reason === 'max_tokens' };
      }
      const out = [];
      for (const c of v.content.filter((c) => c.type === 'tool_use')) {
        try { const r = await o.tools.find((t) => t.name === c.name).execute(c.input || {}); out.push({ type: 'tool_result', tool_use_id: c.id, content: typeof r === 'string' ? r : JSON.stringify(r ?? null) }); }
        catch (e) { out.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: String(e?.message || '실패') }); }
      }
      messages.push({ role: 'assistant', content: v.content }, { role: 'user', content: out });
    }
    throw err('too_many_steps');
  };
  sample.json = async (input, o) => {
    const { text, truncated } = await sample(input, o), a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (truncated || a < 0) throw err('bad');
    try { return JSON.parse(text.slice(a, b + 1)); } catch { throw err('bad'); }
  };
  sample.limits = async () => ({ tools: { maxCount: 10 } });

  /* 받아쓰기: 브라우저 음성 인식. 말이 끊겨 멈추면 다시 시작한다 */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const dictation = SR && (() => {
    const F = { p: [], f: [], s: [] }, fire = (k, v) => F[k].forEach((f) => f(v));
    let on = false, r = null, live = '', began = 0, quick = 0, why = '', until = 0, done = [], heard = false;
    const phone = /Android|iPhone|iPad/i.test(navigator.userAgent);
    const flush = () => { const t = live.trim(); live = ''; if (t) fire('f', { text: t }); };
    const end = (reason) => { on = false; r = null; flush(); fire('p', { text: '' }); fire('s', { state: 'idle', reason }); done.splice(0).forEach((f) => f()); };
    const run = (ok, no) => {
      r = new SR(); r.lang = 'ko-KR'; r.interimResults = true; r.continuous = !phone; began = Date.now();
      const me = r;
      me.onstart = () => { if (ok) { fire('s', { state: 'listening' }); ok(); ok = null; } };
      me.onresult = (e) => {
        if (me !== r) return;
        heard = true; let t = '';
        for (let i = e.resultIndex; i < e.results.length; i++) { const x = e.results[i][0].transcript; if (e.results[i].isFinal) { live = ''; if (x.trim()) fire('f', { text: x.trim() }); } else t += x; }
        live = t; fire('p', { text: t });
      };
      me.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') why = 'not_granted'; else if (e.error === 'audio-capture') why = 'no_mic'; else if (e.error === 'network') why = 'upstream_error'; else if (e.error === 'language-not-supported') why = 'unavailable'; };
      me.onend = () => {
        if (me !== r) return;
        if (!on) return end('stopped');
        if (why) { const w = why; if (no && ok) no(err(w)); return end(w); }
        if (Date.now() > until) return end('time_limit');
        quick = !heard && Date.now() - began < 1000 ? quick + 1 : 0;
        if (quick > 4) return end('upstream_error');
        heard = false; flush(); setTimeout(() => { if (on && me === r) try { run(ok, no); } catch { end('upstream_error'); } else if (me === r) end('stopped'); }, 150);
      };
      me.start();
    };
    return {
      onPartial: (f) => F.p.push(f), onFinal: (f) => F.f.push(f), onState: (f) => F.s.push(f),
      start: () => new Promise((ok, no) => { if (on || r) return no(err('busy')); on = true; why = ''; quick = 0; heard = false; until = Date.now() + 36e5; fire('s', { state: 'starting' }); try { run(ok, no); } catch { no(err('upstream_error')); end('upstream_error'); } }),
      stop: () => new Promise((ok) => { if (!r) return ok(); const me = r; on = false; done.push(ok); fire('s', { state: 'finishing' }); try { me.stop(); } catch {} setTimeout(() => { if (me === r) end('stopped'); }, 1500); }),
    };
  })();

  /* 저장: 이 브라우저 안에만 둔다 */
  const D = P + 'doc:', subs = new Map();
  const list = (c) => { const p = D + c + '/', a = []; try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(p) && !k.slice(p.length).includes('/')) { const v = JSON.parse(localStorage.getItem(k)); a.push({ id: k.slice(p.length), exists: true, data: () => v }); } } } catch {} return a; };
  const snap = (c) => { const docs = list(c); return { docs, size: docs.length, metadata: { fromCache: false } }; };
  const tell = (c) => subs.get(c)?.forEach((f) => f(snap(c)));
  const cut = (p) => { const i = p.lastIndexOf('/'); return [p.slice(0, i), p.slice(i + 1)]; };
  const ref = (c, id) => ({
    id,
    set: async (v) => { if (!put(D + c + '/' + id, JSON.stringify(v))) throw err('full'); tell(c); },
    delete: async () => { localStorage.removeItem(D + c + '/' + id); tell(c); },
    get: async () => list(c).find((d) => d.id === id) || { id, exists: false, data: () => undefined },
    update: async (v) => { const o = JSON.parse(get(D + c + '/' + id) || '{}'); if (!put(D + c + '/' + id, JSON.stringify({ ...o, ...v }))) throw err('full'); tell(c); },
  });
  const col = (c) => ({
    doc: (id) => ref(c, id),
    add: async (v) => { const r = ref(c, Date.now().toString(36) + Math.random().toString(36).slice(2, 8)); await r.set(v); return r; },
    onSnapshot: (f) => { if (!subs.has(c)) subs.set(c, new Set()); subs.get(c).add(f); setTimeout(() => f(snap(c)), 0); return () => subs.get(c).delete(f); },
  });
  addEventListener('storage', (e) => { if (e.key?.startsWith(D)) tell(cut(e.key.slice(D.length))[0]); });
  const canSave = put(P + 'test', '1');

  const api = {
    sample, dictation: dictation || null,
    db: canSave ? { collection: col, doc: (p) => ref(...cut(p)) } : null,
    user: { id: async () => 'web', profiles: async (a) => Object.fromEntries(a.map((i) => [i, { name: i === 'web' ? '나' : '' }])) },
    downloads: { save: async ({ filename, data }) => { const u = URL.createObjectURL(data instanceof Blob ? data : new Blob([data])), a = document.createElement('a'); a.href = u; a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); } },
  };
  window.claude = { use: async (n) => api[n] ?? null };
})();
