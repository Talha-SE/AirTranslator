const mongoose = require('mongoose');
const Server = require('../models/Server');
const MonetizationSettings = require('../models/MonetizationSettings');
const VoteCooldown = require('../models/VoteCooldown');
const VoteEvent = require('../models/VoteEvent');
const PersonalTranslation = require('../models/PersonalTranslation');
const PremiumRequest = require('../models/PremiumRequest');
const Feedback = require('../models/Feedback');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const DEFAULT_FREE_TRANSLATION_LIMIT = 100;

const getDefaultFreeTranslationLimit = async () => {
    try {
        const settings = await MonetizationSettings.findOne({ settingsId: 'global' }).lean();
        return settings?.defaultFreeTranslationLimit || DEFAULT_FREE_TRANSLATION_LIMIT;
    } catch {
        return DEFAULT_FREE_TRANSLATION_LIMIT;
    }
};

const connectDB = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('MongoDB connected');

        // Ensure indexes are correct and remove legacy problematic ones
        try {
            // Drop a legacy unique index on setups.setupId if it exists (causes dup key on null)
            const indexes = await mongoose.connection.db.collection('servers').indexes();
            const legacy = indexes.find(idx => idx.name === 'setups.setupId_1' || (idx.key && idx.key['setups.setupId'] === 1 && !idx.partialFilterExpression));
            if (legacy) {
                await mongoose.connection.db.collection('servers').dropIndex(legacy.name);
                console.log(`Dropped legacy index: ${legacy.name}`);
            }
        } catch (idxErr) {
            // Non-fatal
            console.warn('Index maintenance warning:', idxErr.message || idxErr);
        }

        // Drop old userId_1 unique index from votecooldowns that causes duplicate key errors
        try {
            const voteCooldownIndexes = await mongoose.connection.db.collection('votecooldowns').indexes();
            const oldUserIdIndex = voteCooldownIndexes.find(idx => idx.name === 'userId_1' && idx.unique === true);
            if (oldUserIdIndex) {
                await mongoose.connection.db.collection('votecooldowns').dropIndex('userId_1');
                console.log('Dropped old unique userId_1 index from votecooldowns');
            }
        } catch (idxErr) {
            // Non-fatal - index might not exist
            console.warn('VoteCooldown index cleanup warning:', idxErr.message || idxErr);
        }

        // Align collection indexes with Mongoose schema (will create missing and remove extraneous)
        try {
            await require('../models/Server').syncIndexes();
            console.log('Server indexes synced');
        } catch (syncErr) {
            console.warn('Server index sync warning:', syncErr.message || syncErr);
        }

        // Sync VoteCooldown indexes
        try {
            await require('../models/VoteCooldown').syncIndexes();
            console.log('VoteCooldown indexes synced');
        } catch (syncErr) {
            console.warn('VoteCooldown index sync warning:', syncErr.message || syncErr);
        }

        // Sync VoteEvent indexes (includes TTL index for 24h auto-deletion)
        try {
            await require('../models/VoteEvent').syncIndexes();
            console.log('VoteEvent indexes synced (24h TTL active)');
        } catch (syncErr) {
            console.warn('VoteEvent index sync warning:', syncErr.message || syncErr);
        }

        // Sync Feedback indexes
        try {
            await require('../models/Feedback').syncIndexes();
            console.log('Feedback indexes synced');
        } catch (syncErr) {
            console.warn('Feedback index sync warning:', syncErr.message || syncErr);
        }
    } catch (error) {
        console.error('MongoDB connection error:', error);
        process.exit(1);
    }
};

/**
 * Get user vote cooldown for a specific server and source
 * @param {String} userId - The Discord user ID
 * @param {String} serverId - The Discord server ID
 * @param {String} source - The vote source ('topgg' or 'official')
 * @returns {Promise<Object|null>} - The cooldown document or null
 */
const getUserVoteCooldown = async (userId, serverId, source = 'topgg') => {
    try {
        if (!serverId) {
            console.warn('⚠️ getUserVoteCooldown called without serverId');
            return null;
        }
        
        // Try to find cooldown with serverId (new schema)
        let cooldown = await VoteCooldown.findOne({ userId, serverId, source }).lean();
        
        // Fallback: Check for old records without serverId (migration support)
        if (!cooldown) {
            const oldCooldown = await VoteCooldown.findOne({ userId, source, serverId: { $exists: false } }).lean();
            if (oldCooldown) {
                console.log(`🔄 Found old cooldown record for user ${userId}, migrating to new schema with serverId ${serverId}`);
                // Migrate old record to new schema
                await VoteCooldown.deleteOne({ _id: oldCooldown._id });
                cooldown = await VoteCooldown.create({
                    userId,
                    serverId,
                    source,
                    lastRewardedAt: oldCooldown.lastRewardedAt
                });
            }
        }
        
        return cooldown;
    } catch (error) {
        console.error('Error getting user vote cooldown:', error);
        return null;
    }
};

/**
 * Upsert a user's vote cooldown timestamp for a specific server and source
 * @param {String} userId - The Discord user ID
 * @param {String} serverId - The Discord server ID
 * @param {Date} lastRewardedAt - The timestamp to set
 * @param {String} source - The vote source ('topgg' or 'official')
 * @returns {Promise<Object>} - The upserted cooldown document
 */
