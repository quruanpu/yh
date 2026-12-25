// =====================================================================
// zhongxin/dingyue/realtime.js - SjkRealtime : realtime subscription engine
// Owns: WS connection lifecycle, subscription registry, notify->fetch->callback,
//       failure self-healing (exponential backoff), fallback/degraded polling.
// Consumers register via SjkModule.watchWhere/watchCollection (delegated here).
// =====================================================================
const SjkRealtime = {
    config: {
        wsUrl: (typeof localStorage !== 'undefined' && localStorage.getItem('sjk_ws')) || 'wss://yhsjk.cfdaili.top/connect',
        token: 'f21ac6eb173ffc820403a50ce468bb1153ac2452',
        tickMs: 1000,
        pollMs: 600000,          // 保险丝：WS 健康时的周期性兜底拉取（推送为主，10 分钟一次）
        pullTimeoutMs: 15000,    // 单次拉取超时保护：超时抛错进入退避并释放拉取锁，杜绝挂起死锁
        degradedPollMs: 60000,   // WS 不可用时的降级轮询
        pingMs: 30000,           // 心跳间隔（保持 NAT/代理存活 + 探测假连接）
        freshMs: 45000,          // 已见过 pong 后，超过该时长无任何入站消息即判定假连接
        retryBaseMs: 5000,
        retryMaxMs: 60000,
        reconnectMs: 30000
    },

    state: {
        ws: null,
        wsState: 'idle',
        wsCollectionsKey: '',
        attempts: 0,
        degraded: false,
        subs: new Map(),
        tickTimer: null,
        reconnectTimer: null,
        pingTimer: null,
        lastMessageAt: 0,
        pongSeen: false
    },

    _logWarn(label, error) {
        console.warn('[dy] ' + label + ':', error && error.message ? error.message : error);
    },

    _pollInterval() {
        return this.state.degraded ? this.config.degradedPollMs : this.config.pollMs;
    },

    subscribe(key, collection, fetcher, callback) {
        if (typeof fetcher !== 'function') throw new Error('SjkRealtime.subscribe: fetcher must be a function');
        if (typeof callback !== 'function') throw new Error('SjkRealtime.subscribe: callback must be a function');
        this.state.subs.set(key, {
            key: key, collection: String(collection || ''), fetcher: fetcher, callback: callback,
            lastJson: '', failCount: 0, nextRetryAt: 0, pulling: false, pullSeq: 0, dirty: false
        });
        this._ensureTick();
        this._ensureConnected();
        this._syncCollections();
        this._wakeCollection(String(collection || ''));
        return () => this.unsubscribe(key);
    },

    unsubscribe(key) {
        this.state.subs.delete(key);
        if (this.state.subs.size === 0) { this._teardown(); return; }
        this._syncCollections();
    },

    _currentColsKey() {
        const cols = [...new Set([...this.state.subs.values()].map((s) => s.collection).filter(Boolean))].sort();
        return cols.join(',');
    },

    _buildWsUrl(colsKey) {
        const base = this.config.wsUrl + '?token=' + encodeURIComponent(this.config.token);
        return colsKey ? (base + '&collections=' + encodeURIComponent(colsKey)) : base;
    },

    _ensureConnected() {
        if (this.state.wsState === 'open' || this.state.wsState === 'connecting') return;
        if (typeof WebSocket === 'undefined') { this._setDegraded(true); return; }
        this.state.wsState = 'connecting';
        const colsKey = this._currentColsKey();
        const url = this._buildWsUrl(colsKey);
        let ws;
        try { ws = new WebSocket(url); } catch (e) {
            this.state.wsState = 'idle';
            this._onWsFailure();
            return;
        }
        this.state.ws = ws;
        this.state.wsCollectionsKey = colsKey;
        ws.onopen = () => { if (this.state.ws === ws) this._onOpen(); };
        ws.onmessage = (ev) => { if (this.state.ws === ws) this._onMessage(ev); };
        ws.onclose = () => this._onClose(ws);
        ws.onerror = () => { try { ws.close(); } catch (e) { } };
    },

    _reconnectNow() {
        if (this.state.reconnectTimer) { clearTimeout(this.state.reconnectTimer); this.state.reconnectTimer = null; }
        const old = this.state.ws;
        this.state.ws = null;
        this.state.wsState = 'idle';
        this.state.wsCollectionsKey = '';
        this._stopPing();
        if (old) { try { old.close(); } catch (e) { } }
        this._ensureConnected();
    },

    _onOpen() {
        this.state.wsState = 'open';
        this.state.attempts = 0;
        this.state.lastMessageAt = this._now();
        this.state.pongSeen = false;   // 每次新连接重新协商：收到首个 pong 才启用超时判定
        if (this.state.degraded) { this.state.degraded = false; }
        this._syncCollections();
        this._wakeAll();
        this._startPing();
    },

    _onMessage(ev) {
        this.state.lastMessageAt = this._now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg && msg.type === 'pong') { this.state.pongSeen = true; return; }
        if (msg && msg.collection) this._wakeCollection(String(msg.collection));
    },

    _onClose(ws) {
        if (ws && this.state.ws !== ws) return;   // 旧连接迟到的 close 不影响已替换的新连接
        this.state.ws = null;
        this.state.wsState = 'idle';
        this.state.wsCollectionsKey = '';
        this._stopPing();
        this.state.attempts++;
        if (this.state.subs.size > 0) {
            this._setDegraded(true);
            this._scheduleReconnect();
        }
    },

    _scheduleReconnect() {
        if (this.state.reconnectTimer) return;
        this.state.reconnectTimer = setTimeout(() => {
            this.state.reconnectTimer = null;
            if (this.state.subs.size > 0) this._ensureConnected();
        }, this.config.reconnectMs);
    },

    // ---------- heartbeat（客户端 ping 保活 + 假连接探测；DO 收到 ping 回 pong） ----------
    _startPing() {
        if (this.state.pingTimer) return;
        this.state.pingTimer = setInterval(() => {
            const ws = this.state.ws;
            if (!ws || this.state.wsState !== 'open') return;
            try { ws.send(JSON.stringify({ ping: 1 })); } catch (e) { try { ws.close(); } catch (e2) { } return; }
            // 仅在服务端证明会应答 pong（新 Worker）后才启用超时判定，旧 Worker 静默兼容
            if (this.state.pongSeen && (this._now() - this.state.lastMessageAt) > this.config.freshMs) {
                console.warn('[dy] heartbeat timeout (no inbound ' + this.config.freshMs + 'ms), reconnecting');
                try { ws.close(); } catch (e) { }
            }
        }, this.config.pingMs);
    },

    _stopPing() {
        if (this.state.pingTimer) { clearInterval(this.state.pingTimer); this.state.pingTimer = null; }
    },

    // Public: 本地立即唤醒（写成功后由 SjkModule 调用；写入者 ~1 RTT 内见到自己的变更）
    wakeCollection(collection) {
        this._wakeCollection(String(collection || ''));
    },

    _setDegraded(flag) {
        if (this.state.degraded === flag) return;
        this.state.degraded = flag;
        console.warn('[dy] realtime ' + (flag ? 'DEGRADED (poll mode)' : 'RESTORED (push mode)'));
        this._wakeAll();
    }    ,

    // 频道标签在握手 URL 中确定：若订阅集合发生增减，以最新集合立即重连一次握手（不依赖服务端 setTags）
    _syncCollections() {
        if (this.state.wsState !== 'open') return;
        const colsKey = this._currentColsKey();
        if (colsKey !== this.state.wsCollectionsKey) this._reconnectNow();
    },

    _wakeCollection(collection) {
        for (const sub of this.state.subs.values()) {
            if (sub.collection !== collection) continue;
            sub.nextRetryAt = 0;
            this._pull(sub);
        }
    },

    _wakeAll() {
        for (const sub of this.state.subs.values()) {
            sub.nextRetryAt = 0;
            this._pull(sub);
        }
    },

    _onWsFailure() {
        this._setDegraded(true);
        this._scheduleReconnect();
    },

    _now() {
        return Date.now();
    },

    // ---------- unified scheduler ----------
    _ensureTick() {
        if (this.state.tickTimer) return;
        this.state.tickTimer = setInterval(() => this._tick(), this.config.tickMs);
    },

    _tick() {
        const now = this._now();
        const interval = this._pollInterval();
        for (const sub of this.state.subs.values()) {
            if (sub.pulling) continue;
            if (now < sub.nextRetryAt) continue;
            sub.nextRetryAt = now + interval;   // regular cadence; failures/wakes reschedule
            this._pull(sub);
        }
    },

    _pull(sub) {
        if (sub.pulling) { sub.dirty = true; return; }
        sub.pulling = true;
        sub.dirty = false;
        sub.pullSeq = (sub.pullSeq || 0) + 1;
        const seq = sub.pullSeq;
        const timeoutMs = this.config.pullTimeoutMs || 15000;
        let timer = null;
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('pull timeout (' + timeoutMs + 'ms)')), timeoutMs);
        });
        Promise.race([Promise.resolve().then(() => sub.fetcher()), timeoutPromise])
            .then((docs) => {
                if (seq !== sub.pullSeq) return;   // 过期慢响应直接丢弃，不覆盖最新状态
                sub.failCount = 0;
                this._deliver(sub, docs || [], this.state.degraded ? 'poll' : 'push');
            })
            .catch((error) => {
                if (seq !== sub.pullSeq) return;
                sub.failCount = (sub.failCount || 0) + 1;
                const backoff = Math.min(
                    this.config.retryBaseMs * Math.pow(2, Math.min(sub.failCount, 10)),
                    this.config.retryMaxMs
                );
                sub.nextRetryAt = this._now() + backoff;
                this._logWarn('pull failed (retry in ' + Math.round(backoff / 1000) + 's) [' + sub.key + ']', error);
            })
            .finally(() => {
                if (timer) clearTimeout(timer);
                if (seq !== sub.pullSeq) return;
                sub.pulling = false;
                if (sub.dirty) {
                    // 拉取在途期间收到过新唤醒：完成后立即合并补拉最新一次，不等下一个定时周期
                    sub.dirty = false;
                    sub.nextRetryAt = this._now() + this._pollInterval();
                    this._pull(sub);
                }
            });
    },

    _deliver(sub, docs, type) {
        try {
            const json = JSON.stringify(docs);
            if (json === sub.lastJson) return;
            sub.callback({ docs: docs || [], type: type });
            sub.lastJson = json;
        } catch (error) {
            this._logWarn('deliver [' + sub.key + ']', error);
        }
    },

    _teardown() {
        this._stopPing();
        if (this.state.ws) { try { this.state.ws.close(); } catch (e) { } }
        this.state.ws = null;
        this.state.wsState = 'idle';
        this.state.wsCollectionsKey = '';
        if (this.state.tickTimer) { clearInterval(this.state.tickTimer); this.state.tickTimer = null; }
        if (this.state.reconnectTimer) { clearTimeout(this.state.reconnectTimer); this.state.reconnectTimer = null; }
        this.state.degraded = false;
        this.state.attempts = 0;
    }
};

window.SjkRealtime = SjkRealtime;

// 回前台/网络恢复 resync：微信 webview 挂起等场景错过推送时，可见性恢复即全量重拉（~9 行，一次拉取/事件）
function _sjkResyncOnRevive() {
    try {
        if (SjkRealtime.state.subs.size > 0) { SjkRealtime._ensureConnected(); SjkRealtime._wakeAll(); }
    } catch (e) { /* ignore */ }
}
if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') _sjkResyncOnRevive();
    });
}
if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('online', _sjkResyncOnRevive);
}