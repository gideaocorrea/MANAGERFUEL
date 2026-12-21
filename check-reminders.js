// check-reminders.js
// Script executado pelo GitHub Actions a cada 5 minutos.
// Lê os dados do Firebase Realtime Database e envia lembretes via Telegram.

const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL;

// ============ Helpers ============
function timeToMin(t) {
  if (!t || typeof t !== 'string') return null;
  const parts = t.split(':');
  if (parts.length !== 2) return null;
  const h = Number(parts[0]); const m = Number(parts[1]);
  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function isInWindow(nowMin, startStr, endStr) {
  const start = timeToMin(startStr);
  const end = timeToMin(endStr);
  if (start === null || end === null) return true;
  if (start === end) return true;
  if (start < end) return nowMin >= start && nowMin < end;
  return nowMin >= start || nowMin < end;
}

function applyWeekendAdjust(date, weekend) {
  if (weekend === 'keep') return date;
  const dow = date.getDay();
  if (dow === 0) {
    if (weekend === 'prev') return new Date(date.getFullYear(), date.getMonth(), date.getDate() - 2);
    if (weekend === 'next') return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  }
  if (dow === 6) {
    if (weekend === 'prev') return new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1);
    if (weekend === 'next') return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 2);
  }
  return date;
}

function effectiveMonthlyDate(r, y, m) {
  const dim = new Date(y, m + 1, 0).getDate();
  const day = Math.min(r.day, dim);
  return applyWeekendAdjust(new Date(y, m, day), r.weekend);
}

function recurringOccursOn(r, date) {
  if (r.type === 'monthly') {
    for (const dm of [-1, 0, 1]) {
      const d = new Date(date.getFullYear(), date.getMonth() + dm, 1);
      const eff = effectiveMonthlyDate(r, d.getFullYear(), d.getMonth());
      if (eff.getFullYear() === date.getFullYear() && eff.getMonth() === date.getMonth() && eff.getDate() === date.getDate()) return true;
    }
    return false;
  }
  if (r.type === 'weekly') {
    let effDay = r.day;
    if (r.day === 0 || r.day === 6) {
      if (r.weekend === 'prev') effDay = 5;
      else if (r.weekend === 'next') effDay = 1;
    }
    return date.getDay() === effDay;
  }
  return false;
}

// Retorna um Date representando "agora" no horário de Brasília (UTC-3)
function getBrazilNow() {
  const now = new Date();
  const brt = new Date(now.getTime() - 3 * 3600000);
  return new Date(
    brt.getUTCFullYear(),
    brt.getUTCMonth(),
    brt.getUTCDate(),
    brt.getUTCHours(),
    brt.getUTCMinutes(),
    0, 0
  );
}

function keyOf(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// ============ Função principal ============
async function main() {
  console.log('=== Verificação de Lembretes ===');
  console.log('Horário UTC:', new Date().toISOString());

  if (!FIREBASE_DB_URL) {
    console.error('❌ Secret FIREBASE_DB_URL não configurado!');
    process.exit(1);
  }

  // 1. Lê o store do Firebase
  const res = await fetch(FIREBASE_DB_URL);
  if (!res.ok) {
    console.error('❌ Erro ao ler Firebase:', res.status, await res.text());
    process.exit(1);
  }
  const store = await res.json();
  if (!store) {
    console.log('Store vazio ou inexistente.');
    return;
  }

  const tg = store._telegram || {};
  if (!tg.token) {
    console.log('Telegram não configurado no store (configure na agenda primeiro).');
    return;
  }
  if (!Array.isArray(tg.chatIds) || tg.chatIds.length === 0) {
    console.log('Sem chat IDs configurados.');
    return;
  }

  // 2. Horário em Brasília
  const nowBrt = getBrazilNow();
  const nowMin = nowBrt.getHours() * 60 + nowBrt.getMinutes();
  console.log('Horário Brasília:', nowBrt.toLocaleString('pt-BR'));

  if (!isInWindow(nowMin, tg.notifyStart, tg.notifyEnd)) {
    console.log(`Fora da janela de notificação (${tg.notifyStart}–${tg.notifyEnd}).`);
    return;
  }

  // 3. Verifica lembretes
  const todayKey = keyOf(nowBrt);
  const day = store[todayKey] || { tasks: [], skippedRecurring: [], snoozedRecurring: [] };
  const skippedSet = new Set(day.skippedRecurring || []);
  const snoozedSet = new Set(day.snoozedRecurring || []);
  const tasksToday = day.tasks || [];

  const recurring = store._recurring || [];
  if (recurring.length === 0) {
    console.log('Nenhum lembrete recorrente configurado.');
    return;
  }

  let sentCount = 0;
  const historyUpdates = {};

  for (const r of recurring) {
    if (skippedSet.has(r.id)) continue;

    const isScheduled = recurringOccursOn(r, nowBrt);
    const isSnoozed = snoozedSet.has(r.id);
    if (!isScheduled && !isSnoozed) continue;

    const task = tasksToday.find(t => t.recurringId === r.id);
    if (task && task.done) {
      console.log(`[${r.text}] já concluído, pulando.`);
      continue;
    }

    if (r.time) {
      const rMin = timeToMin(r.time);
      if (rMin !== null && nowMin < rMin) {
        console.log(`[${r.text}] horário ${r.time} ainda não chegou.`);
        continue;
      }
    }

    const hKey = r.id + '|' + todayKey;
    const h = (store._sendHistory || {})[hKey] || { count: 0, lastSent: 0 };
    const maxSends = Number(tg.maxSends) === 0 ? Infinity : Number(tg.maxSends);
    if (h.count >= maxSends) {
      console.log(`[${r.text}] já atingiu o máximo de ${maxSends} envios.`);
      continue;
    }
    if (Date.now() - h.lastSent < Number(tg.interval) * 60 * 1000) {
      console.log(`[${r.text}] intervalo de ${tg.interval} min ainda não passou.`);
      continue;
    }

    // Envia
    let msg = '⏰ Lembrete: ' + r.text;
    if (r.desc && String(r.desc).trim()) {
      msg += '\n\n' + String(r.desc).trim();
    }

    let anySuccess = false;
    for (const chatId of tg.chatIds) {
      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${tg.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: msg })
        });
        const tgData = await tgRes.json();
        if (tgData.ok) anySuccess = true;
        else console.error(`Falha ao enviar para ${chatId}:`, tgData.description);
      } catch (e) {
        console.error(`Erro ao enviar para ${chatId}:`, e.message);
      }
    }

    if (anySuccess) {
      sentCount++;
      historyUpdates[hKey] = { count: h.count + 1, lastSent: Date.now() };
      console.log(`✅ [${r.text}] enviado.`);
    }
  }

  console.log(`Total enviado: ${sentCount}`);

  // 4. Atualiza histórico no Firebase (best-effort)
  if (sentCount > 0 && Object.keys(historyUpdates).length > 0) {
    try {
      const newHistory = Object.assign({}, store._sendHistory || {}, historyUpdates);
      const patchRes = await fetch(FIREBASE_DB_URL, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          _sendHistory: newHistory,
          _lastModified: Date.now()
        })
      });
      if (patchRes.ok) {
        console.log('📝 Histórico atualizado no Firebase.');
      } else {
        console.warn('⚠️ Não foi possível atualizar o histórico:', patchRes.status);
      }
    } catch (e) {
      console.warn('⚠️ Erro ao atualizar histórico:', e.message);
    }
  }
}

main().catch(err => {
  console.error('Erro fatal:', err);
  process.exit(1);
});