const upsertUserVoteCooldown = async (userId, serverId, lastRewardedAt, source = 'topgg') => {
    try {
        if (!serverId) {
            throw new Error('serverId is required for upsertUserVoteCooldown');
        }
        return await VoteCooldown.findOneAndUpdate(
            { userId, serverId, source },
            { $set: { lastRewardedAt, serverId } },
            { new: true, upsert: true }
        );
    } catch (error) {
        console.error('Error upserting user vote cooldown:', error);
        throw error;
    }
};

/**
 * Delete a user's vote cooldown for a specific server and source
 * @param {String} userId - The Discord user ID
 * @param {String} serverId - The Discord server ID (optional, if not provided deletes all for user+source)
 * @param {String} source - The vote source
 * @returns {Promise<void>}
 */
const deleteUserVoteCooldown = async (userId, serverId = null, source = 'topgg') => {
    try {
        if (serverId) {
            await VoteCooldown.deleteOne({ userId, serverId, source });
        } else {
            // Fallback: delete by userId and source only (for cleanup)
            await VoteCooldown.deleteOne({ userId, source });
        }
    } catch (error) {
        console.error('Error deleting user vote cooldown:', error);
    }
};

/**
 * Cleanup expired cooldowns older than provided hours
 * @param {number} hours - Hours threshold
 * @returns {Promise<number>} - Number of deleted docs
 */
const cleanupExpiredVoteCooldowns = async (hours = 12) => {
    try {
        const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
        const res = await VoteCooldown.deleteMany({ lastRewardedAt: { $lt: cutoff } });
        return res.deletedCount || 0;
    } catch (error) {
        console.error('Error cleaning up expired vote cooldowns:', error);
        return 0;
    }
};

/**
 * Cleanup old vote events older than 24 hours (backup to TTL index)
 * @param {number} hours - Hours threshold (default 24)
 * @returns {Promise<number>} - Number of deleted docs
 */
const cleanupOldVoteEvents = async (hours = 24) => {
    try {
        const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
        const res = await VoteEvent.deleteMany({ timestamp: { $lt: cutoff } });
        return res.deletedCount || 0;
    } catch (error) {
        console.error('Error cleaning up old vote events:', error);
        return 0;
    }
};

/**
 * Save a vote event to the database
 * @param {Object} voteData - Vote event data
 * @returns {Promise<Object>} - The saved vote event
 */
const saveVoteEvent = async (voteData) => {
    try {
        const voteEvent = new VoteEvent(voteData);
        return await voteEvent.save();
    } catch (error) {
        console.error('Error saving vote event:', error);
        throw error;
    }
};

/**
 * Get vote statistics from database
 * @returns {Promise<Object>} - Vote statistics
 */
const getVoteStats = async () => {
    try {
        const totalVoteClicks = await VoteEvent.countDocuments();
        const totalCreditsGranted = await VoteEvent.aggregate([
            { $group: { _id: null, total: { $sum: '$creditsGranted' } } }
        ]);
        
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayVotes = await VoteEvent.countDocuments({ 
            timestamp: { $gte: today } 
        });

        return {
            totalVoteClicks,
            totalCreditsGranted: totalCreditsGranted[0]?.total || 0,
            todayVotes
        };
    } catch (error) {
        console.error('Error getting vote stats:', error);
        return {
            totalVoteClicks: 0,
            totalCreditsGranted: 0,
            todayVotes: 0
        };
    }
};

/**
 * Get total vote event count for a specific user
 * @param {string} userId - Discord user ID
 * @returns {Promise<number>} - Total vote events for this user
 */
const getVoteEventCountByUser = async (userId) => {
    try {
        return await VoteEvent.countDocuments({ userId });
    } catch (error) {
        console.error('Error counting vote events for user:', error);
        return 0;
    }
};

/**
 * Get recent vote events from database
 * @param {number} limit - Number of recent votes to fetch (0 for all)
 * @param {number} hours - Number of hours to look back (default 24)
 * @returns {Promise<Array>} - Array of recent vote events
 */
const getRecentVoteEvents = async (limit = 20, hours = 24) => {
    try {
        const query = {};
        
        if (hours > 0) {
            const cutoff = new Date();
            cutoff.setHours(cutoff.getHours() - hours);
            query.timestamp = { $gte: cutoff };
        }

        let dbQuery = VoteEvent.find(query).sort({ timestamp: -1 });
        
        if (limit > 0) {
            dbQuery = dbQuery.limit(limit);
        }

        return await dbQuery.lean();
    } catch (error) {
        console.error('Error getting recent vote events:', error);
        return [];
    }
};

/**
 * Delete a specific vote event by its ID
 * @param {string} voteId - The MongoDB _id of the vote event
 * @returns {Promise<boolean>} - True if a document was deleted
 */
const deleteVoteEventById = async (voteId) => {
    try {
        // Fetch the event first to know which user cooldown to clear
        const event = await VoteEvent.findById(voteId).lean();
        const res = await VoteEvent.deleteOne({ _id: voteId });
        const deleted = (res?.deletedCount || 0) > 0;

        if (deleted && event && event.userId) {
            // Only clear cooldown if this event actually granted credits
            if (typeof event.creditsGranted === 'number' && event.creditsGranted > 0) {
                try {
                    await VoteCooldown.deleteOne({ userId: event.userId });
                } catch (err) {
                    console.error('Error clearing user vote cooldown during delete:', err);
                }
            }
        }

        return deleted;
    } catch (error) {
        console.error('Error deleting vote event:', error);
        return false;
    }
};

