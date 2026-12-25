/**
 * Coupon self-service gift task monitor.
 * Listens to shared coupons (coupons collection) tasks and reuses the normal gift API.
 */
const ZsZizhuYewu = {
    providerId: null,
    unwatch: null,
    callback: null,
    processing: false,
    latestData: null,
    needsScan: false,
    maxTaskRecords: 50,

    _normalizeId(value) {
        return String(value ?? '').trim().replace(/[.#$/[\]]/g, '_') || 'unknown';
    },

    _couponDocId(providerId, couponId) {
        return `${this._normalizeId(providerId)}::${this._normalizeId(couponId)}`;
    },

    _toSharingMap(docs = []) {
        return docs.reduce((acc, doc) => {
            if (!doc || typeof doc !== 'object' || !doc.couponId) return acc;
            const docId = String(doc._id || '').trim() || this._couponDocId(doc.provider_id, doc.couponId);
            // 以文档唯一主键 _id 作为键并保留完整归属字段，避免拼接 key 覆盖或回写错文档
            acc[docId] = Object.assign({}, doc, { _docId: docId });
            return acc;
        }, {});
    },

    _subscriptionKey() {
        return 'zizhu|coupons|provider_id|' + this.providerId;
    },

    // 订阅存活自检：仅看 unwatch 字段不够（外部按 key 退订后字段仍在会导致假活跃）
    isListening() {
        if (!this.unwatch || !this.callback || !this.providerId) return false;
        const sub = window.SjkRealtime?.state?.subs?.get(this._subscriptionKey());
        return !!sub && sub.callback === this.callback;
    },

    async start() {
        const ready = await this.waitForRuntime();
        if (!ready) return;

        const providerId = await this.getProviderId();
        if (!providerId || !window.SjkModule || !window.SjkRealtime) return;

        if (String(this.providerId) === String(providerId) && this.isListening()) return;
        this.stop();

        this.providerId = providerId;
        this.callback = ({ docs }) => this.handleSnapshot(this._toSharingMap(docs));
        // 使用专属订阅键，避免与页面共享状态 UI 监听 watchWhere 的默认 key 互相覆盖/误退订
        this.unwatch = window.SjkRealtime.subscribe(
            this._subscriptionKey(),
            'coupons',
            () => window.SjkModule.getWhere('coupons', 'provider_id', '==', providerId),
            this.callback
        );
    },

    stop() {
        if (this.unwatch) {
            this.unwatch();
        }
        this.unwatch = null;
        this.callback = null;
        this.processing = false;
        this.latestData = null;
        this.needsScan = false;
    },

    async waitForRuntime(retries = 40) {
        for (let i = 0; i < retries; i++) {
            const hasGiftService = window.YhquanBackgroundRuntime?.callGiveAllAPI || window.ZsYewu?.callGiveAllAPI;
            if (window.SjkModule?.init && window.LoginModule && window.YhquanGongju && hasGiftService) {
                try {
                    await window.SjkModule.init();
                    return true;
                } catch (error) {
                    // 初始化未就绪，继续等待下一轮
                }
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        return false;
    },

    async getProviderId() {
        const loginResult = await window.LoginModule?.requireCredentials?.('scm', { silent: true });
        const credentials = loginResult?.ok ? loginResult.credentials : null;
        return credentials?.provider_id || null;
    },

    handleSnapshot(data) {
        this.latestData = data || {};
        if (this.processing) {
            this.needsScan = true;
            return;
        }
        this.processLatest();
    },

    collectPendingTasks(providerData) {
        const tasks = [];
        if (!providerData || typeof providerData !== 'object') return tasks;

        Object.values(providerData).forEach((couponNode) => {
            if (!couponNode || typeof couponNode !== 'object') return;
            // 归属自守：只处理文档归属商家与当前监听商家一致的任务，绝不跨商家领券
            if (couponNode.provider_id == null || String(couponNode.provider_id) !== String(this.providerId)) return;
            const docId = couponNode._docId || this._couponDocId(this.providerId, couponNode.couponId);
            const couponId = String(couponNode.couponId);
            const taskMap = couponNode.tasks;
            if (!taskMap || typeof taskMap !== 'object') return;

            Object.entries(taskMap).forEach(([taskId, task]) => {
                if (!task || typeof task !== 'object') return;
                if (task.status !== 'pending') return;
                tasks.push({
                    docId,
                    providerId: String(couponNode.provider_id),
                    couponId,
                    couponName: couponNode.coupon_name || task.activity_name || '优惠券',
                    taskId,
                    task,
                    createdAt: Number(task.created_at) || 0
                });
            });
        });

        return tasks.sort((a, b) => a.createdAt - b.createdAt);
    },

    async processLatest() {
        if (this.processing) return;
        this.processing = true;

        try {
            do {
                this.needsScan = false;
                const tasks = this.collectPendingTasks(this.latestData);
                for (const item of tasks) {
                    await this.processOne(item);
                }
            } while (this.needsScan);
        } catch (error) {
            console.error('自助赠送任务处理失败：', error);
        } finally {
            this.processing = false;
        }
    },

    // 任务抢占：按文档真实 _id 原子条件更新，保证只改这一条券文档的这个任务
    async claimTask(docId, taskId) {
        const now = Date.now();
        try {
            const res = await window.SjkModule.updateWhere(
                'coupons',
                docId,
                { tasks: { [taskId]: { status: 'processing', processing_at: now, updated_at: now } } },
                'tasks.' + taskId + '.status',
                'pending'
            );
            return !!(res && res.changed);
        } catch (error) {
            console.warn('[自助领取] 抢占任务失败:', error?.message || error);
            return false;
        }
    },

    // 解析 giveAll 的业务赠送结果：接口 success=true 仅代表请求跑完，业务成败看 data（successCount/failedCount）
    // 实测存在“0 成功 1 失败（该操作需要登录/本月额度已用完）”但外层 success:true 的返回，不能标 done。
    resolveGiftOutcome(result) {
        const fallbackMsg = String(result?.message || '').trim();
        if (!result || result.success === false) {
            return { done: false, error: fallbackMsg || '赠送失败。' };
        }

        const data = result.data && typeof result.data === 'object' ? result.data : null;
        if (data) {
            const okList = Array.isArray(data.success) ? data.success : null;
            const okCount = data.successCount != null ? Number(data.successCount) : (okList ? okList.length : null);
            let failCount = data.failedCount != null ? Number(data.failedCount) : null;
            const failMap = (data.failed && typeof data.failed === 'object') ? data.failed : null;
            if (failCount === null && failMap) {
                failCount = Object.values(failMap).reduce((sum, items) => sum + (Array.isArray(items) ? items.length : 0), 0);
            }

            if (okCount !== null || failCount !== null) {
                const okNum = Number(okCount) || 0;
                if (okNum > 0) {
                    // 全部/部分成功均为终态，部分失败明细保留在 result 中供反馈端展示
                    return { done: true, error: '' };
                }
                const reasons = failMap
                    ? Object.entries(failMap)
                        .filter(([, items]) => Array.isArray(items) && items.length > 0)
                        .map(([reason, items]) => reason)
                        .filter(Boolean)
                    : [];
                const errorText = (reasons.length > 0 ? reasons.join('；') : '') || fallbackMsg || '赠送未成功（0 家成功）。';
                return { done: false, error: errorText };
            }
        }

        return { done: true, error: '' };
    },

    // 核验当前登录凭证所属商家与任务归属商家一致；不一致返回 null（宁可中止也绝不拿错商家凭证发券）
    async getVerifiedCredentials(expectedProviderId) {
        try {
            const credentials = window.YhquanGongju?.getCredentials
                ? await window.YhquanGongju.getCredentials()
                : null;
            if (!credentials) return null;
            const credPid = String(credentials.provider_id ?? credentials.providerId ?? '').trim();
            return credPid && credPid === String(expectedProviderId) ? credentials : null;
        } catch (error) {
            return null;
        }
    },

    async processOne(item) {
        if (!window.SjkModule || !item?.docId) return;
        const docId = item.docId;
        const expectedProviderId = String(item.providerId || this.providerId || '');
        if (!expectedProviderId || String(this.providerId) !== expectedProviderId) return;

        const claimed = await this.claimTask(docId, item.taskId);
        if (!claimed) return;

        const task = item.task || {};
        const inputText = String(task.input_text || '').trim();
        const parseMode = String(task.parse_mode || 'auto').trim() || 'auto';

        if (!inputText) {
            await this.finishTask(docId, item.taskId, false, null, '赠送目标为空。');
            await this.cleanupOldTasks(docId);
            return;
        }

        // 凭证归属强校验：抢占后再次核对实时凭证属于该券归属商家，否则安全中止不执行
        const verifiedCredentials = await this.getVerifiedCredentials(expectedProviderId);
        if (!verifiedCredentials || String(this.providerId) !== expectedProviderId) {
            await this.finishTask(docId, item.taskId, false, null, '商家登录凭证与券归属商家不一致或账号已切换，已安全中止（未执行发券）。');
            await this.cleanupOldTasks(docId);
            return;
        }

        const coupon = {
            id: item.couponId,
            name: item.couponName
        };

        try {
            const result = await this.callGiftApi(coupon, inputText, 1, parseMode, verifiedCredentials);
            const outcome = this.resolveGiftOutcome(result);
            await this.finishTask(docId, item.taskId, outcome.done, result, outcome.error);
        } catch (error) {
            await this.finishTask(docId, item.taskId, false, null, error?.message || '赠送失败。');
        } finally {
            await this.cleanupOldTasks(docId);
        }
    },

    async callGiftApi(coupon, inputText, amount, parseMode, verifiedCredentials = null) {
        if (window.YhquanBackgroundRuntime?.callGiveAllAPI) {
            return window.YhquanBackgroundRuntime.callGiveAllAPI(coupon, inputText, amount, parseMode, verifiedCredentials);
        }

        if (window.ZsYewu?.callGiveAllAPI) {
            const giftContext = Object.create(window.ZsYewu);
            giftContext.currentCoupon = coupon;
            return window.ZsYewu.callGiveAllAPI.call(giftContext, inputText, amount, parseMode, verifiedCredentials);
        }

        throw new Error('赠券服务未就绪。');
    },

    // 原子子键回写：json_patch 仅合并本 taskId 子树（不覆盖同文档其它并发任务），且要求当前仍为 processing 防冲掉他人终态
    async finishTask(docId, taskId, success, result, errorMessage) {
        if (!docId || !window.SjkModule) return;
        const taskPatch = {
            status: success ? 'done' : 'failed',
            error: errorMessage || '',
            updated_at: Date.now()
        };
        if (result) taskPatch.result = result;
        try {
            await window.SjkModule.updateWhere(
                'coupons',
                docId,
                { tasks: { [taskId]: taskPatch } },
                'tasks.' + taskId + '.status',
                'processing'
            );
        } catch (error) {
            console.warn('[自助赠送] 结果原子回写失败:', error?.message || error);
        }
    },

    // 原子子键删除：Merge Patch null 仅删除指定旧终态任务键，绝不影响并发新写入的任务
    async cleanupOldTasks(docId) {
        if (!docId || !window.SjkModule) return;
        const doc = await window.SjkModule.get('coupons', docId);
        const taskMap = doc?.tasks;
        if (!taskMap || typeof taskMap !== 'object' || doc.provider_id == null) return;

        const list = Object.entries(taskMap)
            .map(([id, task]) => ({
                id,
                status: task?.status || '',
                ts: Number(task?.updated_at || task?.created_at) || 0
            }))
            .sort((a, b) => a.ts - b.ts);

        const overflow = list.length - this.maxTaskRecords;
        if (overflow <= 0) return;

        const removable = list.filter(item => item.status === 'done' || item.status === 'failed');
        const toDelete = removable.slice(0, overflow);
        if (toDelete.length === 0) return;

        const tasksPatch = {};
        toDelete.forEach(item => { tasksPatch[item.id] = null; });
        try {
            await window.SjkModule.updateWhere(
                'coupons',
                docId,
                { tasks: tasksPatch },
                'provider_id',
                doc.provider_id
            );
        } catch (error) {
            console.warn('[自助赠送] 旧任务清理失败:', error?.message || error);
        }
    }
};

window.ZsZizhuYewu = ZsZizhuYewu;
