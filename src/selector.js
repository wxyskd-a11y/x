'use strict';

const RECYCLE_ANGLES = [
  '拆解具体实操步骤',
  '补充底层原因与避坑细节',
  '整理成可直接照抄的检查清单',
  '换一个反常识痛点开头深挖',
  '结合具体开发场景写复盘细节',
];

function isNonEmptyIdea(item) {
  return Boolean(item && typeof item.idea === 'string' && item.idea.trim().length > 0);
}

function getPriorityValue(item) {
  return Number.isFinite(item && item.priority) ? item.priority : Number.MAX_SAFE_INTEGER;
}

function selectNextIdea(ideas, settings = {}, now = new Date()) {
  if (!Array.isArray(ideas) || ideas.length === 0) {
    return null;
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const defaultCooldownHours = Number.isFinite(settings.default_cooldown_hours)
    ? settings.default_cooldown_hours
    : 48;
  const defaultMaxRecycles = Number.isFinite(settings.default_max_recycles)
    ? settings.default_max_recycles
    : 5;

  // 优先级 1：status === "pending" 且 idea 非空，按 priority 升序
  const pendingCandidates = ideas
    .filter((item) => item && item.status === 'pending' && isNonEmptyIdea(item))
    .sort((a, b) => getPriorityValue(a) - getPriorityValue(b));

  if (pendingCandidates.length > 0) {
    const selected = pendingCandidates[0];
    const postCount = Number.isFinite(selected.post_count) ? selected.post_count : 0;
    return {
      idea: selected,
      mode: 'new',
      angle: selected.style || '观点',
      round: postCount + 1,
    };
  }

  // 优先级 2：忙时捞取 status === "posted" 且冷却满 cooldown_hours、未达上限的老观点
  const recycleCandidates = ideas
    .filter((item) => {
      if (!item || item.status !== 'posted' || !isNonEmptyIdea(item)) {
        return false;
      }
      const postCount = Number.isFinite(item.post_count) ? item.post_count : 0;
      const maxRecycles = Number.isFinite(item.max_recycles)
        ? item.max_recycles
        : defaultMaxRecycles;
      if (postCount >= maxRecycles) {
        return false;
      }
      if (!item.last_posted_at) {
        return false;
      }
      const lastPostedMs = new Date(item.last_posted_at).getTime();
      if (!Number.isFinite(lastPostedMs)) {
        return false;
      }
      const cooldownHours = Number.isFinite(item.cooldown_hours)
        ? item.cooldown_hours
        : defaultCooldownHours;
      const elapsedMs = nowMs - lastPostedMs;
      return elapsedMs >= cooldownHours * 3600 * 1000;
    })
    .sort((a, b) => {
      const starredDiff = (b.starred === true ? 1 : 0) - (a.starred === true ? 1 : 0);
      if (starredDiff !== 0) {
        return starredDiff;
      }
      const timeDiff = new Date(a.last_posted_at).getTime() - new Date(b.last_posted_at).getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return getPriorityValue(a) - getPriorityValue(b);
    });

  if (recycleCandidates.length > 0) {
    const selected = recycleCandidates[0];
    const historyLen = Array.isArray(selected.history) ? selected.history.length : 0;
    const postCount = Number.isFinite(selected.post_count) ? selected.post_count : 0;
    const angle = RECYCLE_ANGLES[historyLen % RECYCLE_ANGLES.length];

    return {
      idea: selected,
      mode: 'recycle',
      angle,
      round: postCount + 1,
    };
  }

  return null;
}

module.exports = {
  RECYCLE_ANGLES,
  selectNextIdea,
};