const saveServerConfig = async (serverId, config) => {
    try {
        const defaultLimit = await getDefaultFreeTranslationLimit();
        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $set: config,
                $setOnInsert: {
                    serverUniqueId: uuidv4(),
                    serverName: config.serverName || 'Unknown Server',
                    translationCount: 0,
                    monetization: {
                        freeTranslationLimit: defaultLimit,
                        isRestricted: true,
                        isExempt: false,
                        lastReset: new Date(),
                        customLimit: null
                    }
                }
            },
            { new: true, upsert: true }
        );
        return server;
    } catch (error) {
        console.error('Error marking server as newly joined:', error);
        throw error;
    }
};

const getServerConfig = async (serverId) => {
    const server = await Server.findOne({ serverId }).lean();
    return server;
};

const deleteServerConfig = async (serverId) => {
    await Server.deleteOne({ serverId });
};

const updateServerConfig = async (serverId, config) => {
    const server = await Server.findOneAndUpdate(
        { serverId },
        { $set: config },
        { new: true }
    );
    return server;
};

const createServerSetup = async (serverId, serverName, setupName, channels, languages) => {
    try {
        let server = await Server.findOne({ serverId });
        
        if (!server) {
            // Create new server document with unique ID
            server = new Server({
                serverId,
                serverUniqueId: uuidv4(),
                serverName,
                setups: []
            });
        } else {
            // Update server name if it has changed, ensure serverUniqueId exists
            server.serverName = serverName;
            if (!server.serverUniqueId) {
                server.serverUniqueId = uuidv4();
            }
        }

        // Check if setup with same name already exists
        const existingSetup = server.setups.find(setup => setup.name === setupName);
        if (existingSetup) {
            throw new Error('SETUP_NAME_EXISTS');
        }

        // Check if an identical setup already exists
        // A setup is considered identical ONLY if it has exactly the same channels AND languages in the SAME order
        const duplicateSetup = server.setups.find(setup => 
            JSON.stringify(setup.channels) === JSON.stringify(channels) &&
            JSON.stringify(setup.languages) === JSON.stringify(languages)
        );
        
        if (duplicateSetup) {
            throw new Error('SETUP_CONFIG_EXISTS');
        }

        // Add new setup
        const newSetup = {
            setupId: uuidv4(),
            name: setupName,
            channels,
            languages
        };

        server.setups.push(newSetup);
        
        // Save the server (this will create it if it's new)
        const savedServer = await server.save();
        
        return { server: savedServer, setup: newSetup };
    } catch (error) {
        throw error;
    }
};

const getServerSetups = async (serverId) => {
    const server = await Server.findOne({ serverId }).lean();
    return server;
};

const updateServerSetup = async (serverId, setupId, setupName, channels, languages) => {
    const normalizedName = String(setupName || '').trim();

    if (!normalizedName) {
        throw new Error('INVALID_SETUP_NAME');
    }

    const normalizedChannels = Array.isArray(channels)
        ? [...new Set(channels.map(channel => String(channel || '').trim()).filter(Boolean))]
        : [];
    const normalizedLanguages = Array.isArray(languages)
        ? languages.map(language => String(language || '').trim().toLowerCase()).filter(Boolean)
        : [];

    if (normalizedChannels.length === 0) {
        throw new Error('INVALID_SETUP_CHANNELS');
    }

    if (normalizedLanguages.length === 0) {
        throw new Error('INVALID_SETUP_LANGUAGES');
    }

    const server = await Server.findOne({ serverId });

    if (!server) {
        throw new Error('SERVER_NOT_FOUND');
    }

    const setupIndex = server.setups.findIndex(setup => setup.setupId === setupId);
    if (setupIndex === -1) {
        throw new Error('SETUP_NOT_FOUND');
    }

    const duplicateName = server.setups.some((setup, idx) =>
        idx !== setupIndex && String(setup.name || '').trim().toLowerCase() === normalizedName.toLowerCase()
    );
    if (duplicateName) {
        throw new Error('SETUP_NAME_EXISTS');
    }

    const duplicateSetup = server.setups.some((setup, idx) =>
        idx !== setupIndex &&
        JSON.stringify(setup.channels || []) === JSON.stringify(normalizedChannels) &&
        JSON.stringify(setup.languages || []) === JSON.stringify(normalizedLanguages)
    );
    if (duplicateSetup) {
        throw new Error('SETUP_CONFIG_EXISTS');
    }

    server.setups[setupIndex].name = normalizedName;
    server.setups[setupIndex].channels = normalizedChannels;
    server.setups[setupIndex].languages = normalizedLanguages;

    await server.save();

    return server.setups[setupIndex];
};

