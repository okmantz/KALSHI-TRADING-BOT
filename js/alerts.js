// alerts.js — push notifications for an unattended bot. One webhook URL is enough; the format is picked from the URL:
//   Discord  (discord.com/api/webhooks/…)  → { content }
//   Slack    (hooks.slack.com/…)           → { text }
//   ntfy     (ntfy.sh/<topic> or your own)  → plain-text body  (free phone push: install the ntfy app, subscribe to the topic)
//   anything else                           → { text, level, ts }  JSON
// Messages are batched (max one POST per few seconds) so a burst of fills never floods or gets the webhook banned.

export function webhookKind(url) {
  if (/discord(app)?\.com\/api\/webhooks/.test(url)) return 'discord';
  if (/hooks\.slack\.com/.test(url)) return 'slack';
  if (/(^|\/\/)ntfy\./.test(url) || /ntfy\.sh/.test(url)) return 'ntfy';
  return 'json';
}

export class Notifier {
  constructor({ url, fetchImpl = null, name = 'Kalshi bot', minGapMs = 4000, send = null } = {}) {
    this.url = url || '';
    this.name = name;
    this.minGapMs = minGapMs;
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.queue = [];
    this.timer = null;
    this.sent = 0;
    this._send = send; // test hook
  }
  get enabled() { return !!this.url; }

  push(level, text) {
    if (!this.enabled) return;
    this.queue.push({ level, text, ts: Date.now() });
    if (this.queue.length > 50) this.queue.shift();
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.minGapMs);
    this.timer.unref?.();
  }

  async flush() {
    this.timer = null;
    if (!this.queue.length) return;
    const batch = this.queue.splice(0);
    const lines = batch.map((m) => `${ICON[m.level] || '•'} ${m.text}`);
    const text = `${this.name}\n${lines.join('\n')}`.slice(0, 1800);
    const kind = webhookKind(this.url);
    try {
      if (this._send) { await this._send({ kind, text, batch }); this.sent++; return; }
      const init = kind === 'ntfy'
        ? { method: 'POST', body: text, headers: { Title: this.name, 'Content-Type': 'text/plain' } }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(kind === 'discord' ? { content: text } : kind === 'slack' ? { text } : { text, level: batch.some((m) => m.level === 'error') ? 'error' : 'info', ts: Date.now() }) };
      const r = await this.fetch(this.url, init);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      this.sent++;
    } catch (e) { console.error('alert delivery failed:', e.message); }
  }

  /** attach to an Engine: tell the owner about trades, problems and safety stops — nothing else */
  attach(engine) {
    const seenKill = { on: false };
    engine.on('log', (l) => {
      if (l.level === 'trade') this.push('trade', l.text);
      else if (l.level === 'error') this.push('error', l.text);
      else if (l.level === 'warn' && /KILL|kill|ARMED|reconciled|unknown|paused|limit|cooling|clock|deposit|withdrawal|fees are running|stood down|left behind|fill price check|implausible fill/.test(l.text)) this.push('warn', l.text);
      else if (l.level === 'info' && /^MILESTONE/.test(l.text)) this.push('info', l.text);
    });
    engine.on('update', () => {
      const k = engine.risk.kill.on;
      if (k && !seenKill.on) this.push('error', `KILL SWITCH tripped: ${engine.risk.kill.reason}. Trading stopped until you reset it.`);
      seenKill.on = k;
    });
  }
}
const ICON = { trade: '💱', error: '🛑', warn: '⚠️', info: 'ℹ️' };
