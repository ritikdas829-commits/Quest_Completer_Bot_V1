export class Quest {
    #data;

    constructor(data = {}) {
        this.#data = data ?? {};
    }

    static create(data) {
        return new Quest(data);
    }

    get id() { return this.#data?.id; }
    get config() { return this.#data?.config ?? {}; }
    get userStatus() { return this.#data?.user_status ?? null; }
    get targetedContent() { return this.#data?.targeted_content; }
    get preview() { return this.#data?.preview; }

    isExpired(reference = new Date()) {
        const exp = this.#data?.config?.expires_at;
        if (!exp) return false;
        const expMs = new Date(exp).getTime();
        if (Number.isNaN(expMs)) return false;
        const refMs = reference instanceof Date ? reference.getTime() : new Date(reference).getTime();
        return refMs > expMs;
    }

    isCompleted() {
        return Boolean(this.userStatus?.completed_at);
    }

    isEnrolledQuest() {
        return Boolean(this.userStatus?.enrolled_at);
    }

    hasClaimedRewards() {
        return Boolean(this.userStatus?.claimed_at);
    }

    updateUserStatus(userStatus) {
        if (!userStatus || typeof userStatus !== 'object') return;
        this.#data.user_status = {
            ...(this.#data.user_status ?? {}),
            ...userStatus,
        };
    }
}