const deleteServerSetup = async (serverId, setupName) => {
    console.log('[DB SERVICE] deleteServerSetup called');
    console.log('[DB SERVICE] Server ID:', serverId);
    console.log('[DB SERVICE] Setup Name:', setupName);
    console.log('[DB SERVICE] Setup Name type:', typeof setupName);
    
    try {
        // First, find the server document
        const server = await Server.findOne({ serverId });
        
        if (!server) {
            console.error('[DB SERVICE] ❌ Server not found');
            throw new Error('SERVER_NOT_FOUND');
        }
        
        console.log('[DB SERVICE] Current setups count:', server.setups?.length || 0);
        if (server.setups && server.setups.length > 0) {
            console.log('[DB SERVICE] Existing setup names:', server.setups.map(s => s.name));
        }

        // Find the setup by name
        const setupIndex = server.setups.findIndex(setup => setup.name === setupName);
        
        if (setupIndex === -1) {
            console.error('[DB SERVICE] ❌ Setup not found with name:', setupName);
            throw new Error('SETUP_NOT_FOUND');
        }

        // Store setup info for logging/response
        const deletedSetup = server.setups[setupIndex];
        console.log('[DB SERVICE] Found setup to delete:', deletedSetup);
        
        // Remove the setup from the array using MongoDB's $pull operator
        const result = await Server.updateOne(
            { serverId },
            { $pull: { setups: { name: setupName } } }
        );
        
        // Log the result for debugging
        console.log('[DB SERVICE] Update result:', result);
        console.log('[DB SERVICE] Successfully deleted setup "' + setupName + '" from server ' + serverId + '. Modified count: ' + result.modifiedCount);
        
        // Check if the operation was successful
        if (result.modifiedCount === 0) {
            console.error('[DB SERVICE] ❌ DELETE_OPERATION_FAILED - no documents modified');
            throw new Error('DELETE_OPERATION_FAILED');
        }
        
        console.log('[DB SERVICE] ✅ Deletion successful');
        // Return the updated server document
        return await Server.findOne({ serverId });
    } catch (error) {
        console.error('[DB SERVICE] ❌ MongoDB deletion error for server ' + serverId + ', setup ' + setupName + ':', error);
        throw error;
    }
};

const getSetupsByChannelId = async (serverId, channelId) => {
    const server = await Server.findOne({ serverId }).lean();
    if (!server) return [];

    // Find ALL setups that include this channel
    const matchingSetups = server.setups.filter(setup => setup.channels.includes(channelId));
    return matchingSetups;
};

// Keep the original function for backward compatibility
const getSetupByChannelId = async (serverId, channelId) => {
    const setups = await getSetupsByChannelId(serverId, channelId);
    return setups.length > 0 ? setups[0] : null;
};

/**
 * Toggle tone understanding for a specific channel
 * @param {String} serverId - The Discord server ID
 * @param {String} channelId - The channel ID to toggle tone for
 * @param {Boolean} enabled - Whether tone understanding should be enabled
 * @returns {Promise<Boolean>} - True if successful, false otherwise
 */
const toggleToneUnderstanding = async (serverId, channelId, enabled) => {
    try {
        const server = await Server.findOne({ serverId });
        
        if (!server) {
            return false;
        }
        
        // Initialize toneEnabledChannels array if it doesn't exist
        if (!server.toneEnabledChannels) {
            server.toneEnabledChannels = [];
        }
        
        // Add or remove channel from the toneEnabledChannels array
        if (enabled) {
            // Add channel if not already in the list
            if (!server.toneEnabledChannels.includes(channelId)) {
                server.toneEnabledChannels.push(channelId);
            }
        } else {
            // Remove channel if it's in the list
            server.toneEnabledChannels = server.toneEnabledChannels.filter(id => id !== channelId);
        }
        
        await server.save();
        return true;
    } catch (error) {
        console.error('Error toggling tone understanding:', error);
        return false;
    }
};

/**
 * Check if tone understanding is enabled for a channel
 * @param {String} serverId - The Discord server ID
 * @param {String} channelId - The channel ID to check
 * @returns {Promise<Boolean>} - True if tone is enabled, false otherwise
 */
const getToneSettings = async (serverId, channelId) => {
    try {
        const server = await Server.findOne({ serverId });
        
        if (!server || !server.toneEnabledChannels) {
            return false;
        }
        
        return server.toneEnabledChannels.includes(channelId);
    } catch (error) {
        console.error('Error getting tone settings:', error);
        return false;
    }
};

/**
 * Get monetization settings
 * @returns {Promise<Object>} - The monetization settings
 */
const getMonetizationSettings = async () => {
    try {
        const settings = await MonetizationSettings.findOne({ settingsId: 'global' });
        return settings;
    } catch (error) {
        console.error('Error getting monetization settings:', error);
        return null;
    }
};

/**
 * Save monetization settings
 * @param {Object} settings - The settings to save
 * @returns {Promise<Object>} - The saved settings
 */
const saveMonetizationSettings = async (settings) => {
    try {
        const savedSettings = await MonetizationSettings.findOneAndUpdate(
            { settingsId: 'global' },
            settings,
            { new: true, upsert: true }
        );
        return savedSettings;
    } catch (error) {
        console.error('Error saving monetization settings:', error);
        throw error;
    }
};

/**
 * Get feedback settings
 * @returns {Promise<Object>} - Feedback settings
 */
const getFeedbackSettings = async () => {
    try {
        const settings = await MonetizationSettings.findOne({ settingsId: 'global' }).lean();
        return {
            feedbackCollectionEnabled: settings?.feedbackCollectionEnabled !== false
        };
    } catch (error) {
        console.error('Error getting feedback settings:', error);
        return { feedbackCollectionEnabled: true };
    }
};

/**
 * Update feedback collection toggle
 * @param {boolean} enabled
 * @returns {Promise<Object>} updated settings
 */
const setFeedbackCollectionEnabled = async (enabled) => {
    try {
        const doc = await MonetizationSettings.findOneAndUpdate(
            { settingsId: 'global' },
            { $set: { feedbackCollectionEnabled: !!enabled } },
            { new: true, upsert: true }
        ).lean();

        return {
            feedbackCollectionEnabled: doc?.feedbackCollectionEnabled !== false
        };
    } catch (error) {
        console.error('Error updating feedback settings:', error);
        throw error;
    }
};

