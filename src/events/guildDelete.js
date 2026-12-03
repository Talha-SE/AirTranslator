const Server = require('../models/Server');
const STTSettings = require('../models/STTSettings');
const VoiceCallTranslation = require('../models/VoiceCallTranslation');
const PendingTranslation = require('../models/PendingTranslation');
const PremiumRequest = require('../models/PremiumRequest');
const Payment = require('../models/Payment');

/**
 * Handles bot removal from a Discord server (guildDelete).
 * Deletes all server-scoped database records and terminates any active
 * premium subscription slot tied to the removed server.
 * Note: Skips unavailable guilds (Discord outage) so live data is never wiped falsely.
 */
module.exports = async (guild, client = null) => {
    try {
        if (!guild?.id || guild.available === false) {
            return;
        }

        const activeClient = client || guild.client || global.discordClient || null;
        const guildId = String(guild.id);
        console.log(`🗑️ [GuildDelete] Bot removed from server ${guild.name || 'Unknown'} (${guildId}). Cleaning up database records...`);

        // 1. Stop any active voice/live translation sessions
        try {
            const voiceCallTranslationService = require('../services/voiceCallTranslationService');
            if (voiceCallTranslationService?.isTranslationActive?.(guildId)) {
                await voiceCallTranslationService.stopTranslation(guildId, activeClient).catch(() => {});
            }
        } catch {}
        try {
            const liveTranslateService = require('../services/liveTranslateService');
            if (liveTranslateService?.isTranslationActive?.(guildId)) {
                await liveTranslateService.stopTranslation(guildId, activeClient).catch(() => {});
            }
        } catch {}

        // 2. Delete all server-scoped configuration & queue records
        await Promise.all([
            Server.deleteOne({ serverId: guildId }),
            STTSettings.deleteMany({ guildId }),
            VoiceCallTranslation.deleteMany({ guildId }),
            PendingTranslation.deleteMany({ $or: [{ serverId: guildId }, { guildId }] }),
            PremiumRequest.deleteMany({ serverId: guildId })
        ]);

        // 3. End/remove this server from any active or cancelled Gumroad/Premium Payment records
        const matchingPayments = await Payment.find({
            discordServerId: { $regex: `(^|[\\s,])${guildId}([\\s,]|$)` }
        });

        for (const payment of matchingPayments) {
            const remainingServers = String(payment.discordServerId || '')
                .split(/[\s,]+/)
                .map(id => id.trim())
                .filter(id => /^\d{17,20}$/.test(id) && id !== guildId);

            if (remainingServers.length === 0) {
                payment.discordServerId = '';
                payment.discordServerName = `Removed (${guildId})`;
                if (payment.status === 'active' || payment.status === 'cancelled') {
                    payment.status = 'expired';
                }
                payment.notes = `${payment.notes ? payment.notes + ' | ' : ''}Ended automatically on bot removal from ${guildId} at ${new Date().toISOString()}`;
                await payment.save();
            } else {
                payment.discordServerId = remainingServers.join(', ');
                payment.discordServerName = remainingServers.join(', ');
                payment.notes = `${payment.notes ? payment.notes + ' | ' : ''}Removed server ${guildId} on bot removal at ${new Date().toISOString()}`;
                await payment.save();
            }
        }

        console.log(`✅ [GuildDelete] Cleaned up all database records and ended premium for server ${guildId}`);
    } catch (error) {
        console.error(`❌ [GuildDelete] Error cleaning up server ${guild?.id}:`, error);
    }
};
