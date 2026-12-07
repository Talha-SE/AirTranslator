const VoiceCallTranslation = require('../models/VoiceCallTranslation');

const FREE_MONTHLY_LIMIT_MINUTES = 30;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Compute current 30-day free quota state for a server's VoiceCallTranslation doc.
 * Resets automatically once 30 days have passed since `monthlyResetAt`.
 *
 * @param {Object|null} settings
 * @returns {{ minutesUsed: number, limitMinutes: number, remainingMinutes: number, resetAt: Date|null, needsReset: boolean }}
 */
function getMonthlyUsageState(settings) {
  const now = Date.now();
  const hasResetAt = Boolean(settings?.monthlyResetAt);
  const resetTime = hasResetAt ? new Date(settings.monthlyResetAt).getTime() : null;
  const isExpired = hasResetAt && !Number.isNaN(resetTime) && now >= resetTime;

  if (!hasResetAt || isExpired) {
    return {
      minutesUsed: 0,
      limitMinutes: FREE_MONTHLY_LIMIT_MINUTES,
      remainingMinutes: FREE_MONTHLY_LIMIT_MINUTES,
      resetAt: isExpired ? new Date(now + THIRTY_DAYS_MS) : null,
      needsReset: isExpired,
    };
  }

  const used = Math.max(0, Number(settings?.monthlyMinutesUsed || 0));
  return {
    minutesUsed: Math.min(FREE_MONTHLY_LIMIT_MINUTES, used),
    limitMinutes: FREE_MONTHLY_LIMIT_MINUTES,
    remainingMinutes: Math.max(0, FREE_MONTHLY_LIMIT_MINUTES - used),
    resetAt: new Date(resetTime),
    needsReset: false,
  };
}

/**
 * Persist a 30-day reset if the previous 30-day window has expired.
 */
async function ensureResetIfExpired(guildId, settings) {
  const state = getMonthlyUsageState(settings);
  if (state.needsReset) {
    await VoiceCallTranslation.findOneAndUpdate(
      { guildId },
      { monthlyMinutesUsed: 0, monthlyResetAt: state.resetAt }
    ).catch(() => {});
  }
  return state;
}

/**
 * Record elapsed minutes against a free server's 30-day quota.
 * Starts a fresh 30-day window if none exists or the previous one expired.
 */
async function recordMonthlyUsage(guildId, elapsedMinutes) {
  if (!guildId || !elapsedMinutes || elapsedMinutes <= 0) return;
  try {
    const now = Date.now();
    const doc = await VoiceCallTranslation.findOne({ guildId }).lean();
    const resetTime = doc?.monthlyResetAt ? new Date(doc.monthlyResetAt).getTime() : null;

    if (!resetTime || Number.isNaN(resetTime) || now >= resetTime) {
      await VoiceCallTranslation.findOneAndUpdate(
        { guildId },
        {
          $set: {
            monthlyMinutesUsed: Math.min(FREE_MONTHLY_LIMIT_MINUTES, elapsedMinutes),
            monthlyResetAt: new Date(now + THIRTY_DAYS_MS),
          },
        },
        { upsert: true }
      );
    } else {
      const nextUsed = Math.min(FREE_MONTHLY_LIMIT_MINUTES, Number(doc?.monthlyMinutesUsed || 0) + elapsedMinutes);
      await VoiceCallTranslation.findOneAndUpdate(
        { guildId },
        { $set: { monthlyMinutesUsed: nextUsed } }
      );
    }
  } catch (e) {
    console.error('Failed to record monthly VCT usage:', e);
  }
}

module.exports = {
  FREE_MONTHLY_LIMIT_MINUTES,
  THIRTY_DAYS_MS,
  getMonthlyUsageState,
  ensureResetIfExpired,
  recordMonthlyUsage,
};