/**
 * Check if a user has already submitted dashboard feedback
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
const hasSubmittedFeedback = async (userId) => {
    try {
        if (!userId) return false;
        const exists = await Feedback.exists({ userId: String(userId) });
        return !!exists;
    } catch (error) {
        console.error('Error checking feedback status:', error);
        return false;
    }
};

/**
 * Save dashboard feedback (one per user)
 * @param {Object} payload
 * @returns {Promise<Object>}
 */
const createUserFeedback = async (payload) => {
    try {
        const userId = String(payload?.userId || '');
        if (!userId) {
            throw new Error('userId is required');
        }

        const existing = await Feedback.findOne({ userId }).lean();
        if (existing) {
            const error = new Error('FEEDBACK_ALREADY_SUBMITTED');
            error.code = 'FEEDBACK_ALREADY_SUBMITTED';
            throw error;
        }

        const doc = await Feedback.create({
            userId,
            username: payload.username || null,
            globalName: payload.globalName || null,
            avatar: payload.avatar || null,
            answers: payload.answers,
            meta: {
                locale: payload.meta?.locale || null,
                userAgent: payload.meta?.userAgent || null
            }
        });

        return doc.toObject();
    } catch (error) {
        throw error;
    }
};

/**
 * Get feedback entries for admin dashboard
 * @param {number} limit
 * @returns {Promise<Array>}
 */
const getRecentFeedback = async (limit = 200) => {
    try {
        const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
        return await Feedback.find({
            'answers.dashboardExperience': { $in: ['love_it', 'okay', 'needs_work'] },
            'answers.planType': { $in: ['free', 'paid', 'trial'] },
            'answers.usageReason': { $in: ['community', 'gaming', 'business', 'friends', 'other'] },
            'answers.recommendScore': { $in: ['yes', 'maybe', 'no'] }
        })
            .sort({ createdAt: -1 })
            .limit(safeLimit)
            .lean();
    } catch (error) {
        console.error('Error fetching feedback entries:', error);
        return [];
    }
};

/**
 * Delete feedback entries by IDs
 * @param {Array<string>} feedbackIds
 * @returns {Promise<number>}
 */
const deleteFeedbackByIds = async (feedbackIds = []) => {
    try {
        const ids = Array.isArray(feedbackIds)
            ? feedbackIds.map((id) => String(id || '').trim()).filter(Boolean)
            : [];
        if (ids.length === 0) return 0;

        const res = await Feedback.deleteMany({ _id: { $in: ids } });
        return Number(res?.deletedCount || 0);
    } catch (error) {
        console.error('Error deleting feedback entries by ids:', error);
        return 0;
    }
};

/**
 * Delete all feedback entries
 * @returns {Promise<number>}
 */
const deleteAllFeedback = async () => {
    try {
        const res = await Feedback.deleteMany({});
        return Number(res?.deletedCount || 0);
    } catch (error) {
        console.error('Error deleting all feedback entries:', error);
        return 0;
    }
};

/**
 * Get server by ID
 * @param {String} serverId - The server ID
 * @returns {Promise<Object>} - The server object
 */
const getServer = async (serverId) => {
    try {
        const server = await Server.findOne({ serverId }).lean();
        return server;
    } catch (error) {
        console.error('Error getting server:', error);
        return null;
    }
};

/**
 * Mark server as newly joined for auto campaign eligibility
 * @param {String} serverId - Discord server ID
 * @param {String} serverName - Discord server name
 * @param {Date} joinedAt - Date when bot joined server
 * @returns {Promise<Object>} - Updated server document
 */
const markServerAsNewlyJoined = async (serverId, serverName = 'Unknown Server', joinedAt = new Date()) => {
    try {
        const normalizedJoinedAt = new Date(joinedAt || new Date());
        const safeJoinedAt = Number.isNaN(normalizedJoinedAt.getTime()) ? new Date() : normalizedJoinedAt;
        const defaultLimit = await getDefaultFreeTranslationLimit();

        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $set: {
                    serverName: serverName || 'Unknown Server',
                    'campaigns.autoUnlimitedUsage.isEligible': true,
                    'campaigns.autoUnlimitedUsage.joinedAt': safeJoinedAt,
                    'campaigns.autoUnlimitedUsage.sentAt': null,
                    'campaigns.autoUnlimitedUsage.sentAtTranslationCount': null
                },
                $setOnInsert: {
                    serverUniqueId: uuidv4(),
                    translationCount: 0,
                    monetization: {
                        freeTranslationLimit: defaultLimit,
                        isRestricted: true,
                        isExempt: false,
                        lastReset: new Date(),
                        customLimit: null
                    }
                }
            },
            { new: true, upsert: true }
        );

        return server;
    } catch (error) {
        console.error('Error marking server as newly joined:', error);
        throw error;
    }
};

/**
 * Mark unlimited usage auto-offer as sent for a server
 * @param {String} serverId - Discord server ID
 * @param {Number} translationCount - Count at which message was sent
 * @returns {Promise<Object>} - Updated server document
 */
