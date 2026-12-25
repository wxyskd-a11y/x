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

function normalizeActiveIds(activeDraftIdeaIds) {
  if (!activeDraftIdeaIds) {
    return new Set();
  }
  if (activeDraftIdeaIds instanceof Set) {
    return activeDraftIdeaIds;
  }
  if (Array.isArray(activeDraftIdeaIds)) {
    return new Set(activeDraftIdeaIds);
  }
  return new Set();
}

function selectNextIdeaDetailed(ideas, settings = {}, now = new Date(), options = {}) {
  if (settings && settings.emergency_stop === true) {
    return {
      selection: null,
      skipReason: 'emergency_stop',
      message: '已开启 emergency_stop 紧急停止开关，跳过本次调度',
    };
  }

  if (!Array.isArray(ideas) || ideas.length === 0) {
    return {
      selection: null,
      skipReason: 'empty_ideas',
      message: '观点库为空，无可用素材',
    };
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const dailyPostLimit = Number.isFinite(settings.daily_post_limit)
    ? settings.daily_post_limit
    : 5;
  if (Number.isFinite(options.dailyPostCount) && options.dailyPostCount >= dailyPostLimit) {
    return {
      selection: null,
      skipReason: 'daily_limit_reached',
      message: `今日已达发布上限（${options.dailyPostCount}/${dailyPostLimit}），跳过本次调度`,
    };
  }

  const minIntervalMinutes = Number.isFinite(settings.min_interval_minutes)
    ? settings.min_interval_minutes
    : 150;
  if (options.lastPublishedAt) {
    const lastMs = new Date(options.lastPublishedAt).getTime();
    if (Number.isFinite(lastMs) && nowMs - lastMs < minIntervalMinutes * 60 * 1000) {
      return {
        selection: null,
        skipReason: 'min_interval_not_met',
        message: `距离上次发布未满最小间隔（${minIntervalMinutes} 分钟），跳过本次调度`,
      };
    }
  }

  const defaultCooldownHours = Number.isFinite(settings.default_cooldown_hours)
    ? settings.default_cooldown_hours
    : 168;
  const defaultMaxRecycles = Number.isFinite(settings.default_max_recycles)
    ? settings.default_max_recycles
    : 3;
  const activeDraftIds = normalizeActiveIds(options.activeDraftIdeaIds);

  const indexed = ideas.map((item, index) => ({ item, index }));

  // 优先级 1：非空 pending 按 priority 升序，同级按录入顺序，跳过已有待审/已批准稿
  const pendingCandidates = indexed
    .filter(({ item }) => {
      if (!item || item.status !== 'pending' || !isNonEmptyIdea(item)) {
        return false;
      }
      if (activeDraftIds.has(item.id)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const pDiff = getPriorityValue(a.item) - getPriorityValue(b.item);
      if (pDiff !== 0) {
        return pDiff;
      }
      return a.index - b.index;
    });

  if (pendingCandidates.length > 0) {
    const selected = pendingCandidates[0].item;
    const postCount = Number.isFinite(selected.post_count) ? selected.post_count : 0;
    return {
      selection: {
        idea: selected,
        mode: 'new',
        angle: selected.style || selected.category || '观点',
        round: postCount + 1,
      },
      skipReason: null,
      message: null,
    };
  }

  // 优先级 2：忙时捞取 posted、allow_recycle !== false、未达上限、冷却已满、无在审稿
  let skippedByActiveDraft = 0;
  let skippedByCooldown = 0;
  let skippedByRecycleDisabled = 0;

  const recycleCandidates = indexed
    .filter(({ item }) => {
      if (!item || item.status !== 'posted' || !isNonEmptyIdea(item)) {
        return false;
      }
      if (item.allow_recycle === false) {
        skippedByRecycleDisabled += 1;
        return false;
      }
      if (activeDraftIds.has(item.id)) {
        skippedByActiveDraft += 1;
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
      if (elapsedMs < cooldownHours * 3600 * 1000) {
        skippedByCooldown += 1;
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const starredDiff = (b.item.starred === true ? 1 : 0) - (a.item.starred === true ? 1 : 0);
      if (starredDiff !== 0) {
        return starredDiff;
      }
      const timeDiff =
        new Date(a.item.last_posted_at).getTime() - new Date(b.item.last_posted_at).getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return a.index - b.index;
    });

  if (recycleCandidates.length > 0) {
    const selected = recycleCandidates[0].item;
    const historyLen = Array.isArray(selected.history) ? selected.history.length : 0;
    const postCount = Number.isFinite(selected.post_count) ? selected.post_count : 0;
    const angle = RECYCLE_ANGLES[historyLen % RECYCLE_ANGLES.length];

    return {
      selection: {
        idea: selected,
        mode: 'recycle',
        angle,
        round: postCount + 1,
      },
      skipReason: null,
      message: null,
    };
  }

  let skipReason = 'no_eligible_idea';
  let message = '当前无待发布新观点或已满冷却期的老观点';
  if (skippedByActiveDraft > 0 && skippedByCooldown === 0) {
    skipReason = 'all_have_active_drafts';
    message = '符合条件的观点均已有待审或已批准草稿，请先完成审稿';
  } else if (skippedByCooldown > 0) {
    skipReason = 'all_in_cooldown';
    message = `无可用新观点，且 ${skippedByCooldown} 条已发观点尚在冷却期内`;
  } else if (skippedByRecycleDisabled > 0) {
    skipReason = 'recycle_disabled';
    message = '已发观点均关闭复用（allow_recycle=false），无可深化素材';
  }

  return {
    selection: null,
    skipReason,
    message,
  };
}

function selectNextIdea(ideas, settings = {}, now = new Date(), options = {}) {
  return selectNextIdeaDetailed(ideas, settings, now, options).selection;
}

module.exports = {
  RECYCLE_ANGLES,
  selectNextIdea,
  selectNextIdeaDetailed,
};