const markUnlimitedUsageOfferSent = async (serverId, translationCount = null) => {
    try {
        const safeCount = Number.isFinite(Number(translationCount))
            ? Number(translationCount)
            : null;

        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $set: {
                    'campaigns.autoUnlimitedUsage.isEligible': false,
                    'campaigns.autoUnlimitedUsage.sentAt': new Date(),
                    'campaigns.autoUnlimitedUsage.sentAtTranslationCount': safeCount
                }
            },
            { new: true }
        );

        return server;
    } catch (error) {
        console.error('Error marking unlimited usage offer as sent:', error);
        throw error;
    }
};

/**
 * Increment translation count for a server
 * @param {String} serverId - The server ID
 * @returns {Promise<Object>} - The updated server
 */
const incrementTranslationCount = async (serverId) => {
    try {
        const defaultLimit = await getDefaultFreeTranslationLimit();
        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $inc: { translationCount: 1 },
                $setOnInsert: {
                    serverUniqueId: uuidv4(),
                    serverName: 'Unknown Server',
                    monetization: {
                        freeTranslationLimit: defaultLimit,
                        isRestricted: true,
                        isExempt: false,
                        lastReset: new Date(),
                        customLimit: null
                    }
                }
            },
            { new: true, upsert: true }
        );
        return server;
    } catch (error) {
        console.error('Error incrementing translation count:', error);
        throw error;
    }
};

/**
 * Reset translation count for a server
 * @param {String} serverId - The server ID
 * @returns {Promise<Object>} - The updated server
 */
const resetTranslationCount = async (serverId) => {
    try {
        const server = await Server.findOneAndUpdate(
            { serverId },
            { $set: { translationCount: 0 } },
            { new: true }
        );
        return server;
    } catch (error) {
        console.error('Error resetting translation count:', error);
        throw error;
    }
};

/**
 * Update translation count for a server to a specific value
 * @param {String} serverId - The server ID
 * @param {Number} count - The new count value
 * @returns {Promise<Object>} - The updated server
 */
const updateServerTranslationCount = async (serverId, count) => {
    try {
        const defaultLimit = await getDefaultFreeTranslationLimit();
        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $set: { translationCount: count },
                $setOnInsert: {
                    serverUniqueId: uuidv4(),
                    serverName: 'Unknown Server',
                    monetization: {
                        freeTranslationLimit: defaultLimit,
                        isRestricted: true,
                        isExempt: false,
                        lastReset: new Date(),
                        customLimit: null
                    }
                }
            },
            { new: true, upsert: true }
        );
        return server;
    } catch (error) {
        console.error('Error updating translation count:', error);
        throw error;
    }
};

/**
 * Get all servers
 * @returns {Promise<Array>} - Array of all servers
 */
const getAllServers = async () => {
    try {
        const servers = await Server.find({}).select('serverId serverName translationCount monetization').lean();
        return servers.map(server => ({
            server_id: server.serverId,
            server_name: server.serverName,
            translation_count: server.translationCount,
            monetization: server.monetization
        }));
    } catch (error) {
        console.error('Error getting all servers:', error);
        return [];
    }
};

/**
 * Update server monetization settings
 * @param {String} serverId - The server ID
 * @param {Object} monetizationSettings - The monetization settings to update
 * @returns {Promise<Object>} - The updated server
 */
const updateServerMonetization = async (serverId, monetizationSettings) => {
    try {
        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $set: {
                    monetization: monetizationSettings
                },
                $setOnInsert: {
                    serverUniqueId: uuidv4(),
                    serverName: 'Unknown Server',
                    translationCount: 0
                }
            },
            { new: true, upsert: true }
        );
        return server;
    } catch (error) {
        console.error('Error updating server monetization:', error);
        throw error;
    }
};

/**
 * Toggle personal translation for a user
 * @param {String} userId - The Discord user ID
 * @param {Boolean} enabled - Whether personal translation should be enabled
 * @param {Array} targetLanguages - Array of target languages
 * @returns {Promise<Boolean>} - True if successful, false otherwise
 */
const togglePersonalTranslation = async (userId, enabled, targetLanguages = [], deliveryMode = null) => {
    try {
        const validDeliveryMode = (deliveryMode === 'ephemeral' || deliveryMode === 'dm') ? deliveryMode : null;
        if (enabled) {
            const update = {
                enabled: true,
                lastUsed: new Date()
            };
            if (Array.isArray(targetLanguages) && targetLanguages.length > 0) {
                update.targetLanguages = targetLanguages;
            }
            if (validDeliveryMode) {
                update.deliveryMode = validDeliveryMode;
            }
            const personalTranslation = await PersonalTranslation.findOneAndUpdate(
                { userId },
                {
                    $set: update,
                    $setOnInsert: validDeliveryMode ? {} : { deliveryMode: 'ephemeral' }
                },
                { upsert: true, new: true }
            );
            return !!personalTranslation;
        } else {
            const update = { enabled: false };
            if (validDeliveryMode) {
                update.deliveryMode = validDeliveryMode;
            }
            const result = await PersonalTranslation.findOneAndUpdate(
                { userId },
                { $set: update },
                { upsert: true, new: true }
            );
            return !!result;
        }
    } catch (error) {
        console.error('Error toggling personal translation:', error);
        return false;
    }
};

/**
 * Get personal translation settings for a user (enabled only)
 * @param {String} userId - The Discord user ID
 * @returns {Promise<Object|null>} - Personal translation settings or null
 */
const getPersonalTranslationSettings = async (userId) => {
    try {
        const settings = await PersonalTranslation.findOne({ userId, enabled: true }).lean();
        return settings;
    } catch (error) {
        console.error('Error getting personal translation settings:', error);
        return null;
    }
};

/**
 * Get full personal translation profile for a user (including when disabled)
 * @param {String} userId - The Discord user ID
 * @returns {Promise<Object|null>}
 */
const getPersonalTranslationProfile = async (userId) => {
    try {
        const settings = await PersonalTranslation.findOne({ userId }).lean();
        return settings;
    } catch (error) {
        console.error('Error getting personal translation profile:', error);
        return null;
    }
};

/**
 * Record a personal translation usage
 * @param {String} userId - The Discord user ID
 * @returns {Promise<Boolean>} - True if successful, false otherwise
 */
const recordPersonalTranslation = async (userId) => {
    try {
        const settings = await PersonalTranslation.findOne({ userId, enabled: true });
        if (settings) {
            await settings.recordTranslation();
            return true;
        }
        return false;
    } catch (error) {
        console.error('Error recording personal translation:', error);
        return false;
    }
};

/**
 * Toggle translation style (thread-based or text-based) for server or specific channel
 * @param {string} serverId - Server ID
 * @param {string} channelId - Channel ID (null for server-wide)
 * @param {boolean} isThreadBased - Whether to use thread-based translation
 * @returns {boolean} Success status
 */
const toggleTranslationStyle = async (serverId, channelId = null, isThreadBased = false) => {
    try {
        const server = await Server.findOne({ serverId });
        if (!server) {
            console.log(`Server ${serverId} not found for translation style toggle`);
            return false;
        }

        if (channelId) {
            // Channel-specific setting
            if (!server.threadStyleChannels) {
                server.threadStyleChannels = [];
            }

            if (isThreadBased) {
                // Add channel to thread style list if not already present
                if (!server.threadStyleChannels.includes(channelId)) {
                    server.threadStyleChannels.push(channelId);
                }
            } else {
                // Remove channel from thread style list
                server.threadStyleChannels = server.threadStyleChannels.filter(id => id !== channelId);
            }
        } else {
            // Server-wide setting
            server.threadStyleEnabled = isThreadBased;
        }

        await server.save();
        console.log(`Translation style updated for server ${serverId}, channel ${channelId || 'server-wide'}: ${isThreadBased ? 'thread' : 'text'}`);
        return true;
    } catch (error) {
        console.error('Error toggling translation style:', error);
        return false;
    }
};

/**
 * Check if a channel should use thread-based translation
 * @param {string} serverId - Server ID
 * @param {string} channelId - Channel ID
 * @returns {boolean} Whether to use thread-based translation
 */
const shouldUseThreadTranslation = async (serverId, channelId) => {
    try {
        const server = await Server.findOne({ serverId }).lean();
        if (!server) return false;

        // Check channel-specific setting first
        if (server.threadStyleChannels && server.threadStyleChannels.includes(channelId)) {
            return true;
        }

        // Fall back to server-wide setting
        return server.threadStyleEnabled || false;
    } catch (error) {
        console.error('Error checking thread translation setting:', error);
        return false;
    }
};

// ---- Premium Requests Helpers ----
async function createPremiumRequest(serverId, serverName, requester) {
    try {
        // Avoid duplicate pending requests per server
        const existing = await PremiumRequest.findOne({ serverId, status: 'pending' });
        if (existing) return existing.toObject();

        const doc = new PremiumRequest({
            serverId,
            serverName: serverName || 'Unknown Server',
            requesterUserId: requester?.id,
            requesterUsername: requester?.username || `user_${requester?.id || 'unknown'}`,
            requesterDisplayName: requester?.displayName || requester?.username,
            status: 'pending'
        });
        const saved = await doc.save();
        return saved.toObject();
    } catch (error) {
        console.error('Error creating premium request:', error);
        throw error;
    }
}

async function getPendingPremiumRequests(limit = 20) {
    try {
        const list = await PremiumRequest.find({ status: 'pending' })
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();
        return list;
    } catch (error) {
        console.error('Error fetching pending premium requests:', error);
        return [];
    }
}

async function approvePremiumRequest(requestId, approverUserId, durationDays = null) {
    try {
        const update = { status: 'approved', approvedBy: approverUserId, approvedAt: new Date() };
        if (durationDays && Number.isFinite(durationDays) && durationDays > 0) {
            update.durationDays = durationDays;
            update.expiresAt = new Date(Date.now() + Math.floor(durationDays * 24 * 60 * 60 * 1000));
        }
        const req = await PremiumRequest.findByIdAndUpdate(requestId, { $set: update }, { new: true });
        return req?.toObject() || null;
    } catch (error) {
        console.error('Error approving premium request:', error);
        return null;
    }
}

async function rejectPremiumRequest(requestId, approverUserId, reason = null) {
    try {
        const set = { status: 'rejected', approvedBy: approverUserId, approvedAt: new Date() };
        if (reason && String(reason).trim()) {
            set.notes = String(reason).trim();
        }
        const req = await PremiumRequest.findByIdAndUpdate(
            requestId,
            { $set: set },
            { new: true }
        );
        return req?.toObject() || null;
    } catch (error) {
        console.error('Error rejecting premium request:', error);
        return null;
    }
}

async function getLatestPremiumRequestByServer(serverId) {
    try {
        const req = await PremiumRequest.findOne({ serverId })
            .sort({ createdAt: -1 })
            .lean();
        return req;
    } catch (error) {
        console.error('Error fetching latest premium request:', error);
        return null;
    }
}

async function getRecentPremiumRequestsByStatus(status = 'approved', limit = 20) {
    try {
        return await PremiumRequest.find({ status })
            .sort({ updatedAt: -1 })
            .limit(limit)
            .lean();
    } catch (error) {
        console.error('Error fetching recent premium requests:', error);
        return [];
    }
}

/**
 * Dashboard Helper Functions
 * These functions support the web dashboard API
 */

/**
 * Get server settings for dashboard
 */
async function getServerSettings(serverId) {
    try {
        let server = await Server.findOne({ serverId });
        
        if (server && server.setups) {
            let modified = false;
            // Backfill missing setupIds for legacy setups
            server.setups.forEach(setup => {
                if (!setup.setupId) {
                    setup.setupId = uuidv4();
                    modified = true;
                }
            });
            
            if (modified) {
                server = await server.save();
                console.log(`Auto-fixed missing setup IDs for server ${serverId}`);
            }
        }

        // Return lean object for dashboard consumption
        return server ? server.toObject() : null;
    } catch (error) {
        console.error('Error getting server settings:', error);
        throw error;
    }
}

/**
 * Update server settings for dashboard
 */
async function updateServerSettings(serverId, updates) {
    try {
        const server = await Server.findOneAndUpdate(
            { serverId },
            { $set: updates },
            { new: true, upsert: true }
        );
        return server;
    } catch (error) {
        console.error('Error updating server settings:', error);
        throw error;
    }
}

/**
 * Create a translation setup
 */
async function createSetup(serverId, name, channels, languages) {
    try {
        const setupId = `setup_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        
        const server = await Server.findOneAndUpdate(
            { serverId },
            {
                $push: {
                    setups: {
                        setupId,
                        name,
                        channels,
                        languages
                    }
                }
            },
            { new: true, upsert: true }
        );

        return server.setups.find(s => s.setupId === setupId);
    } catch (error) {
        console.error('Error creating setup:', error);
        throw error;
    }
}

/**
 * Delete a translation setup
 */
async function deleteSetup(serverId, setupId) {
    console.log('[DB SERVICE] deleteSetup called');
    console.log('[DB SERVICE] Server ID:', serverId);
    console.log('[DB SERVICE] Setup ID:', setupId);
    console.log('[DB SERVICE] Setup ID type:', typeof setupId);
    
    try {
        // First, let's check what setups exist
        const server = await Server.findOne({ serverId });
        if (!server) {
            console.error('[DB SERVICE] ❌ Server not found');
            return false;
        }
        
        console.log('[DB SERVICE] Current setups count:', server.setups?.length || 0);
        if (server.setups && server.setups.length > 0) {
            console.log('[DB SERVICE] Existing setup IDs:', server.setups.map(s => s.setupId));
            const matchingSetup = server.setups.find(s => s.setupId === setupId);
            if (matchingSetup) {
                console.log('[DB SERVICE] ✅ Found matching setup:', matchingSetup.name);
            } else {
                console.log('[DB SERVICE] ❌ No matching setup found with ID:', setupId);
            }
        }
        
        const result = await Server.updateOne(
            { serverId },
            {
                $pull: {
                    setups: { setupId }
                }
            }
        );

        console.log('[DB SERVICE] Update result:', result);
        console.log('[DB SERVICE] Modified count:', result.modifiedCount);
        console.log('[DB SERVICE] Matched count:', result.matchedCount);
        
        const success = result.modifiedCount > 0;
        console.log('[DB SERVICE]', success ? '✅ Deletion successful' : '❌ No documents modified');
        
        return success;
    } catch (error) {
        console.error('[DB SERVICE] ❌ Error deleting setup:', error);
        throw error;
    }
}

module.exports = {
    connectDB,
    saveServerConfig,
    getServerConfig,
    deleteServerConfig,
    updateServerConfig,
    createServerSetup,
    getServerSetups,
    updateServerSetup,
    deleteServerSetup,
    getSetupByChannelId,
    getSetupsByChannelId,
    toggleToneUnderstanding,
    getToneSettings,
    getMonetizationSettings,
    saveMonetizationSettings,
    getFeedbackSettings,
    setFeedbackCollectionEnabled,
    hasSubmittedFeedback,
    createUserFeedback,
    getRecentFeedback,
    deleteFeedbackByIds,
    deleteAllFeedback,
    getServer,
    markServerAsNewlyJoined,
    markUnlimitedUsageOfferSent,
    incrementTranslationCount,
    resetTranslationCount,
    updateServerTranslationCount,
    updateServerMonetization,
    getAllServers,
    togglePersonalTranslation,
    getPersonalTranslationSettings,
    getPersonalTranslationProfile,
    recordPersonalTranslation,
    toggleTranslationStyle,
    shouldUseThreadTranslation,
    getUserVoteCooldown,
    upsertUserVoteCooldown,
    deleteUserVoteCooldown,
    cleanupExpiredVoteCooldowns,
    cleanupOldVoteEvents,
    saveVoteEvent,
    getVoteStats,
    getRecentVoteEvents,
    getVoteEventCountByUser,
    deleteVoteEventById,
    // Premium requests
    createPremiumRequest,
    getPendingPremiumRequests,
    approvePremiumRequest,
    rejectPremiumRequest,
    getLatestPremiumRequestByServer,
    getRecentPremiumRequestsByStatus,
    // Dashboard helpers
    getServerSettings,
    updateServerSettings,
    createSetup,
    deleteSetup
};
